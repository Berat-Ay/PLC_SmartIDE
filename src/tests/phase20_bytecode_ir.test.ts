import assert from 'node:assert'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  bytesToHex,
  compileOb1ToRbc,
  lowerOb1ToIr,
  MemoryArea,
  Opcode,
  RBC_HEADER_SIZE,
  RBC_MAGIC,
  RBC_MAX_STACK_DEPTH,
  RBC_SHA256_OFFSET,
  RBC_TARGET_ABI_TINKER_V1,
  RBC_VERSION,
  sha256,
  verifyRbc
} from '../shared/bytecode/index'
import { CPU_1214C_PROFILE, CPU_TINKER_SOFTPLC_PROFILE, getCpuProfile } from '../shared/constants/cpuProfiles'
import { parseS7Address } from '../shared/constants/s7rules'
import { LadBlockDefinition } from '../shared/types/blocks'
import { TagTable } from '../shared/types/tags'
import { PlcRuntimeEngine } from '../renderer/src/runtime/PlcRuntimeEngine'

console.log('\n=== PHASE 20: BYTECODE IR, TINKER PROFILE & GOLDEN VECTORS ===\n')

let passed = 0
function ok(label: string): void {
  console.log(`  ok  ${label}`)
  passed++
}

function makeOb1(networks: LadBlockDefinition['networks']): LadBlockDefinition {
  return {
    blockType: 'OB',
    blockNumber: 1,
    name: 'Main',
    fileName: 'OB1_Main.lad.json',
    optimizedAccess: false,
    schemaVersion: '1.0',
    interface: { input: [], output: [], inOut: [], static: [], temp: [], constant: [] },
    networks
  }
}

function signRawRbc(
  code: Uint8Array,
  opts: { version?: number; timerCount?: number; counterCount?: number; edgeCount?: number } = {}
): Uint8Array {
  const buf = new Uint8Array(RBC_HEADER_SIZE + code.length)
  const view = new DataView(buf.buffer)
  buf.set(RBC_MAGIC, 0)
  view.setUint16(4, opts.version ?? RBC_VERSION, true)
  view.setUint16(6, RBC_TARGET_ABI_TINKER_V1, true)
  view.setUint16(8, 0, true)
  view.setUint16(10, 10, true)
  view.setUint16(12, 150, true)
  view.setUint16(14, 96, true)
  view.setUint16(16, 96, true)
  view.setUint16(18, 256, true)
  view.setUint16(20, 64, true)
  view.setUint16(22, 16, true)
  view.setUint16(24, opts.timerCount ?? 0, true)
  view.setUint16(26, opts.counterCount ?? 0, true)
  view.setUint16(28, opts.edgeCount ?? 0, true)
  view.setUint16(30, RBC_MAX_STACK_DEPTH, true)
  view.setUint32(32, RBC_HEADER_SIZE, true)
  view.setUint32(36, code.length, true)
  buf.set(code, RBC_HEADER_SIZE)
  const digest = sha256(buf)
  buf.set(digest, RBC_SHA256_OFFSET)
  return buf
}

// -----------------------------------------------------------------------------
// 1. Pure-TS SHA-256 parity against Node crypto
// -----------------------------------------------------------------------------
for (const sample of [
  new Uint8Array(0),
  new TextEncoder().encode('Rungline Tinker SoftPLC .rbc v1'),
  Uint8Array.from({ length: 257 }, (_, i) => (i * 37) & 0xff)
]) {
  const expected = crypto.createHash('sha256').update(sample).digest('hex')
  const actual = bytesToHex(sha256(sample))
  assert.strictEqual(actual, expected)
}
ok('Pure-TS sha256 matches Node crypto across empty, ASCII, and multi-block buffers')

