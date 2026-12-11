import * as crypto from 'node:crypto'
import * as http from 'node:http'
import * as net from 'node:net'
import {
  TargetApiResult,
  TargetConnectionConfig,
  TargetControlAction,
  TargetControlResponse,
  TargetDeployResponse,
  TargetStatusResponse,
  TargetTelemetrySnapshot,
  TargetTelemetryStateEvent
} from '../shared/types/targetPlc'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_HTTP_TIMEOUT_MS = 5000
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 5000]

interface NormalizedEndpoint {
  host: string
  port: number
  apiKey: string
}

export interface TelemetryCallbacks {
  onTelemetry: (snapshot: TargetTelemetrySnapshot) => void
  onState: (event: TargetTelemetryStateEvent) => void
}

function normalizeEndpoint(
  cfg: TargetConnectionConfig
): { ok: true; value: NormalizedEndpoint } | { ok: false; error: string } {
  const host = (cfg.host || '').trim()
  if (!host) {
    return { ok: false, error: 'Target host is required.' }
  }
  if (/[\s/?#:]/.test(host) || host.includes('://')) {
    return {
      ok: false,
      error: `Invalid target host '${host}'. Enter an IP address or hostname without protocol, port, or path.`
    }
  }
  const port = Number(cfg.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `Invalid port '${cfg.port}'. Must be an integer between 1 and 65535.` }
  }
  const apiKey = (cfg.apiKey || '').trim()
  if (!apiKey) {
    return { ok: false, error: 'X-API-Key is required.' }
  }
  return { ok: true, value: { host, port, apiKey } }
}

function parseErrorPayload(raw: string, statusCode: number): { error: string; details?: string[] } {
  const trimmed = raw.trim()
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; details?: unknown }
      if (typeof parsed.error === 'string' && parsed.error) {
        const details = Array.isArray(parsed.details)
          ? parsed.details.filter((d): d is string => typeof d === 'string')
          : undefined
        return { error: parsed.error, details }
      }
    } catch {
      return { error: trimmed }
    }
  }
  return { error: `HTTP ${statusCode}` }
}

function buildClientWsFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const len = payload.length
  let headerLen = 2
  if (len >= 126 && len <= 65535) headerLen = 4
  else if (len > 65535) headerLen = 10

  const maskKey = crypto.randomBytes(4)
  const out = Buffer.allocUnsafe(headerLen + 4 + len)
  out[0] = 0x80 | (opcode & 0x0f)

  if (len < 126) {
    out[1] = 0x80 | len
  } else if (len <= 65535) {
    out[1] = 0x80 | 126
    out.writeUInt16BE(len, 2)
  } else {
    out[1] = 0x80 | 127
    out.writeBigUInt64BE(BigInt(len), 2)
  }

  maskKey.copy(out, headerLen)
  for (let i = 0; i < len; i++) {
    out[headerLen + 4 + i] = payload[i] ^ maskKey[i & 3]
  }
  return out
}

export class PlcTargetClient {
  private streamGen = 0
  private manualDisconnect = true
  private activeSocket: net.Socket | null = null
  private pendingReq: http.ClientRequest | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  async getStatus(cfg: TargetConnectionConfig): Promise<TargetApiResult<TargetStatusResponse>> {
    return this.httpRequestJson<TargetStatusResponse>(cfg, 'GET', '/api/v1/status')
  }

  async deploy(
    cfg: TargetConnectionConfig,
    rbcBytes: Uint8Array
  ): Promise<TargetApiResult<TargetDeployResponse>> {
    const buf = Buffer.from(rbcBytes.buffer, rbcBytes.byteOffset, rbcBytes.byteLength)
    return this.httpRequestJson<TargetDeployResponse>(
      cfg,
      'POST',
      '/api/v1/deploy',
      buf,
      'application/octet-stream'
    )
  }

  async control(
    cfg: TargetConnectionConfig,
    action: TargetControlAction
  ): Promise<TargetApiResult<TargetControlResponse>> {
    return this.httpRequestJson<TargetControlResponse>(cfg, 'POST', `/api/v1/control/${action}`)
  }

  async connectTelemetry(
    cfg: TargetConnectionConfig,
    callbacks: TelemetryCallbacks
  ): Promise<TargetApiResult<{ connected: boolean }>> {
    const norm = normalizeEndpoint(cfg)
    if (!norm.ok) {
      callbacks.onState({ status: 'error', message: norm.error })
      return { ok: false, statusCode: 0, error: norm.error }
    }

    this.teardownActiveStream()
    const gen = ++this.streamGen
    this.manualDisconnect = false
    callbacks.onState({ status: 'connecting' })

    return this.openTelemetrySocket(gen, norm.value, callbacks, 0)
  }

  disconnectTelemetry(callbacks?: Pick<TelemetryCallbacks, 'onState'>): void {
    this.manualDisconnect = true
    this.streamGen++
    this.teardownActiveStream()
    callbacks?.onState({ status: 'disconnected' })
  }

