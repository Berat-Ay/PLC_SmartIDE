import assert from 'node:assert'
import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { PlcTargetClient } from '../main/plcTargetClient'
import { compileProjectForTarget } from '../shared/bytecode'
import { getDefaultCpuConfig } from '../shared/constants/hardwareDefaults'
import { LadBlockDefinition, SclBlockDefinition } from '../shared/types/blocks'
import { TagTable } from '../shared/types/tags'
import { TargetTelemetrySnapshot } from '../shared/types/targetPlc'

console.log('=== PHASE 21: TARGET PLC CLIENT & RFC 6455 INTEROP ===\n')

let passed = 0
function ok(label: string): void {
  passed++
  console.log(`  ok  ${label}`)
}

function makeSampleOb1(): LadBlockDefinition {
  return {
    id: 'ob1',
    fileName: 'OB1_Main.lad.json',
    blockType: 'OB',
    blockNumber: 1,
    name: 'Main',
    programmingLanguage: 'LAD',
    interface: { input: [], output: [], inOut: [], static: [], temp: [], constant: [] },
    networks: [
      {
        id: 'nw1',
        networkNumber: 1,
        title: 'Direct Latch Test',
        nodes: [
          { id: 'c1', kind: 'contact', contactType: 'NO_CONTACT', operand: '%I0.0' },
          { id: 'q1', kind: 'coil', coilType: 'OUTPUT_COIL', operand: '%Q0.0' }
        ]
      }
    ]
  }
}

function makeEmptyTagTables(): TagTable[] {
  return [{ id: 'tags1', name: 'Default', fileName: 'Default.tags.json', tags: [] }]
}

function makeSampleSnapshot(overrides: Partial<TargetTelemetrySnapshot> = {}): TargetTelemetrySnapshot {
  return {
    cpu_state: 0,
    cycle_number: 42,
    scan_cycle_ms: 10,
    watchdog_ms: 150,
    last_exec_us: 18,
    max_exec_us: 45,
    last_jitter_us: 12,
    avg_jitter_us: 9.5,
    p99_jitter_us: 20,
    max_jitter_us: 30,
    overrun_count: 0,
    missed_cycles: 0,
    estop_active: false,
    watchdog_fault: false,
    plant_link_alive: true,
    plant_link_lost_count: 0,
    pii_digital: [1, 0, 0, 0, 0, 0, 0, 0],
    piq_digital: [1, 0, 0, 0, 0, 0, 0, 0],
    ai_words: new Array(16).fill(0),
    aq_words: new Array(16).fill(0),
    has_program: true,
    program_sha256: new Array(32).fill(0xab),
    ...overrides
  }
}

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x80 | (opcode & 0x0f), len]), payload])
  }
  const hdr = Buffer.allocUnsafe(4)
  hdr[0] = 0x80 | (opcode & 0x0f)
  hdr[1] = 126
  hdr.writeUInt16BE(len, 2)
  return Buffer.concat([hdr, payload])
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo
      srv.close((err) => {
        if (err) reject(err)
        else resolve(addr.port)
      })
    })
  })
}