// -----------------------------------------------------------------------------
// 2. Tinker SoftPLC CPU profile & single-threshold watchdog
// -----------------------------------------------------------------------------
const tinker = getCpuProfile('tinker-softplc')
assert.ok(tinker)
assert.strictEqual(tinker?.id, CPU_TINKER_SOFTPLC_PROFILE.id)
assert.strictEqual(tinker?.inputBytes, 96)
assert.strictEqual(tinker?.outputBytes, 96)
assert.strictEqual(tinker?.merkerBytes, 256)
assert.strictEqual(tinker?.singleThresholdWatchdog, true)
assert.strictEqual(tinker?.defaultDiChannels.length, 64)
assert.strictEqual(tinker?.defaultDqChannels.length, 64)
assert.strictEqual(tinker?.defaultAiChannels.length, 16)
assert.strictEqual(tinker?.defaultAqChannels.length, 16)
assert.strictEqual(tinker?.defaultAiChannels[0].address, '%IW64')
assert.strictEqual(tinker?.defaultAiChannels[15].address, '%IW94')
assert.strictEqual(getCpuProfile('Rungline Tinker SoftPLC (RK3288)')?.id, 'tinker-softplc')
ok('CPU_TINKER_SOFTPLC_PROFILE exposes 96/96/256 layout and resolves by id/name')

{
  const runWatchdogCase = (profile: typeof CPU_1214C_PROFILE, cycleMs: number): string => {
    const engine = new PlcRuntimeEngine()
    engine.loadProject({
      projectPath: '',
      metadata: {
        id: 'wd',
        name: 'wd',
        targetCpu: 'Virtual S7-1500',
        firmwareVersion: 'V1.0',
        schemaVersion: '1.0.0',
        createdAt: '',
        updatedAt: ''
      },
      hardware: {
        general: {
          cpuName: profile.name,
          targetCpu: profile.id,
          cycleWatchdogTimeMs: 20,
          minCycleTimeEnabled: false,
          minCycleTimeMs: 10,
          retentiveMemory: { startByte: 0, byteCount: 0 }
        },
        systemMemory: { enabled: false, byteAddress: 1 },
        clockMemory: { enabled: false, byteAddress: 0 },
        digitalIO: {
          diStartByte: 0,
          dqStartByte: 0,
          diChannels: profile.defaultDiChannels,
          dqChannels: profile.defaultDqChannels
        },
        analogIO: {
          aiChannels: profile.defaultAiChannels,
          aqChannels: profile.defaultAqChannels
        },
        organizationBlocks: [{ blockNumber: 1, name: 'Main', type: 'Cyclic', enabled: true, priority: 1, description: '' }]
      },
      tagTables: [],
      udts: [],
      dataBlocks: [],
      ladBlocks: [
        makeOb1([]),
        {
          ...makeOb1([]),
          id: 'ob80',
          fileName: 'OB80_TimeError.lad.json',
          blockNumber: 80,
          name: 'OB80_TimeError'
        }
      ],
      sclBlocks: []
    })
    engine.start({ manualScans: true })

    const origNow = performance.now.bind(performance)
    let calls = 0
    performance.now = () => {
      calls++
      return calls === 1 ? 1000 : 1000 + cycleMs
    }
    try {
      engine.scanOnce()
    } finally {
      performance.now = origNow
    }
    return engine.getState()
  }

  assert.strictEqual(runWatchdogCase(CPU_1214C_PROFILE, 25), 'RUN')
  assert.strictEqual(runWatchdogCase(CPU_TINKER_SOFTPLC_PROFILE, 25), 'ERROR')
  ok('Tinker SoftPLC enforces 1x single-threshold watchdog STOP while S7-1214C keeps 2x')
}

// -----------------------------------------------------------------------------
// 3. Compiler negative cases
// -----------------------------------------------------------------------------
const baseTags: TagTable = { id: 't', name: 'Default', fileName: 'd.tags.json', tags: [] }