  private teardownActiveStream(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pendingReq) {
      this.pendingReq.destroy()
      this.pendingReq = null
    }
    if (this.activeSocket) {
      const sock = this.activeSocket
      this.activeSocket = null
      try {
        if (sock.writable) {
          sock.write(buildClientWsFrame(0x8))
        }
      } catch {
        // Ignore write error while tearing down dead socket
      }
      sock.destroy()
    }
  }

  private httpRequestJson<T>(
    cfg: TargetConnectionConfig,
    method: 'GET' | 'POST',
    path: string,
    body?: Buffer,
    contentType?: string
  ): Promise<TargetApiResult<T>> {
    const norm = normalizeEndpoint(cfg)
    if (!norm.ok) {
      return Promise.resolve({ ok: false, statusCode: 0, error: norm.error })
    }

    const { host, port, apiKey } = norm.value
    const headers: Record<string, string | number> = {
      'X-API-Key': apiKey,
      Accept: 'application/json'
    }
    if (body) {
      headers['Content-Type'] = contentType || 'application/octet-stream'
      headers['Content-Length'] = body.length
    } else if (method === 'POST') {
      headers['Content-Length'] = 0
    }

    return new Promise((resolve) => {
      let settled = false
      const finish = (res: TargetApiResult<T>) => {
        if (settled) return
        settled = true
        resolve(res)
      }

      const req = http.request(
        {
          hostname: host,
          port,
          path,
          method,
          headers,
          agent: false,
          timeout: DEFAULT_HTTP_TIMEOUT_MS
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const statusCode = res.statusCode ?? 0
            const raw = Buffer.concat(chunks).toString('utf8')
            if (statusCode >= 200 && statusCode < 300) {
              try {
                const data = JSON.parse(raw) as T
                finish({ ok: true, statusCode, data })
              } catch (err) {
                finish({
                  ok: false,
                  statusCode,
                  error: `Invalid JSON response: ${err instanceof Error ? err.message : String(err)}`
                })
              }
            } else {
              const errInfo = parseErrorPayload(raw, statusCode)
              finish({
                ok: false,
                statusCode,
                error: errInfo.error,
                details: errInfo.details
              })
            }
          })
          res.on('error', (err) => {
            finish({ ok: false, statusCode: res.statusCode ?? 0, error: err.message })
          })
        }
      )

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${DEFAULT_HTTP_TIMEOUT_MS} ms`))
      })
      req.on('error', (err) => {
        finish({ ok: false, statusCode: 0, error: err.message })
      })

      if (body && body.length > 0) {
        req.write(body)
      }
      req.end()
    })
  }

  private openTelemetrySocket(
    gen: number,
    endpoint: NormalizedEndpoint,
    callbacks: TelemetryCallbacks,
    attempt: number
  ): Promise<TargetApiResult<{ connected: boolean }>> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (res: TargetApiResult<{ connected: boolean }>) => {
        if (settled) return
        settled = true
        resolve(res)
      }

      const wsKey = crypto.randomBytes(16).toString('base64')
      const expectedAccept = crypto
        .createHash('sha1')
        .update(wsKey + WS_GUID)
        .digest('base64')

      const req = http.request({
        hostname: endpoint.host,
        port: endpoint.port,
        path: '/api/v1/telemetry',
        method: 'GET',
        agent: false,
        timeout: DEFAULT_HTTP_TIMEOUT_MS,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': wsKey,
          'X-API-Key': endpoint.apiKey
        }
      })
      this.pendingReq = req

      req.on('response', (res) => {
        if (this.pendingReq === req) this.pendingReq = null
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0
          const raw = Buffer.concat(chunks).toString('utf8')
          const errInfo = parseErrorPayload(raw, statusCode)
          if (gen === this.streamGen && !this.manualDisconnect) {
            this.manualDisconnect = true
            callbacks.onState({ status: 'error', message: errInfo.error })
          }
          finish({
            ok: false,
            statusCode,
            error: errInfo.error,
            details: errInfo.details
          })
        })
      })

      req.on('upgrade', (res, socket, head) => {
        if (this.pendingReq === req) this.pendingReq = null
        // Once upgraded to a streaming WS connection, cancel the handshake timeout.
        socket.setTimeout(0)

        if (gen !== this.streamGen || this.manualDisconnect) {
          socket.destroy()
          finish({ ok: false, statusCode: 0, error: 'Telemetry connection cancelled.' })
          return
        }

        const acceptHeader = res.headers['sec-websocket-accept']
        const acceptValue = Array.isArray(acceptHeader) ? acceptHeader[0] : acceptHeader
        if (!acceptValue || acceptValue.trim() !== expectedAccept) {
          socket.destroy()
          const msg = 'Invalid Sec-WebSocket-Accept header from target PLC.'
          callbacks.onState({ status: 'error', message: msg })
          finish({ ok: false, statusCode: 0, error: msg })
          return
        }

        this.activeSocket = socket
        callbacks.onState({ status: 'connected' })
        finish({ ok: true, statusCode: 101, data: { connected: true } })

        let rxBuffer: Buffer = Buffer.alloc(0)
        let fragOpcode: number | null = null
        let fragChunks: Buffer[] = []
        let closeHandled = false

        const feedChunk = (chunk: Buffer) => {
          if (gen !== this.streamGen || this.manualDisconnect || chunk.length === 0) return
          rxBuffer = rxBuffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuffer, chunk])

          while (rxBuffer.length >= 2) {
            const b0 = rxBuffer[0]
            const b1 = rxBuffer[1]
            const fin = (b0 & 0x80) !== 0
            const opcode = b0 & 0x0f
            const masked = (b1 & 0x80) !== 0
            let payloadLen = b1 & 0x7f
            let offset = 2

            if (payloadLen === 126) {
              if (rxBuffer.length < 4) break
              payloadLen = rxBuffer.readUInt16BE(2)
              offset = 4
            } else if (payloadLen === 127) {
              if (rxBuffer.length < 10) break
              const bigLen = rxBuffer.readBigUInt64BE(2)
              if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
                socket.destroy(new Error('WebSocket frame exceeds maximum allowed size'))
                return
              }
              payloadLen = Number(bigLen)
              offset = 10
            }

            if (payloadLen > MAX_WS_FRAME_BYTES) {
              socket.destroy(new Error('WebSocket frame exceeds maximum allowed size'))
              return
            }

            const maskOffset = offset
            if (masked) {
              offset += 4
            }

            if (rxBuffer.length < offset + payloadLen) {
              break
            }

            let payload = Buffer.from(rxBuffer.subarray(offset, offset + payloadLen))
            if (masked) {
              const mask = rxBuffer.subarray(maskOffset, maskOffset + 4)
              for (let i = 0; i < payload.length; i++) {
                payload[i] ^= mask[i & 3]
              }
            }

            rxBuffer = Buffer.from(rxBuffer.subarray(offset + payloadLen))

            if (opcode === 0x8) {
              // Close control frame
              if (!closeHandled && socket.writable) {
                closeHandled = true
                try {
                  socket.write(buildClientWsFrame(0x8, payload.subarray(0, 2)))
                } catch {
                  // Ignore close write failures
                }
              }
              socket.end()
              return
            }

            if (opcode === 0x9) {
              // Ping -> reply with masked Pong echoing payload
              if (socket.writable) {
                try {
                  socket.write(buildClientWsFrame(0xA, payload))
                } catch {
                  // Ignore pong write failures
                }
              }
              continue
            }

            if (opcode === 0xA) {
              // Pong
              continue
            }

            if (opcode === 0x0) {
              // Continuation frame
              if (fragOpcode === null) continue
              fragChunks.push(payload)
              if (fin) {
                const full = Buffer.concat(fragChunks)
                const completedOpcode = fragOpcode
                fragOpcode = null
                fragChunks = []
                if (completedOpcode === 0x1) {
                  try {
                    const snap = JSON.parse(full.toString('utf8')) as TargetTelemetrySnapshot
                    callbacks.onTelemetry(snap)
                  } catch {
                    // Ignore malformed telemetry frame
                  }
                }
              }
            } else if (opcode === 0x1 || opcode === 0x2) {
              if (!fin) {
                fragOpcode = opcode
                fragChunks = [payload]
              } else {
                fragOpcode = null
                fragChunks = []
                if (opcode === 0x1) {
                  try {
                    const snap = JSON.parse(payload.toString('utf8')) as TargetTelemetrySnapshot
                    callbacks.onTelemetry(snap)
                  } catch {
                    // Ignore malformed telemetry frame
                  }
                }
              }
            }
          }
        }

        // Parse any bytes delivered together with HTTP 101 headers right away.
        if (head && head.length > 0) {
          feedChunk(head)
        }

        socket.on('data', feedChunk)
        socket.on('error', (err) => {
          if (gen === this.streamGen && !this.manualDisconnect) {
            callbacks.onState({ status: 'error', message: err.message })
          }
        })
        socket.on('close', () => {
          if (this.activeSocket === socket) {
            this.activeSocket = null
          }
          if (gen !== this.streamGen || this.manualDisconnect) return

          const delay = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]
          callbacks.onState({
            status: 'connecting',
            message: `Telemetry disconnected. Reconnecting in ${Math.round(delay / 1000)}s...`
          })
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (gen === this.streamGen && !this.manualDisconnect) {
              void this.openTelemetrySocket(gen, endpoint, callbacks, attempt + 1)
            }
          }, delay)
        })
      })

      req.on('timeout', () => {
        req.destroy(new Error(`WebSocket handshake timed out after ${DEFAULT_HTTP_TIMEOUT_MS} ms`))
      })
      req.on('error', (err) => {
        if (this.pendingReq === req) this.pendingReq = null
        if (!settled) {
          if (gen === this.streamGen && !this.manualDisconnect && attempt === 0) {
            this.manualDisconnect = true
            callbacks.onState({ status: 'error', message: err.message })
          }
          finish({ ok: false, statusCode: 0, error: err.message })
        } else if (gen === this.streamGen && !this.manualDisconnect) {
          const delay = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (gen === this.streamGen && !this.manualDisconnect) {
              void this.openTelemetrySocket(gen, endpoint, callbacks, attempt + 1)
            }
          }, delay)
        }
      })

      req.end()
    })
  }
}
