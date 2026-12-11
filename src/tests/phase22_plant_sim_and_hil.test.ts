import assert from 'node:assert'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { FileEngine } from '../main/fileEngine'
import { PlcTargetClient } from '../main/plcTargetClient'
import { compileProjectForTarget } from '../shared/bytecode'
import { ModbusExceptionError, ModbusTcpClient } from '../../tools/plant-sim-2d/src/modbusClient'
import { emptyOutputs, PlantPhysics } from '../../tools/plant-sim-2d/src/physics'
import { PlantSimServer } from '../../tools/plant-sim-2d/src/server'

console.log('=== PHASE 22: 2D PLANT SIMULATOR & END-TO-END SOFTWARE HIL ===\n')

let passed = 0
function ok(label: string): void {
  passed++
  console.log(`  ok  ${label}`)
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

async function httpGetText(port: number, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: urlPath }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
  })
}

async function httpPostJson(port: number, urlPath: string, payload: unknown): Promise<{ status: number; body: string }> {
  const data = Buffer.from(JSON.stringify(payload), 'utf8')
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

async function testDemoProjectLoadsAndCompilesCleanly(): Promise<Uint8Array> {
  const demoDir = path.resolve(process.cwd(), 'examples', 'hil_sorting_filling_demo')
  const payload = await FileEngine.loadProject(demoDir)
  assert.strictEqual(payload.loadErrors?.length ?? 0, 0, `unexpected loadErrors: ${JSON.stringify(payload.loadErrors)}`)
  assert.ok(payload.ladBlocks.some((b) => b.blockType === 'OB' && b.blockNumber === 1))

  const compiled = compileProjectForTarget({
    ladBlocks: payload.ladBlocks,
    sclBlocks: payload.sclBlocks,
    tagTables: payload.tagTables,
    hardware: payload.hardware
  })
  assert.strictEqual(compiled.ok, true, `demo compile failed: ${JSON.stringify(compiled.diagnostics)}`)
  assert.strictEqual(compiled.diagnostics.length, 0, `expected 0 errors/warnings: ${JSON.stringify(compiled.diagnostics)}`)
  assert.ok(compiled.bytes && compiled.bytes.byteLength > 96)
  ok('Reference demo examples/hil_sorting_filling_demo loads and compiles with 0 errors and 0 warnings')
  return compiled.bytes
}

async function testPlantPhysicsAndFaults(): Promise<void> {
  const physics = new PlantPhysics(27648)
  physics.setAutoSpawn(false)
  physics.tankLevelPct = 50

  // 1. Scale parity 27648 vs 1000
  assert.strictEqual(physics.computeInputs().tankLevelRaw, 13824)
  physics.setAnalogScaleMax(1000)
  assert.strictEqual(physics.computeInputs().tankLevelRaw, 500)
  physics.setAnalogScaleMax(27648)

  // 2. Normal box passes exit -> passedNormalCount === 1
  physics.spawnBox(false)
  let sawEntry = false
  let sawExit = false
  for (let i = 0; i < 100; i++) {
    const inp = physics.step(0.05, { ...emptyOutputs(), conveyorMotor: true })
    if (inp.effectiveSensors.entrySensor) sawEntry = true
    if (inp.effectiveSensors.exitSensor) sawExit = true
  }
  assert.ok(sawEntry && sawExit)
  assert.strictEqual(physics.passedNormalCount, 1)

  // 3. Tall box triggers height sensor & diverter pushes it off belt -> sortedTallCount === 1
  physics.spawnBox(true)
  let diverterActive = false
  for (let i = 0; i < 80; i++) {
    const pre = physics.computeInputs()
    if (pre.effectiveSensors.heightSensor) diverterActive = true
    physics.step(0.05, {
      ...emptyOutputs(),
      conveyorMotor: true,
      diverterPusher: diverterActive
    })
  }
  assert.strictEqual(diverterActive, true)
  assert.strictEqual(physics.sortedTallCount, 1)

  // 4. Sensor overrides + jams + analog faults
  physics.updateFaults({ sensorOverrides: { startBtn: 'stuck_high', exitSensor: 'stuck_low' } })
  assert.strictEqual(physics.computeInputs().coils[0], true)
  assert.strictEqual(physics.computeInputs().coils[4], false)

  physics.reset()
  physics.setAutoSpawn(false)
  const b = physics.spawnBox(false)
  const startX = b.x
  physics.updateFaults({ conveyorJam: true })
  physics.step(0.2, { ...emptyOutputs(), conveyorMotor: true })
  assert.strictEqual(b.x, startX)

  physics.tankLevelPct = 50
  physics.updateFaults({ analogFault: { mode: 'drift', driftOffsetPct: 10 } })
  assert.strictEqual(physics.computeInputs().tankLevelRaw, Math.round(0.6 * 27648))

  physics.updateFaults({ analogFault: { mode: 'noise', noiseAmpPct: 5 } })
  physics.simTimeSec = 1.0
  const noisy = physics.computeInputs().tankLevelRaw
  assert.notStrictEqual(noisy, 13824)

  physics.updateFaults({ analogFault: { mode: 'spike', spikeRawValue: 32000 } })
  assert.strictEqual(physics.computeInputs().tankLevelRaw, 32000)

  ok('PlantPhysics sorting, Factory I/O 1000 vs 27648 analog scaling, and fault modes verified')
}

async function testSimUiServer(): Promise<void> {
  const unusedModbusPort = await getFreePort()
  const sim = new PlantSimServer({
    plcHost: '127.0.0.1',
    plcPort: unusedModbusPort,
    httpPort: 0,
    pollMs: 50
  })

  try {
    const { port } = await sim.start()
    const indexRes = await httpGetText(port, '/')
    assert.strictEqual(indexRes.status, 200)
    assert.ok(indexRes.body.includes('Rungline 2D Hybrid Sorting'))

    const jsRes = await httpGetText(port, '/canvas.js')
    assert.strictEqual(jsRes.status, 200)
    assert.ok(jsRes.body.includes('plantCanvas'))

    const stateRes = await httpGetText(port, '/api/state')
    assert.strictEqual(stateRes.status, 200)
    const parsed = JSON.parse(stateRes.body) as { physics: { tankLevelPct: number } }
    assert.strictEqual(parsed.physics.tankLevelPct, 35)

    const faultRes = await httpPostJson(port, '/api/faults', { conveyorJam: true })
    assert.strictEqual(faultRes.status, 200)
    const faultParsed = JSON.parse(faultRes.body) as { physics: { faults: { conveyorJam: boolean } } }
    assert.strictEqual(faultParsed.physics.faults.conveyorJam, true)

    ok('PlantSimServer serves HTML5 UI, /canvas.js, /api/state, and /api/faults')
  } finally {
    await sim.stop()
  }
}

async function testSoftwareHilEndToEnd(demoRbc: Uint8Array): Promise<void> {
  const binName = process.platform === 'win32' ? 'rungline-plc.exe' : 'rungline-plc'
  const binPath = path.resolve(process.cwd(), 'runtime-rs', 'target', 'debug', binName)
  if (!fs.existsSync(binPath)) {
    console.log(`  skip  Software HIL E2E skipped (${binPath} not built yet)`)
    return
  }

  const apiPort = await getFreePort()
  const modbusPort = await getFreePort()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rungline-phase22-hil-'))
  const apiKey = 'phase22-hil-secret'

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

  const apiClient = new PlcTargetClient()
  const apiCfg = { host: '127.0.0.1', port: apiPort, apiKey }
  const simClient = new ModbusTcpClient({ host: '127.0.0.1', port: modbusPort, timeoutMs: 1500 })
  const factoryIoClient = new ModbusTcpClient({ host: '127.0.0.1', port: modbusPort, timeoutMs: 1500 })

  try {
    // Wait for API server readiness
    const readyDeadline = Date.now() + 5000
    let ready = false
    while (Date.now() < readyDeadline) {
      const s = await apiClient.getStatus(apiCfg)
      if (s.ok) {
        ready = true
        break
      }
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.ok(ready, 'rungline-plc did not start within 5s')

    const dep = await apiClient.deploy(apiCfg, demoRbc)
    assert.strictEqual(dep.ok, true, `deploy failed: ${JSON.stringify(dep)}`)
    const run = await apiClient.control(apiCfg, 'run')
    assert.strictEqual(run.ok, true, `run failed: ${JSON.stringify(run)}`)

    // 1. Writer #1 (2D Sim client): drive StartBtn = 1 + TankLevel = 13824 -> check Conveyor, Q7.0, FillValveCmd
    await simClient.writeMultipleCoils(0, [true, false, false, false, false, false])
    await simClient.writeMultipleRegisters(0, [13824])

    let di = await simClient.readDiscreteInputs(0, 64)
    let ir = await simClient.readInputRegisters(0, 16)
    const waitStartDeadline = Date.now() + 800
    while ((!di[0] || !di[56] || ir[0] <= 20000) && Date.now() < waitStartDeadline) {
      await new Promise((r) => setTimeout(r, 25))
      di = await simClient.readDiscreteInputs(0, 64)
      ir = await simClient.readInputRegisters(0, 16)
    }
    assert.strictEqual(di[0], true, 'expected ConveyorMotor (%Q0.0 / DI 0) active')
    assert.strictEqual(di[56], true, 'expected PhysicalRelay (%Q7.0 / DI 56) active')
    assert.ok(ir[0] > 20000, `expected FillValveCmd (%QW64 / IR 0) > 20000, got ${ir[0]}`)

    // Release StartBtn -> LineRun seal-in keeps conveyor running
    await simClient.writeMultipleCoils(0, [false, false, false, false, false, false])
    await new Promise((r) => setTimeout(r, 40))
    di = await simClient.readDiscreteInputs(0, 8)
    assert.strictEqual(di[0], true, 'seal-in latch should keep ConveyorMotor running')

    // 2. Fault #3 E2E (Analog Spike = 32000): DrainValve immediately + AlarmBeacon after 500ms TON
    await simClient.writeMultipleRegisters(0, [32000])
    const spikeDeadline = Date.now() + 1200
    let sawDrain = false
    let sawAlarm = false
    while (Date.now() < spikeDeadline) {
      di = await simClient.readDiscreteInputs(0, 8)
      if (di[2]) sawDrain = true
      if (di[3]) {
        sawAlarm = true
        break
      }
      await new Promise((r) => setTimeout(r, 60))
    }
    assert.strictEqual(sawDrain, true, 'expected DrainValve (%Q0.2 / DI 2) active on analog spike 32000')
    assert.strictEqual(sawAlarm, true, 'expected AlarmBeacon (%Q0.3 / DI 3) active after 500ms TON')

    // 3. Fault #4 E2E (Silent link > 1100 ms): PLC stays RUN, plant_link_alive === false, outputs zeroed
    await new Promise((r) => setTimeout(r, 1250))
    const statusAfterTimeout = await apiClient.getStatus(apiCfg)
    assert.strictEqual(statusAfterTimeout.ok, true)
    if (statusAfterTimeout.ok) {
      assert.strictEqual(statusAfterTimeout.data.cpu_state, 1, 'PLC must stay in RUN on plant link lost')
      assert.strictEqual(statusAfterTimeout.data.plant_link_alive, false, 'plant_link_alive must become false after >1000ms silence')
    }

    // 4. Generic Factory I/O-pattern client swap (zero PLC code changes!): write 56 coils + 16 HR
    const fioCoils = new Array(56).fill(false)
    fioCoils[0] = true // StartBtn
    fioCoils[3] = true // HeightSensor
    await factoryIoClient.writeMultipleCoils(0, fioCoils)
    await factoryIoClient.writeMultipleRegisters(0, [10000, ...new Array(15).fill(0)])

    let fioDi = await factoryIoClient.readDiscreteInputs(0, 64)
    const fioDeadline = Date.now() + 600
    while ((!fioDi[0] || !fioDi[1]) && Date.now() < fioDeadline) {
      await new Promise((r) => setTimeout(r, 25))
      fioDi = await factoryIoClient.readDiscreteInputs(0, 64)
    }
    assert.strictEqual(fioDi[0], true, 'generic client StartBtn drives ConveyorMotor without PLC change')
    assert.strictEqual(fioDi[1], true, 'generic client HeightSensor drives DiverterPusher without PLC change')

    // 5. Single-writer lock (0x06 Busy) for Client #1 while Client #2 holds lock; Client #1 reads still succeed
    let busyCaught = false
    try {
      await simClient.writeSingleCoil(0, true)
    } catch (err) {
      if (err instanceof ModbusExceptionError && err.exceptionCode === 0x06) {
        busyCaught = true
      } else {
        throw err
      }
    }
    assert.strictEqual(busyCaught, true, 'expected Modbus Exception 0x06 Busy when secondary client writes')
    const simReadOk = await simClient.readDiscreteInputs(0, 8)
    assert.strictEqual(simReadOk[0], true, 'secondary client read must still succeed while locked out of writes')

    ok('Full Software HIL E2E (--no-gpio): 2D Sim + Analog Spike Fault + 1s Link Timeout + Zero-Change Generic Client + 0x06 Busy')
  } finally {
    simClient.disconnect()
    factoryIoClient.disconnect()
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
  const demoRbc = await testDemoProjectLoadsAndCompilesCleanly()
  await testPlantPhysicsAndFaults()
  await testSimUiServer()
  await testSoftwareHilEndToEnd(demoRbc)
  console.log(`\nPhase 22: ${passed} passed, 0 failed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