{
  const writeI0 = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Illegal write to %I0.0',
        nodes: [{ id: 'c1', kind: 'coil', coilType: 'OUTPUT_COIL', operand: '%I0.0' }]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(writeI0.ok, false)
  assert.ok(writeI0.diagnostics.some((d) => d.code === 'ERR_READONLY_INPUT_WRITE'))

  const writeI7 = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Illegal write to GPIO %I7.0',
        nodes: [{ id: 'c1', kind: 'coil', coilType: 'SET_COIL', operand: '%I7.0' }]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(writeI7.ok, false)
  assert.ok(writeI7.diagnostics.some((d) => d.code === 'ERR_READONLY_INPUT_WRITE'))

  const gapBit = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Gap bit %I8.0',
        nodes: [
          { id: 'c1', kind: 'contact', contactType: 'NO_CONTACT', operand: '%I8.0' },
          { id: 'c2', kind: 'coil', coilType: 'OUTPUT_COIL', operand: '%Q0.0' }
        ]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(gapBit.ok, false)
  assert.ok(gapBit.diagnostics.some((d) => d.code === 'ERR_UNMAPPED_IO_GAP'))

  const gapWord = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Gap word %IW10',
        nodes: [{ id: 'm1', kind: 'math', boxType: 'MOVE', in1: '%IW10', out: '%QW64' }]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(gapWord.ok, false)
  assert.ok(gapWord.diagnostics.some((d) => d.code === 'ERR_UNMAPPED_IO_GAP'))

  const oobMerker = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Out of range %M260.0',
        nodes: [{ id: 'c1', kind: 'coil', coilType: 'OUTPUT_COIL', operand: '%M260.0' }]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(oobMerker.ok, false)
  assert.ok(oobMerker.diagnostics.some((d) => d.code === 'ERR_ADDRESS_OUT_OF_RANGE'))

  const legacyNet = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Legacy elements',
        nodes: [],
        elements: [{ id: 'e1', kind: 'contact', data: { type: 'NO', operand: '%I0.0' } }]
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(legacyNet.ok, false)
  assert.ok(legacyNet.diagnostics.some((d) => d.code === 'ERR_LEGACY_LAD_FORMAT'))

  const sclNet = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Hybrid SCL',
        isSclNetwork: true,
        sclCode: '%Q0.0 := TRUE;',
        nodes: []
      }
    ]),
    [baseTags]
  )
  assert.strictEqual(sclNet.ok, false)
  assert.ok(sclNet.diagnostics.some((d) => d.code === 'ERR_SCL_NOT_SUPPORTED_IN_V1'))
}
ok('Compiler rejects %I/%I7 writes, unmapped %I8/%IW10 gap, OOB %M260, legacy elements, and hybrid SCL')