async function testCompilerWarningsAndScl(): Promise<void> {
  const hardware = getDefaultCpuConfig()
  hardware.systemMemory = { enabled: true, byteAddress: 1 }
  hardware.clockMemory = { enabled: true, byteAddress: 0 }

  const resWarn = compileProjectForTarget({
    ladBlocks: [makeSampleOb1()],
    tagTables: makeEmptyTagTables(),
    hardware
  })
  assert.strictEqual(resWarn.ok, true)
  assert.ok(resWarn.bytes && resWarn.bytes.length > 96)
  assert.ok(resWarn.diagnostics.some((d) => d.severity === 'Warning' && d.code === 'WARN_SYSTEM_MEMORY_UNSUPPORTED'))
  assert.ok(resWarn.diagnostics.some((d) => d.severity === 'Warning' && d.code === 'WARN_CLOCK_MEMORY_UNSUPPORTED'))
  ok('compileProjectForTarget emits non-blocking System/Clock Memory warnings and valid .rbc bytes')

  const auxScl: SclBlockDefinition = {
    id: 'fc1',
    fileName: 'FC1_Aux.scl',
    blockType: 'FC',
    blockNumber: 1,
    name: 'FC1_Aux',
    programmingLanguage: 'SCL',
    interface: { input: [], output: [], inOut: [], static: [], temp: [], constant: [] },
    code: 'FUNCTION "FC1_Aux" : Void\nBEGIN\nEND_FUNCTION\n'
  }
  const resAux = compileProjectForTarget({
    ladBlocks: [makeSampleOb1()],
    sclBlocks: [auxScl],
    tagTables: makeEmptyTagTables(),
    hardware
  })
  assert.strictEqual(resAux.ok, true)
  assert.ok(resAux.diagnostics.some((d) => d.severity === 'Warning' && d.code === 'WARN_UNUSED_SCL_BLOCKS_SKIPPED'))

  const sclOb: SclBlockDefinition = {
    ...auxScl,
    id: 'ob100',
    fileName: 'OB100_Startup.scl',
    blockType: 'OB',
    blockNumber: 100,
    name: 'Startup'
  }
  const resHybridErr = compileProjectForTarget({
    ladBlocks: [makeSampleOb1()],
    sclBlocks: [sclOb],
    tagTables: makeEmptyTagTables(),
    hardware
  })
  assert.strictEqual(resHybridErr.ok, false)
  assert.ok(resHybridErr.diagnostics.some((d) => d.severity === 'Error' && d.code === 'ERR_HYBRID_SCL_UNSUPPORTED'))
  ok('compileProjectForTarget warns on auxiliary SCL blocks and rejects SCL Organization Blocks')
}

