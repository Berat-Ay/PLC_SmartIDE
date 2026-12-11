import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModbusExceptionError, ModbusTcpClient } from './modbusClient'
import {
  AnalogScaleMode,
  emptyOutputs,
  FaultConfigPatch,
  PlantPhysics,
  PlantSnapshot,
  PlcOutputs
} from './physics'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface PlantSimOptions {
  plcHost?: string
  plcPort?: number
  httpPort?: number
  analogScaleMax?: AnalogScaleMode
  pollMs?: number
  publicDir?: string
}

export interface ModbusRuntimeStatus {
  host: string
  port: number
  connected: boolean
  statusText: 'idle' | 'ok' | 'silent' | 'dropped' | 'busy_0x06' | 'error'
  lastLatencyMs: number
  lastError: string | null
  lastExceptionCode: number | null
  txCount: number
}

export interface FullSimState {
  physics: PlantSnapshot
  modbus: ModbusRuntimeStatus
  config: {
    plcHost: string
    plcPort: number
    httpPort: number
    pollMs: number
    analogScaleMax: AnalogScaleMode
  }
}

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x80 | (opcode & 0x0f), len]), payload])
  }
  if (len <= 65535) {
    const hdr = Buffer.allocUnsafe(4)
    hdr[0] = 0x80 | (opcode & 0x0f)
    hdr[1] = 126
    hdr.writeUInt16BE(len, 2)
    return Buffer.concat([hdr, payload])
  }
  const hdr = Buffer.allocUnsafe(10)
  hdr[0] = 0x80 | (opcode & 0x0f)
  hdr[1] = 127
  hdr.writeBigUInt64BE(BigInt(len), 2)
  return Buffer.concat([hdr, payload])
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 128 * 1024) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

export class PlantSimServer {
  readonly physics: PlantPhysics
  private readonly modbus: ModbusTcpClient
  private readonly publicDir: string
  private readonly pollMs: number

  private plcHost: string
  private plcPort: number
  private requestedHttpPort: number
  private boundHttpPort = 0

  private lastOutputs: PlcOutputs = emptyOutputs()
  private modbusStatus: ModbusRuntimeStatus
  private httpServer: http.Server | null = null
  private wsClients = new Set<net.Socket>()
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private tickBusy = false
  private stopped = false

  constructor(options: PlantSimOptions = {}) {
    this.plcHost = options.plcHost ?? '127.0.0.1'
    this.plcPort = options.plcPort ?? 502
    this.requestedHttpPort = options.httpPort ?? 3090
    this.pollMs = Math.max(20, options.pollMs ?? 50)
    const scale: AnalogScaleMode = options.analogScaleMax === 1000 ? 1000 : 27648

    const moduleDir = path.dirname(fileURLToPath(import.meta.url))
    this.publicDir = options.publicDir ?? path.resolve(moduleDir, '..', 'public')

    this.physics = new PlantPhysics(scale)
    this.modbus = new ModbusTcpClient({
      host: this.plcHost,
      port: this.plcPort,
      timeoutMs: 1200
    })
    this.modbusStatus = {
      host: this.plcHost,
      port: this.plcPort,
      connected: false,
      statusText: 'idle',
      lastLatencyMs: 0,
      lastError: null,
      lastExceptionCode: null,
      txCount: 0
    }
  }

  getState(): FullSimState {
    return {
      physics: this.physics.getSnapshot(this.lastOutputs),
      modbus: { ...this.modbusStatus },
      config: {
        plcHost: this.plcHost,
        plcPort: this.plcPort,
        httpPort: this.boundHttpPort,
        pollMs: this.pollMs,
        analogScaleMax: this.physics.analogScaleMax
      }
    }
  }