// -----------------------------------------------------------------------------
// 4. Verifier negative cases
// -----------------------------------------------------------------------------
{
  const valid = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Simple',
        nodes: [
          { id: 'c1', kind: 'contact', contactType: 'NO_CONTACT', operand: '%I0.0' },
          { id: 'q1', kind: 'coil', coilType: 'OUTPUT_COIL', operand: '%Q0.0' }
        ]
      }
    ]),
    [baseTags]
  )
  assert.ok(valid.ok && valid.bytes)

  // 1-bit tamper in SHA/payload
  const tampered = new Uint8Array(valid.bytes)
  tampered[tampered.length - 1] ^= 0x01
  const tamperRes = verifyRbc(tampered)
  assert.strictEqual(tamperRes.valid, false)
  assert.ok(tamperRes.errors.some((e) => e.includes('SHA-256')))

  // Wrong version (signed properly so version error is isolated)
  const wrongVer = signRawRbc(new Uint8Array([Opcode.HALT]), { version: 99 })
  const verRes = verifyRbc(wrongVer)
  assert.strictEqual(verRes.valid, false)
  assert.ok(verRes.errors.some((e) => e.includes('Unsupported version')))

  // Backward jump (rel_off = -3)
  const backJmp = signRawRbc(new Uint8Array([Opcode.JMP, 0xfd, 0xff, Opcode.HALT]))
  const backRes = verifyRbc(backJmp)
  assert.strictEqual(backRes.valid, false)
  assert.ok(backRes.errors.some((e) => e.includes('backward/self jump')))

  // Unaligned jump target (jumps +1 into middle of 3-byte JMP operand)
  const unaligned = signRawRbc(new Uint8Array([Opcode.JMP, 0x01, 0x00, Opcode.JMP, 0x01, 0x00, Opcode.HALT]))
  const unalignedRes = verifyRbc(unaligned)
  assert.strictEqual(unalignedRes.valid, false)
  assert.ok(unalignedRes.errors.some((e) => e.includes('Unaligned')))

  // Stack-height mismatch at join point (e.g. ENO=false branch leaves extra slot without POP)
  // pc=0: PUSH_FALSE (h=1)
  // pc=1: JMP_IF_FALSE +2 -> target pc=6 (h=0)
  // pc=4: PUSH_TRUE (h=1)
  // pc=5: PUSH_TRUE (h=2) -- leaks 1 slot!
  // pc=6: POP (join point sees h=0 from pc=1 and h=2 from pc=5 -> mismatch!)
  // pc=7: HALT
  const stackMismatch = signRawRbc(
    new Uint8Array([
      Opcode.PUSH_FALSE,
      Opcode.JMP_IF_FALSE, 0x02, 0x00,
      Opcode.PUSH_TRUE,
      Opcode.PUSH_TRUE,
      Opcode.POP,
      Opcode.HALT
    ])
  )
  const mismatchRes = verifyRbc(stackMismatch)
  assert.strictEqual(mismatchRes.valid, false)
  assert.ok(mismatchRes.errors.some((e) => e.includes('Stack height mismatch')))

  // Raw bytecode attempt to write %I0.0 via ST_BIT
  const rawWriteI = signRawRbc(
    new Uint8Array([
      Opcode.PUSH_TRUE,
      Opcode.ST_BIT, MemoryArea.I, 0x00, 0x00, 0x00,
      Opcode.HALT
    ])
  )
  const rawWriteRes = verifyRbc(rawWriteI)
  assert.strictEqual(rawWriteRes.valid, false)
  assert.ok(rawWriteRes.errors.some((e) => e.includes('read-only input area I')))
}
ok('verifyRbc catches 1-bit SHA tamper, wrong version, backward jump, unaligned jump, stack mismatch, and raw %I write')

// -----------------------------------------------------------------------------
// 5. Shared golden test vectors (compile byte-exact + TS runtime execution)
// -----------------------------------------------------------------------------
const goldenDir = path.resolve(process.cwd(), 'tests/golden_vectors')
const vectorFiles = fs.readdirSync(goldenDir).filter((f) => f.endsWith('.json')).sort()
assert.strictEqual(vectorFiles.length, 6)