async function testMockServerAndRfc6455(): Promise<void> {
  const SECRET = 'mock-tinker-key'
  let deployedBytes: Buffer | null = null
  let controlConflict = false
  let pongReceived: Buffer | null = null
  let clientClosedCleanly = false
  let pongWaiterResolve: (() => void) | null = null
  let closeWaiterResolve: (() => void) | null = null

  const server = http.createServer((req, res) => {
    if (req.headers['x-api-key'] !== SECRET) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    if (req.method === 'GET' && req.url === '/api/v1/status') {
      const snap = makeSampleSnapshot({ cpu_state: 1 })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          cpu_state_name: 'RUN',
          program_sha256_hex: 'ab'.repeat(32),
          active_modbus_clients: 1,
          modbus_requests: 12,
          writer_busy_rejections: 0,
          reserved_coil_write_warnings: 0,
          ...snap
        })
      )
      return
    }

    if (req.method === 'POST' && req.url === '/api/v1/deploy') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        deployedBytes = Buffer.concat(chunks)
        const sha = crypto.createHash('sha256').update(deployedBytes).digest('hex')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'deployed', cpu_state: 'STOP', sha256: sha }))
      })
      return
    }

    if (req.method === 'POST' && req.url?.startsWith('/api/v1/control/')) {
      if (controlConflict) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Physical E-Stop is still active' }))
        return
      }
      const action = req.url.split('/').pop()
      const cpuState = action === 'run' ? 'RUN' : 'STOP'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', cpu_state: cpuState }))
      return
    }

    res.writeHead(404)
    res.end()
  })

  server.on('upgrade', (req, socket) => {
    if (req.headers['x-api-key'] !== SECRET) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 24\r\n\r\n{"error":"Unauthorized"}')
      socket.destroy()
      return
    }

    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')

    const snap1 = encodeServerWsFrame(0x1, Buffer.from(JSON.stringify(makeSampleSnapshot({ cycle_number: 101 }))))
    // Combine HTTP 101 headers + initial WebSocket frame in a single write so Node puts snap1 in `head`.
    const upgradeAndHead = Buffer.concat([
      Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      ),
      snap1
    ])
    socket.write(upgradeAndHead)

    // Next, send a >125 byte (16-bit length = 126) frame split across 2 TCP chunks, then a Ping (0x9).
    const bigSnap = makeSampleSnapshot({ cycle_number: 202 })
    const bigPayload = Buffer.from(JSON.stringify(bigSnap))
    assert.ok(bigPayload.length >= 126, 'snapshot JSON should exceed 125 bytes')
    const bigFrame = encodeServerWsFrame(0x1, bigPayload)
    const splitAt = Math.floor(bigFrame.length / 2)

    setTimeout(() => {
      if (!socket.destroyed) socket.write(bigFrame.subarray(0, splitAt))
    }, 15)
    setTimeout(() => {
      if (!socket.destroyed) {
        socket.write(bigFrame.subarray(splitAt))
        socket.write(encodeServerWsFrame(0x9, Buffer.from('hb-ping')))
      }
    }, 30)

    let clientBuf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      clientBuf = Buffer.concat([clientBuf, chunk])
      while (clientBuf.length >= 6) {
        const b0 = clientBuf[0]
        const b1 = clientBuf[1]
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        const len = b1 & 0x7f
        assert.ok(masked, 'RFC 6455 client frames must have MASK=1')
        if (clientBuf.length < 2 + 4 + len) break
        const mask = clientBuf.subarray(2, 6)
        const data = Buffer.from(clientBuf.subarray(6, 6 + len))
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3]
        clientBuf = clientBuf.subarray(6 + len)
        if (opcode === 0xA) {
          pongReceived = data
          pongWaiterResolve?.()
        } else if (opcode === 0x8) {
          clientClosedCleanly = true
          closeWaiterResolve?.()
          socket.end()
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  const client = new PlcTargetClient()

  try {
    // 1. Wrong API key on REST & WS -> 401
    const unauthStatus = await client.getStatus({ host: '127.0.0.1', port, apiKey: 'wrong' })
    assert.strictEqual(unauthStatus.ok, false)
    assert.strictEqual(unauthStatus.statusCode, 401)

    const unauthWs = await client.connectTelemetry(
      { host: '127.0.0.1', port, apiKey: 'wrong' },
      { onTelemetry: () => {}, onState: () => {} }
    )
    assert.strictEqual(unauthWs.ok, false)
    assert.strictEqual(unauthWs.statusCode, 401)
    ok('PlcTargetClient rejects 401 Unauthorized on REST status and WS upgrade')

    // 2. Binary deploy & control 200 / 409
    const compiled = compileProjectForTarget({
      ladBlocks: [makeSampleOb1()],
      tagTables: makeEmptyTagTables(),
      hardware: getDefaultCpuConfig()
    })
    assert.ok(compiled.ok && compiled.bytes)

    const depRes = await client.deploy({ host: '127.0.0.1', port, apiKey: SECRET }, compiled.bytes)
    assert.strictEqual(depRes.ok, true, `deploy failed: ${JSON.stringify(depRes)}`)
    assert.ok(deployedBytes && Buffer.compare(deployedBytes, Buffer.from(compiled.bytes)) === 0)

    const runRes = await client.control({ host: '127.0.0.1', port, apiKey: SECRET }, 'run')
    assert.strictEqual(runRes.ok, true, `run failed: ${JSON.stringify(runRes)}`)
    if (runRes.ok) assert.strictEqual(runRes.data.cpu_state, 'RUN')

    controlConflict = true
    const conflictRes = await client.control({ host: '127.0.0.1', port, apiKey: SECRET }, 'ack-fault')
    assert.strictEqual(conflictRes.ok, false)
    assert.strictEqual(conflictRes.statusCode, 409)
    ok('PlcTargetClient sends exact binary .rbc on deploy and handles 200/409 control responses')

    // 3. RFC 6455 head frame + split 16-bit frame + masked Pong + clean Close
    const receivedCycles: number[] = []
    const states: string[] = []
    const pongWaiter = new Promise<void>((resolve) => {
      pongWaiterResolve = resolve
    })
    const closeWaiter = new Promise<void>((resolve) => {
      closeWaiterResolve = resolve
    })

    const wsRes = await client.connectTelemetry(
      { host: '127.0.0.1', port, apiKey: SECRET },
      {
        onTelemetry: (snap) => receivedCycles.push(snap.cycle_number),
        onState: (ev) => states.push(ev.status)
      }
    )
    assert.strictEqual(wsRes.ok, true)

    await pongWaiter
    assert.ok(receivedCycles.includes(101), 'expected initial frame from HTTP upgrade head buffer')
    assert.ok(receivedCycles.includes(202), 'expected split 16-bit payload frame')
    assert.strictEqual(pongReceived?.toString('utf8'), 'hb-ping')

    client.disconnectTelemetry({ onState: (ev) => states.push(ev.status) })
    await closeWaiter
    assert.strictEqual(clientClosedCleanly, true)
    assert.ok(states.includes('connected') && states.includes('disconnected'))
    ok('RFC 6455 client parses head-buffered and split 16-bit frames, answers Ping with masked Pong, and closes cleanly')
  } finally {
    client.disconnectTelemetry()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function testRealRustDaemonInterop(): Promise<void> {
  const binName = process.platform === 'win32' ? 'rungline-plc.exe' : 'rungline-plc'
  const binPath = path.resolve(process.cwd(), 'runtime-rs', 'target', 'debug', binName)
  if (!fs.existsSync(binPath)) {
    console.log(`  skip  Real Rust daemon interop skipped (${binPath} not built yet)`)
    return
  }

  const apiPort = await getFreePort()
  const modbusPort = await getFreePort()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rungline-phase21-'))
  const apiKey = 'phase21-secret'

  const child = spawn(
    binPath,
    [
      '--no-rt',
      '--no-gpio',
      '--api-bind',
      `127.0.0.1:${apiPort}`,
      '--modbus-bind',
      `127.0.0.1:${modbusPort}`,
      '--data-dir',
      tmpDir
    ],
    {
      env: { ...process.env, RUNGLINE_API_KEY: apiKey },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  const client = new PlcTargetClient()
  const cfg = { host: '127.0.0.1', port: apiPort, apiKey }

  try {
    // Poll until HTTP API responds (timeout 5s)
    const deadline = Date.now() + 5000
    let ready = false
    while (Date.now() < deadline) {
      const probe = await client.getStatus(cfg)
      if (probe.ok) {
        ready = true
        break
      }
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.ok(ready, 'rungline-plc HTTP server failed to become ready in 5s')

    // Wrong key -> 401
    const badAuth = await client.getStatus({ host: '127.0.0.1', port: apiPort, apiKey: 'nope' })
    assert.strictEqual(badAuth.ok, false)
    assert.strictEqual(badAuth.statusCode, 401)

    // Compile OB1 + Deploy
    const hardware = getDefaultCpuConfig()
    hardware.systemMemory.enabled = false
    hardware.clockMemory.enabled = false
    const compiled = compileProjectForTarget({
      ladBlocks: [makeSampleOb1()],
      tagTables: makeEmptyTagTables(),
      hardware
    })
    assert.ok(compiled.ok && compiled.bytes)

    const deployRes = await client.deploy(cfg, compiled.bytes)
    assert.strictEqual(deployRes.ok, true)
    if (deployRes.ok) {
      assert.strictEqual(deployRes.data.cpu_state, 'STOP')
    }

    // Start RUN
    const runRes = await client.control(cfg, 'run')
    assert.strictEqual(runRes.ok, true)
    if (runRes.ok) {
      assert.strictEqual(runRes.data.cpu_state, 'RUN')
    }

    // Subscribe WS telemetry & wait for a live RUN snapshot with cycle_number > 0
    const liveSnap = await new Promise<TargetTelemetrySnapshot>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for RUN telemetry snapshot')), 3000)
      void client
        .connectTelemetry(cfg, {
          onTelemetry: (snap) => {
            if (snap.cpu_state === 1 && snap.has_program && snap.cycle_number > 0) {
              clearTimeout(timer)
              resolve(snap)
            }
          },
          onState: () => {}
        })
        .then((res) => {
          if (!res.ok) {
            clearTimeout(timer)
            reject(new Error(`WS connect failed: ${res.error}`))
          }
        })
    })
    assert.strictEqual(liveSnap.cpu_state, 1)
    assert.strictEqual(liveSnap.has_program, true)
    assert.ok(liveSnap.cycle_number > 0)

    // reset-memory rejected (409) in RUN, accepted (200) after STOP
    const resetInRun = await client.control(cfg, 'reset-memory')
    assert.strictEqual(resetInRun.ok, false)
    assert.strictEqual(resetInRun.statusCode, 409)

    const stopRes = await client.control(cfg, 'stop')
    assert.strictEqual(stopRes.ok, true)
    const resetInStop = await client.control(cfg, 'reset-memory')
    assert.strictEqual(resetInStop.ok, true)

    ok('Real Rust rungline-plc daemon interop (auth, .rbc deploy, RUN/STOP, live WS telemetry, 409/200 reset-memory)')
  } finally {
    client.disconnectTelemetry()
    if (!child.killed) {
      child.kill()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  await testCompilerWarningsAndScl()
  await testMockServerAndRfc6455()
  await testRealRustDaemonInterop()
  console.log(`\nPhase 21: ${passed} passed, 0 failed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