  async start(): Promise<{ port: number }> {
    this.stopped = false
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.httpServer.on('upgrade', (req, socket) => {
      this.handleWsUpgrade(req, socket as net.Socket)
    })

    await new Promise<void>((resolve, reject) => {
      const srv = this.httpServer!
      srv.once('error', reject)
      srv.listen(this.requestedHttpPort, '127.0.0.1', () => {
        srv.removeListener('error', reject)
        const addr = srv.address() as net.AddressInfo
        this.boundHttpPort = addr.port
        resolve()
      })
    })

    this.tickTimer = setInterval(() => {
      void this.runTick()
    }, this.pollMs)

    return { port: this.boundHttpPort }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    this.modbus.disconnect()
    for (const sock of this.wsClients) {
      try {
        if (sock.writable) sock.write(encodeServerWsFrame(0x8, Buffer.alloc(0)))
      } catch {
        // Ignore write failures during shutdown
      }
      sock.destroy()
    }
    this.wsClients.clear()

    if (this.httpServer) {
      const srv = this.httpServer
      this.httpServer = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }

  async runTick(): Promise<void> {
    if (this.tickBusy || this.stopped) return
    this.tickBusy = true
    try {
      const inputs = this.physics.step(this.pollMs / 1000, this.lastOutputs)
      const linkMode = this.physics.faults.linkFault

      if (linkMode === 'drop_socket') {
        this.modbus.disconnect()
        this.modbusStatus.connected = false
        this.modbusStatus.statusText = 'dropped'
        this.modbusStatus.lastError = 'Simulated TCP socket drop active'
        this.modbusStatus.lastExceptionCode = null
      } else if (linkMode === 'silent') {
        this.modbusStatus.connected = this.modbus.isConnected()
        this.modbusStatus.statusText = 'silent'
        this.modbusStatus.lastError = 'Simulated silent link (no frames sent)'
        this.modbusStatus.lastExceptionCode = null
      } else {
        const t0 = Date.now()
        try {
          await this.modbus.writeMultipleCoils(0, inputs.coils)
          await this.modbus.writeMultipleRegisters(0, [inputs.tankLevelRaw])
          const di = await this.modbus.readDiscreteInputs(0, 64)
          const ir = await this.modbus.readInputRegisters(0, 16)

          this.lastOutputs = {
            conveyorMotor: Boolean(di[0]),
            diverterPusher: Boolean(di[1]),
            drainValve: Boolean(di[2]),
            alarmBeacon: Boolean(di[3]),
            physicalRelay: Boolean(di[56]),
            fillValveCmdRaw: ir[0] ?? 0
          }
          this.modbusStatus.connected = true
          this.modbusStatus.statusText = 'ok'
          this.modbusStatus.lastLatencyMs = Math.max(0, Date.now() - t0)
          this.modbusStatus.lastError = null
          this.modbusStatus.lastExceptionCode = null
          this.modbusStatus.txCount++
        } catch (err) {
          this.modbusStatus.connected = this.modbus.isConnected()
          this.modbusStatus.lastLatencyMs = Math.max(0, Date.now() - t0)
          if (err instanceof ModbusExceptionError) {
            this.modbusStatus.lastExceptionCode = err.exceptionCode
            this.modbusStatus.statusText = err.exceptionCode === 0x06 ? 'busy_0x06' : 'error'
            this.modbusStatus.lastError = err.message
          } else {
            this.modbusStatus.lastExceptionCode = null
            this.modbusStatus.statusText = 'error'
            this.modbusStatus.lastError = err instanceof Error ? err.message : String(err)
          }
        }
      }

      this.broadcastState()
    } finally {
      this.tickBusy = false
    }
  }

  private broadcastState(): void {
    if (this.wsClients.size === 0) return
    const frame = encodeServerWsFrame(0x1, Buffer.from(JSON.stringify(this.getState()), 'utf8'))
    for (const sock of this.wsClients) {
      if (!sock.writable || sock.destroyed) {
        this.wsClients.delete(sock)
        continue
      }
      try {
        sock.write(frame)
      } catch {
        this.wsClients.delete(sock)
        sock.destroy()
      }
    }
  }

  private handleWsUpgrade(req: http.IncomingMessage, socket: net.Socket): void {
    if (req.url !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64')

    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    this.wsClients.add(socket)

    const initial = encodeServerWsFrame(0x1, Buffer.from(JSON.stringify(this.getState()), 'utf8'))
    try {
      socket.write(initial)
    } catch {
      this.wsClients.delete(socket)
      socket.destroy()
      return
    }

    let rxBuf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      rxBuf = rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuf, chunk])
      while (rxBuf.length >= 2) {
        const opcode = rxBuf[0] & 0x0f
        const masked = (rxBuf[1] & 0x80) !== 0
        let len = rxBuf[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (rxBuf.length < 4) break
          len = rxBuf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          socket.destroy()
          return
        }
        const maskOffset = offset
        if (masked) offset += 4
        if (rxBuf.length < offset + len) break
        const payload = Buffer.from(rxBuf.subarray(offset, offset + len))
        if (masked) {
          const mask = rxBuf.subarray(maskOffset, maskOffset + 4)
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        }
        rxBuf = Buffer.from(rxBuf.subarray(offset + len))

        if (opcode === 0x8) {
          try {
            if (socket.writable) socket.write(encodeServerWsFrame(0x8, Buffer.alloc(0)))
          } catch {
            // ignore
          }
          socket.end()
          return
        }
        if (opcode === 0x9 && socket.writable) {
          try {
            socket.write(encodeServerWsFrame(0xA, payload))
          } catch {
            // ignore
          }
        }
      }
    })

    const cleanup = () => {
      this.wsClients.delete(socket)
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlPath = (req.url || '/').split('?')[0]

    try {
      if (req.method === 'GET' && urlPath === '/') {
        const html = fs.readFileSync(path.join(this.publicDir, 'index.html'), 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && urlPath === '/canvas.js') {
        const js = fs.readFileSync(path.join(this.publicDir, 'canvas.js'), 'utf8')
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(js)
        return
      }

      if (req.method === 'GET' && urlPath === '/api/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.getState()))
        return
      }

      if (req.method === 'POST' && urlPath === '/api/control') {
        const body = await readJsonBody(req)
        const action = String(body.action || '')
        switch (action) {
          case 'start_press':
            this.physics.setStartButton(true)
            break
          case 'start_release':
            this.physics.setStartButton(false)
            break
          case 'stop_press':
            this.physics.setStopButton(true)
            break
          case 'stop_release':
            this.physics.setStopButton(false)
            break
          case 'spawn_normal':
            this.physics.spawnBox(false)
            break
          case 'spawn_tall':
            this.physics.spawnBox(true)
            break
          case 'set_auto_spawn':
            this.physics.setAutoSpawn(Boolean(body.value))
            break
          case 'reset':
            this.physics.reset()
            break
          default:
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: `Unknown control action '${action}'` }))
            return
        }
        this.broadcastState()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.getState()))
        return
      }

      if (req.method === 'POST' && urlPath === '/api/faults') {
        const body = (await readJsonBody(req)) as FaultConfigPatch
        this.physics.updateFaults(body)
        this.broadcastState()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.getState()))
        return
      }

      if (req.method === 'POST' && urlPath === '/api/config') {
        const body = await readJsonBody(req)
        const nextHost = typeof body.plcHost === 'string' && body.plcHost.trim() ? body.plcHost.trim() : this.plcHost
        const nextPort =
          typeof body.plcPort === 'number' && Number.isInteger(body.plcPort) && body.plcPort >= 1 && body.plcPort <= 65535
            ? body.plcPort
            : this.plcPort
        if (nextHost !== this.plcHost || nextPort !== this.plcPort) {
          this.plcHost = nextHost
          this.plcPort = nextPort
          this.modbusStatus.host = nextHost
          this.modbusStatus.port = nextPort
          this.modbusStatus.connected = false
          this.modbus.updateEndpoint(nextHost, nextPort)
        }
        if (body.analogScaleMax === 27648 || body.analogScaleMax === 1000) {
          this.physics.setAnalogScaleMax(body.analogScaleMax)
        }
        this.broadcastState()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.getState()))
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not Found' }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
    }
  }
}

function parseCliArgs(argv: string[]): PlantSimOptions {
  const opts: PlantSimOptions = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--plc-host' && next) {
      opts.plcHost = next
      i++
    } else if (arg === '--plc-port' && next) {
      opts.plcPort = Number(next)
      i++
    } else if (arg === '--http-port' && next) {
      opts.httpPort = Number(next)
      i++
    } else if (arg === '--scale-max' && next) {
      opts.analogScaleMax = Number(next) === 1000 ? 1000 : 27648
      i++
    } else if (arg === '--poll-ms' && next) {
      opts.pollMs = Number(next)
      i++
    }
  }
  return opts
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2))
  const srv = new PlantSimServer(opts)
  srv.start().then(({ port }) => {
    console.log(
      `[plant-sim-2d] UI listening on http://127.0.0.1:${port} | Modbus target ${opts.plcHost ?? '127.0.0.1'}:${opts.plcPort ?? 502} | scaleMax=${opts.analogScaleMax ?? 27648}`
    )
  })
  const shutdown = async () => {
    await srv.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}