for (const file of vectorFiles) {
  const vec = JSON.parse(fs.readFileSync(path.join(goldenDir, file), 'utf-8'))
  const tagTable: TagTable = { id: 'tt1', name: 'Default', fileName: 'default.tags.json', tags: vec.tags }

  const compiled = compileOb1ToRbc(vec.ob1, [tagTable], { scanCycleMs: 10, watchdogMs: 150 })
  assert.ok(compiled.ok && compiled.bytes && compiled.meta, `Compile failed for ${file}`)
  const verified = verifyRbc(compiled.bytes)
  assert.strictEqual(verified.valid, true, `Verify failed for ${file}: ${verified.errors.join('; ')}`)
  assert.strictEqual(
    Buffer.from(compiled.bytes).toString('base64'),
    vec.rbc_base64,
    `Bytecode mismatch against golden rbc_base64 in ${file}`
  )
  assert.deepStrictEqual(compiled.meta, vec.meta, `Metadata mismatch in ${file}`)

  let nowMs = 0
  const engine = new PlcRuntimeEngine()
  engine.setClock(() => nowMs)
  engine.loadProject({
    projectPath: '',
    metadata: {
      id: 'gv',
      name: vec.name,
      targetCpu: 'Virtual S7-1500',
      firmwareVersion: 'V1.0',
      schemaVersion: '1.0.0',
      createdAt: '',
      updatedAt: ''
    },
    hardware: {
      general: {
        cpuName: CPU_TINKER_SOFTPLC_PROFILE.name,
        targetCpu: CPU_TINKER_SOFTPLC_PROFILE.id,
        cycleWatchdogTimeMs: 150,
        minCycleTimeEnabled: false,
        minCycleTimeMs: 10,
        retentiveMemory: { startByte: 0, byteCount: 0 }
      },
      systemMemory: { enabled: false, byteAddress: 1 },
      clockMemory: { enabled: false, byteAddress: 0 },
      digitalIO: {
        diStartByte: 0,
        dqStartByte: 0,
        diChannels: CPU_TINKER_SOFTPLC_PROFILE.defaultDiChannels,
        dqChannels: CPU_TINKER_SOFTPLC_PROFILE.defaultDqChannels
      },
      analogIO: {
        aiChannels: CPU_TINKER_SOFTPLC_PROFILE.defaultAiChannels,
        aqChannels: CPU_TINKER_SOFTPLC_PROFILE.defaultAqChannels
      },
      organizationBlocks: [{ blockNumber: 1, name: 'Main', type: 'Cyclic', enabled: true, priority: 1, description: '' }]
    },
    tagTables: [tagTable],
    udts: [],
    dataBlocks: [],
    ladBlocks: [vec.ob1],
    sclBlocks: []
  })
  engine.start({ manualScans: true })

  for (let ci = 0; ci < vec.cycles.length; ci++) {
    const c = vec.cycles[ci]
    nowMs += c.dt_ms
    for (const [addr, val] of Object.entries(c.inputs?.bits || {})) {
      const p = parseS7Address(addr)
      engine.memory.writeBit(p.area, p.byteAddress, p.bitAddress || 0, Boolean(val))
    }
    for (const [addr, val] of Object.entries(c.inputs?.words || {})) {
      const p = parseS7Address(addr)
      engine.memory.writeWord(p.area, p.byteAddress, Number(val))
    }
    engine.scanOnce()

    for (const [addr, exp] of Object.entries(c.expect?.bits || {})) {
      const p = parseS7Address(addr)
      const got = engine.memory.readBit(p.area, p.byteAddress, p.bitAddress || 0)
      assert.strictEqual(got, Boolean(exp), `${file} cycle ${ci} bit ${addr}`)
    }
    for (const [addr, exp] of Object.entries(c.expect?.words || {})) {
      const p = parseS7Address(addr)
      const got = engine.memory.readWord(p.area, p.byteAddress)
      assert.strictEqual(got, Number(exp), `${file} cycle ${ci} word ${addr}`)
    }
    for (const [addr, exp] of Object.entries(c.expect?.reals || {})) {
      const p = parseS7Address(addr)
      const got = engine.memory.readReal(p.area, p.byteAddress)
      assert.ok(Math.abs(got - Number(exp)) <= 1e-3, `${file} cycle ${ci} real ${addr}: got ${got}`)
    }
    for (const [name, exp] of Object.entries(c.expect?.timers || {}) as Array<[string, { Q: boolean; ET: number }]>) {
      const got = engine.memory.getTimer(name)
      assert.strictEqual(got.Q, exp.Q, `${file} cycle ${ci} timer ${name}.Q`)
      assert.strictEqual(Math.round(got.ET), exp.ET, `${file} cycle ${ci} timer ${name}.ET`)
    }
    for (const [name, exp] of Object.entries(c.expect?.counters || {}) as Array<
      [string, { QU?: boolean; QD?: boolean; CV?: number }]
    >) {
      const got = engine.memory.getCounter(name)
      if (exp.QU !== undefined) assert.strictEqual(got.QU, exp.QU, `${file} cycle ${ci} ${name}.QU`)
      if (exp.QD !== undefined) assert.strictEqual(got.QD, exp.QD, `${file} cycle ${ci} ${name}.QD`)
      if (exp.CV !== undefined) assert.strictEqual(got.CV, exp.CV, `${file} cycle ${ci} ${name}.CV`)
    }
  }

  ok(`Golden vector ${file} compiled byte-exact and passed ${vec.cycles.length} runtime cycles`)
}

// -----------------------------------------------------------------------------
// 6. Pre-M5 Hardening Regressions (I32<->F32 coercion, S7 ints, literals, bounds)
// -----------------------------------------------------------------------------
{
  const tags: TagTable = {
    id: 'rt',
    name: 'RegTags',
    fileName: 'reg.tags.json',
    tags: [
      { id: 'r1', name: 'EtReal', dataType: 'REAL', address: '%MD60' },
      { id: 'r2', name: 'CvReal', dataType: 'REAL', address: '%MD64' },
      { id: 'r3', name: 'AddReal', dataType: 'REAL', address: '%MD68' },
      { id: 'r4', name: 'UintTag', dataType: 'UINT', address: '%MW10' },
      { id: 'r5', name: 'UdintTag', dataType: 'UDINT', address: '%MD72' },
      { id: 'r6', name: 'TimeTag', dataType: 'TIME', address: '%MD76' }
    ]
  }

  // ADD(INT) / Timer.ET / Counter.CV -> REAL emits I32_TO_F32 + ST_F32
  const coerceOb1 = makeOb1([
    {
      id: 'n1',
      networkNumber: 1,
      title: 'TON ET to REAL',
      nodes: [
        { id: 'n1_c', kind: 'contact', contactType: 'NO_CONTACT', operand: '%I0.0' },
        {
          id: 'n1_t',
          kind: 'timer',
          timerType: 'TON',
          instanceDb: 'T1',
          inOperand: 'RLO',
          ptOperand: 'T#50ms',
          qOperand: 'Q',
          etOperand: 'EtReal'
        }
      ]
    },
    {
      id: 'n2',
      networkNumber: 2,
      title: 'CTU CV to REAL',
      nodes: [
        { id: 'n2_c', kind: 'contact', contactType: 'NO_CONTACT', operand: '%I0.1' },
        {
          id: 'n2_cnt',
          kind: 'counter',
          counterType: 'CTU',
          instanceDb: 'C1',
          cuCdOperand: 'RLO',
          rLdOperand: '%I0.2',
          pvOperand: '5',
          qOperand: 'QU',
          cvOperand: 'CvReal'
        }
      ]
    },
    {
      id: 'n3',
      networkNumber: 3,
      title: 'ADD(INT) to REAL',
      nodes: [
        { id: 'n3_add', kind: 'math', boxType: 'ADD', in1: '10', in2: '20', out: 'AddReal', dataType: 'INT' }
      ]
    }
  ])
  const lowered = lowerOb1ToIr(coerceOb1, [tags])
  assert.strictEqual(lowered.ok, true)
  const i32ToF32Count = lowered.ops.filter((o) => o.op === Opcode.I32_TO_F32).length
  const stF32Count = lowered.ops.filter((o) => o.op === Opcode.ST_F32).length
  assert.strictEqual(i32ToF32Count, 3, 'Expected I32_TO_F32 for TON.ET, CTU.CV, and ADD(INT)->REAL')
  assert.strictEqual(stF32Count, 3)
  const compiledCoerce = compileOb1ToRbc(coerceOb1, [tags])
  assert.strictEqual(compiledCoerce.ok, true)

  // Timer.qOperand pointing to non-BOOL (%MW10) must fail with ERR_TYPE_MISMATCH
  const badTimerQ = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'Bad timer Q',
        nodes: [
          {
            id: 'n1_t',
            kind: 'timer',
            timerType: 'TON',
            instanceDb: 'T1',
            inOperand: 'RLO',
            ptOperand: 'T#50ms',
            qOperand: 'UintTag',
            etOperand: 'ET'
          }
        ]
      }
    ]),
    [tags]
  )
  assert.strictEqual(badTimerQ.ok, false)
  assert.ok(badTimerQ.diagnostics.some((d) => d.code === 'ERR_TYPE_MISMATCH'))

  // UINT / UDINT / TIME tags in ADD compile to ADD_I32 (not ADD_F32)
  const intVariants = lowerOb1ToIr(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'UINT ADD',
        nodes: [{ id: 'm1', kind: 'math', boxType: 'ADD', in1: 'UintTag', in2: '1', out: 'UintTag' }]
      },
      {
        id: 'n2',
        networkNumber: 2,
        title: 'UDINT ADD',
        nodes: [{ id: 'm2', kind: 'math', boxType: 'ADD', in1: 'UdintTag', in2: '1', out: 'UdintTag' }]
      },
      {
        id: 'n3',
        networkNumber: 3,
        title: 'TIME ADD',
        nodes: [{ id: 'm3', kind: 'math', boxType: 'ADD', in1: 'TimeTag', in2: 'T#100ms', out: 'TimeTag' }]
      }
    ]),
    [tags]
  )
  assert.strictEqual(intVariants.ok, true)
  assert.strictEqual(intVariants.ops.filter((o) => o.op === Opcode.ADD_I32).length, 3)
  assert.strictEqual(intVariants.ops.filter((o) => o.op === Opcode.ADD_F32).length, 0)

  // S7 radix and typed literals compile & verify cleanly
  const literalsCompiled = compileOb1ToRbc(
    makeOb1([
      {
        id: 'n1',
        networkNumber: 1,
        title: 'S7 literals',
        nodes: [
          { id: 'm1', kind: 'math', boxType: 'MOVE', in1: '16#FF', out: 'UintTag' },
          { id: 'm2', kind: 'math', boxType: 'ADD', in1: '2#1010_0101', in2: 'INT#-10', out: '%MW12', dataType: 'INT' },
          { id: 'm3', kind: 'math', boxType: 'MOVE', in1: 'REAL#3.14', out: 'AddReal' }
        ]
      }
    ]),
    [tags]
  )
  assert.strictEqual(literalsCompiled.ok, true)

  // verifyRbc rejects piiBytes != 96 and merkerBytes > 256 matching Rust
  const baseValid = signRawRbc(new Uint8Array([Opcode.HALT]))
  const badPii = new Uint8Array(baseValid)
  new DataView(badPii.buffer).setUint16(14, 128, true) // piiBytes = 128
  badPii.fill(0, RBC_SHA256_OFFSET, RBC_SHA256_OFFSET + 32)
  badPii.set(sha256(badPii), RBC_SHA256_OFFSET)
  assert.strictEqual(verifyRbc(badPii).valid, false)

  const badMerker = new Uint8Array(baseValid)
  new DataView(badMerker.buffer).setUint16(18, 512, true) // merkerBytes = 512
  badMerker.fill(0, RBC_SHA256_OFFSET, RBC_SHA256_OFFSET + 32)
  badMerker.set(sha256(badMerker), RBC_SHA256_OFFSET)
  assert.strictEqual(verifyRbc(badMerker).valid, false)

  ok('Pre-M5 hardening: I32<->F32 coercion, ERR_TYPE_MISMATCH, UINT/UDINT/TIME ints, S7 literals, and verifier bounds')
}

console.log(`\nPhase 20: ${passed} passed, 0 failed\n`)
