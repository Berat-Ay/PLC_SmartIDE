import { CpuProfile, CPU_TINKER_SOFTPLC_PROFILE } from '../constants/cpuProfiles'
import { LadBlockDefinition } from '../types/blocks'
import { CpuConfig } from '../types/hardware'
import {
  LadderCoilNode,
  LadderComparatorNode,
  LadderContactNode,
  LadderCounterNode,
  LadderMathNode,
  LadderNode,
  LadderParallelBranchNode,
  LadderTimerNode
} from '../types/ladder'
import { TagTable } from '../types/tags'
import {
  buildTagIndex,
  ResolvedMemoryRef,
  ResolvedOperand,
  resolveMemoryAddress,
  resolveReadOperand,
  TagIndex
} from './addressResolver'
import { BytecodeDiagnostic, CompiledProgramMeta, IrOp, Opcode } from './schema'

export interface LoweringOptions {
  scanCycleMs?: number
  watchdogMs?: number
  profile?: CpuProfile
  hardware?: Pick<CpuConfig, 'systemMemory' | 'clockMemory'>
}

export interface LoweringResult {
  ok: boolean
  ops: IrOp[]
  meta?: CompiledProgramMeta
  diagnostics: BytecodeDiagnostic[]
}

function cleanName(raw: string | undefined, fallback: string): string {
  const s = (raw || '').replace(/^["']|["']$/g, '').trim().toUpperCase()
  return s || fallback
}

function isPinPlaceholder(raw: string | undefined, pinNames: string[], instName?: string): boolean {
  const s = (raw || '').replace(/^["']|["']$/g, '').trim().toUpperCase()
  if (!s || pinNames.includes(s)) return true
  if (instName) {
    for (const pin of pinNames) {
      if (s === `${instName}.${pin}`) return true
    }
  }
  return false
}

function emitLoadMemory(ops: IrOp[], ref: ResolvedMemoryRef): void {
  switch (ref.valueKind) {
    case 'BOOL':
      ops.push({ op: Opcode.LD_BIT, addr: ref.addr })
      break
    case 'I16':
      ops.push({ op: Opcode.LD_I16, addr: ref.addr })
      break
    case 'U16':
      ops.push({ op: Opcode.LD_U16, addr: ref.addr })
      break
    case 'I32':
      ops.push({ op: Opcode.LD_I32, addr: ref.addr })
      break
    case 'F32':
      ops.push({ op: Opcode.LD_F32, addr: ref.addr })
      break
  }
}

function emitStoreMemory(ops: IrOp[], ref: ResolvedMemoryRef): void {
  switch (ref.valueKind) {
    case 'BOOL':
      ops.push({ op: Opcode.ST_BIT, addr: ref.addr })
      break
    case 'I16':
      ops.push({ op: Opcode.ST_I16, addr: ref.addr })
      break
    case 'U16':
      ops.push({ op: Opcode.ST_U16, addr: ref.addr })
      break
    case 'I32':
      ops.push({ op: Opcode.ST_I32, addr: ref.addr })
      break
    case 'F32':
      ops.push({ op: Opcode.ST_F32, addr: ref.addr })
      break
  }
}

function operandSourceKind(opnd: ResolvedOperand): 'BOOL' | 'I32' | 'F32' {
  if (opnd.kind === 'literal') return opnd.valueKind
  if (opnd.kind === 'memory') {
    return opnd.valueKind === 'BOOL' ? 'BOOL' : opnd.valueKind === 'F32' ? 'F32' : 'I32'
  }
  if (opnd.kind === 'timer_q' || opnd.kind === 'counter_qu' || opnd.kind === 'counter_qd') {
    return 'BOOL'
  }
  return 'I32'
}

const INT_16_TYPES = new Set(['INT', 'UINT', 'WORD', 'SINT', 'USINT', 'BYTE'])
const INT_32_TYPES = new Set(['DINT', 'UDINT', 'DWORD', 'TIME'])

function emitCoerceAndStore(
  ops: IrOp[],
  srcKind: 'BOOL' | 'I32' | 'F32',
  destRef: ResolvedMemoryRef,
  netNum: number,
  nodeId: string | undefined,
  diagnostics: BytecodeDiagnostic[]
): boolean {
  const destIsBool = destRef.valueKind === 'BOOL'
  if ((srcKind === 'BOOL') !== destIsBool) {
    diagnostics.push({
      severity: 'Error',
      code: 'ERR_TYPE_MISMATCH',
      message: `Type mismatch: cannot store ${srcKind} into ${destRef.valueKind} operand '${destRef.rawAddress}'.`,
      networkNumber: netNum,
      nodeId
    })
    return false
  }
  if (srcKind === 'I32' && destRef.valueKind === 'F32') {
    ops.push({ op: Opcode.I32_TO_F32 })
  } else if (srcKind === 'F32' && destRef.valueKind !== 'F32') {
    ops.push({ op: Opcode.F32_TO_I32 })
  }
  emitStoreMemory(ops, destRef)
  return true
}

function emitLoadValue(
  ops: IrOp[],
  opnd: ResolvedOperand,
  targetKind: 'BOOL' | 'I32' | 'F32',
  timerIds: Map<string, number>,
  counterIds: Map<string, number>
): void {
  let sourceKind: 'BOOL' | 'I32' | 'F32' = 'I32'

  if (opnd.kind === 'literal') {
    if (opnd.valueKind === 'BOOL') {
      ops.push({ op: opnd.value ? Opcode.PUSH_TRUE : Opcode.PUSH_FALSE })
      sourceKind = 'BOOL'
    } else if (opnd.valueKind === 'F32') {
      ops.push({ op: Opcode.PUSH_F32, value: Number(opnd.value) })
      sourceKind = 'F32'
    } else {
      ops.push({ op: Opcode.PUSH_I32, value: Number(opnd.value) | 0 })
      sourceKind = 'I32'
    }
  } else if (opnd.kind === 'memory') {
    emitLoadMemory(ops, opnd)
    sourceKind = opnd.valueKind === 'BOOL' ? 'BOOL' : opnd.valueKind === 'F32' ? 'F32' : 'I32'
  } else if (opnd.kind === 'timer_q') {
    ops.push({ op: Opcode.LD_TMR_Q, timerId: timerIds.get(opnd.instanceName)! })
    sourceKind = 'BOOL'
  } else if (opnd.kind === 'timer_et') {
    ops.push({ op: Opcode.LD_TMR_ET, timerId: timerIds.get(opnd.instanceName)! })
    sourceKind = 'I32'
  } else if (opnd.kind === 'counter_qu') {
    ops.push({ op: Opcode.LD_CNT_QU, counterId: counterIds.get(opnd.instanceName)! })
    sourceKind = 'BOOL'
  } else if (opnd.kind === 'counter_qd') {
    ops.push({ op: Opcode.LD_CNT_QD, counterId: counterIds.get(opnd.instanceName)! })
    sourceKind = 'BOOL'
  } else if (opnd.kind === 'counter_cv') {
    ops.push({ op: Opcode.LD_CNT_CV, counterId: counterIds.get(opnd.instanceName)! })
    sourceKind = 'I32'
  }

  if (targetKind === 'F32' && sourceKind !== 'F32') {
    ops.push({ op: Opcode.I32_TO_F32 })
  } else if (targetKind === 'I32' && sourceKind === 'F32') {
    ops.push({ op: Opcode.F32_TO_I32 })
  }
}

export function lowerOb1ToIr(
  ob1: LadBlockDefinition,
  tagTables: TagTable[],
  options: LoweringOptions = {}
): LoweringResult {
  const diagnostics: BytecodeDiagnostic[] = []
  const profile = options.profile || CPU_TINKER_SOFTPLC_PROFILE
  const scanCycleMs = options.scanCycleMs ?? 10
  const watchdogMs = options.watchdogMs ?? 150

  if (options.hardware?.systemMemory?.enabled) {
    diagnostics.push({
      severity: 'Warning',
      code: 'WARN_SYSTEM_MEMORY_UNSUPPORTED',
      message: `System Memory (%MB${options.hardware.systemMemory.byteAddress}) is enabled in Hardware Config, but Tinker SoftPLC v1 does not auto-drive system memory bits.`
    })
  }
  if (options.hardware?.clockMemory?.enabled) {
    diagnostics.push({
      severity: 'Warning',
      code: 'WARN_CLOCK_MEMORY_UNSUPPORTED',
      message: `Clock Memory (%MB${options.hardware.clockMemory.byteAddress}) is enabled in Hardware Config, but Tinker SoftPLC v1 does not auto-drive clock pulse bits. Use TON/TP timers instead.`
    })
  }

  if (ob1.blockType !== 'OB' || ob1.blockNumber !== 1) {
    diagnostics.push({
      severity: 'Error',
      code: 'ERR_ONLY_OB1_SUPPORTED',
      message: `Tinker SoftPLC v1 supports only OB1 LAD; got ${ob1.blockType}${ob1.blockNumber}.`
    })
    return { ok: false, ops: [], diagnostics }
  }

  const tagIndex: TagIndex = buildTagIndex(tagTables)
  const timerIds = new Map<string, number>()
  const counterIds = new Map<string, number>()
  const edgeIds = new Map<string, number>()

  // Pass 1: Collect timer/counter/edge instances and reject unsupported structures early.
  const scanNode = (node: LadderNode, netNum: number): void => {
    switch (node.kind) {
      case 'timer': {
        const t = node as LadderTimerNode
        const inst = cleanName(t.instanceDb || (t as unknown as { operand?: string }).operand, t.id || 'T1')
        if (!timerIds.has(inst)) timerIds.set(inst, timerIds.size)
        return
      }
      case 'counter': {
        const c = node as LadderCounterNode
        const inst = cleanName(c.instanceDb || (c as unknown as { operand?: string }).operand, c.id || 'C1')
        if (!counterIds.has(inst)) counterIds.set(inst, counterIds.size)
        return
      }
      case 'contact': {
        const c = node as LadderContactNode
        if (c.contactType === 'P_TRIG' || c.contactType === 'N_TRIG') {
          const edgeKey = cleanName(c.edgeTag || c.address || c.operand, c.id)
          if (!edgeIds.has(edgeKey)) edgeIds.set(edgeKey, edgeIds.size)
        }
        return
      }
      case 'parallel': {
        const p = node as LadderParallelBranchNode
        for (const branch of p.branches) {
          for (const sub of branch) scanNode(sub, netNum)
        }
        return
      }
      case 'emptyBox': {
        diagnostics.push({
          severity: 'Error',
          code: 'ERR_UNSUPPORTED_NODE',
          message: `EmptyBox '${node.instruction}' is not allowed in compiled bytecode.`,
          networkNumber: netNum,
          nodeId: node.id
        })
        return
      }
      default:
        return
    }
  }

  for (const net of ob1.networks || []) {
    if (net.isSclNetwork || net.sclCode) {
      diagnostics.push({
        severity: 'Error',
        code: 'ERR_SCL_NOT_SUPPORTED_IN_V1',
        message: `Network ${net.networkNumber}: Hybrid SCL networks are not supported in Tinker SoftPLC v1.`,
        networkNumber: net.networkNumber
      })
    }
    if (net.elements && net.elements.length > 0 && (!net.nodes || net.nodes.length === 0)) {
      diagnostics.push({
        severity: 'Error',
        code: 'ERR_LEGACY_LAD_FORMAT',
        message: `Network ${net.networkNumber}: Legacy 'elements' LAD format is rejected; use 'nodes' AST.`,
        networkNumber: net.networkNumber
      })
    }
    for (const node of net.nodes || []) {
      scanNode(node, net.networkNumber)
    }
  }

  if (diagnostics.some((d) => d.severity === 'Error')) {
    return { ok: false, ops: [], diagnostics }
  }

  const timerNames = new Set(timerIds.keys())
  const counterNames = new Set(counterIds.keys())
  const ops: IrOp[] = []
  let labelSeq = 0
  const nextLabel = (prefix: string): string => `${prefix}_${labelSeq++}`

  const recordErr = (err: BytecodeDiagnostic, netNum: number, nodeId?: string): void => {
    diagnostics.push({ ...err, networkNumber: netNum, nodeId })
  }

  const resolveMem = (
    raw: string | undefined,
    access: 'read' | 'write',
    netNum: number,
    nodeId?: string
  ): ResolvedMemoryRef | null => {
    const res = resolveMemoryAddress(raw || '', access, tagIndex, profile)
    if (res.error || !res.ref) {
      recordErr(
        res.error || { severity: 'Error', code: 'ERR_INVALID_ADDRESS', message: `Invalid address '${raw || ''}'.` },
        netNum,
        nodeId
      )
      return null
    }
    return res.ref
  }

  const resolveOpnd = (raw: string | undefined, netNum: number, nodeId?: string): ResolvedOperand | null => {
    const res = resolveReadOperand(raw || '', tagIndex, timerNames, counterNames, profile)
    if (res.error || !res.operand) {
      recordErr(
        res.error || { severity: 'Error', code: 'ERR_INVALID_ADDRESS', message: `Invalid operand '${raw || ''}'.` },
        netNum,
        nodeId
      )
      return null
    }
    return res.operand
  }

  // Every node lowering MUST preserve invariant: stack [..., rlo_in] -> [..., rlo_out].
  const lowerNode = (node: LadderNode, netNum: number): void => {
    switch (node.kind) {
      case 'contact': {
        const c = node as LadderContactNode
        const raw = (c.operand || '').trim() && (c.operand || '').trim() !== '???' ? c.operand : c.address || ''
        const opnd = resolveOpnd(raw, netNum, c.id)
        if (!opnd) return

        if (c.contactType === 'NO_CONTACT') {
          if (opnd.kind === 'memory' && opnd.valueKind === 'BOOL') {
            ops.push({ op: Opcode.LD_BIT, addr: opnd.addr })
          } else {
            emitLoadValue(ops, opnd, 'BOOL', timerIds, counterIds)
          }
          ops.push({ op: Opcode.AND })
        } else if (c.contactType === 'NC_CONTACT') {
          if (opnd.kind === 'memory' && opnd.valueKind === 'BOOL') {
            ops.push({ op: Opcode.LD_NOT_BIT, addr: opnd.addr })
          } else {
            emitLoadValue(ops, opnd, 'BOOL', timerIds, counterIds)
            ops.push({ op: Opcode.NOT })
          }
          ops.push({ op: Opcode.AND })
        } else {
          // P_TRIG / N_TRIG
          if (opnd.kind === 'memory' && opnd.valueKind === 'BOOL') {
            ops.push({ op: Opcode.LD_BIT, addr: opnd.addr })
          } else {
            emitLoadValue(ops, opnd, 'BOOL', timerIds, counterIds)
          }
          const edgeKey = cleanName(c.edgeTag || c.address || c.operand, c.id)
          const edgeId = edgeIds.get(edgeKey)!
          ops.push({ op: c.contactType === 'P_TRIG' ? Opcode.P_TRIG : Opcode.N_TRIG, edgeId })
          ops.push({ op: Opcode.AND })
        }
        return
      }

      case 'coil': {
        const c = node as LadderCoilNode
        const raw = (c.operand || '').trim() && (c.operand || '').trim() !== '???' ? c.operand : c.address || ''
        const ref = resolveMem(raw, 'write', netNum, c.id)
        if (!ref) return
        if (ref.valueKind !== 'BOOL') {
          recordErr(
            {
              severity: 'Error',
              code: 'ERR_COIL_NOT_BOOL',
              message: `Coil operand '${raw}' must be a BOOL address.`
            },
            netNum,
            c.id
          )
          return
        }
        ops.push({ op: Opcode.DUP })
        const stOp =
          c.coilType === 'NEGATED_COIL'
            ? Opcode.ST_NOT_BIT
            : c.coilType === 'SET_COIL'
              ? Opcode.SET_BIT
              : c.coilType === 'RESET_COIL'
                ? Opcode.RST_BIT
                : Opcode.ST_BIT
        ops.push({ op: stOp, addr: ref.addr })
        return
      }

      case 'parallel': {
        const p = node as LadderParallelBranchNode
        if (p.branches.length === 0) return
        if (p.branches.length === 1) {
          for (const sub of p.branches[0]) lowerNode(sub, netNum)
          return
        }
        // Start with [..., rlo_in].
        // For each branch before the last: DUP -> evaluate branch -> SWAP (pushes result under rlo_in).
        // Last branch consumes the remaining rlo_in. Then reduce N results with (N-1) ORs.
        for (let bi = 0; bi < p.branches.length; bi++) {
          const isLast = bi === p.branches.length - 1
          if (!isLast) {
            ops.push({ op: Opcode.DUP })
          }
          for (const sub of p.branches[bi]) {
            lowerNode(sub, netNum)
          }
          if (!isLast) {
            ops.push({ op: Opcode.SWAP })
          }
        }
        for (let bi = 1; bi < p.branches.length; bi++) {
          ops.push({ op: Opcode.OR })
        }
        return
      }

      case 'timer': {
        const t = node as LadderTimerNode
        const inst = cleanName(t.instanceDb || (t as unknown as { operand?: string }).operand, t.id || 'T1')
        const timerId = timerIds.get(inst)!
        const ptRaw = String((t as unknown as { ptMs?: number }).ptMs ?? t.ptOperand ?? 'T#10s')
        const ptOpnd = resolveOpnd(ptRaw, netNum, t.id)
        if (!ptOpnd) return

        emitLoadValue(ops, ptOpnd, 'I32', timerIds, counterIds)
        const tOp = t.timerType === 'TOF' ? Opcode.TOF : t.timerType === 'TP' ? Opcode.TP : Opcode.TON
        ops.push({ op: tOp, timerId })

        if (!isPinPlaceholder(t.qOperand, ['Q'], inst)) {
          const qRef = resolveMem(t.qOperand, 'write', netNum, t.id)
          if (qRef) {
            ops.push({ op: Opcode.DUP })
            emitCoerceAndStore(ops, 'BOOL', qRef, netNum, t.id, diagnostics)
          }
        }
        if (!isPinPlaceholder(t.etOperand, ['ET'], inst)) {
          const etRef = resolveMem(t.etOperand, 'write', netNum, t.id)
          if (etRef) {
            ops.push({ op: Opcode.LD_TMR_ET, timerId })
            emitCoerceAndStore(ops, 'I32', etRef, netNum, t.id, diagnostics)
          }
        }
        return
      }

      case 'counter': {
        const c = node as LadderCounterNode
        const inst = cleanName(c.instanceDb || (c as unknown as { operand?: string }).operand, c.id || 'C1')
        const counterId = counterIds.get(inst)!
        const pvRaw = String(c.pvOperand ?? '10')
        const pvOpnd = resolveOpnd(pvRaw, netNum, c.id)
        if (!pvOpnd) return

        if (c.counterType === 'CTD') {
          if (!isPinPlaceholder(c.cdOperand, ['CD'], inst)) {
            const cdOpnd = resolveOpnd(c.cdOperand, netNum, c.id)
            if (!cdOpnd) return
            ops.push({ op: Opcode.POP })
            emitLoadValue(ops, cdOpnd, 'BOOL', timerIds, counterIds)
          }
          if (!isPinPlaceholder(c.rLdOperand, ['R', 'LD'], inst)) {
            const ldOpnd = resolveOpnd(c.rLdOperand, netNum, c.id)
            if (!ldOpnd) return
            emitLoadValue(ops, ldOpnd, 'BOOL', timerIds, counterIds)
          } else {
            ops.push({ op: Opcode.PUSH_FALSE })
          }
          emitLoadValue(ops, pvOpnd, 'I32', timerIds, counterIds)
          ops.push({ op: Opcode.CTD, counterId })
        } else if (c.counterType === 'CTUD') {
          if (!isPinPlaceholder(c.cuOperand, ['CU'], inst)) {
            const cuOpnd = resolveOpnd(c.cuOperand, netNum, c.id)
            if (!cuOpnd) return
            ops.push({ op: Opcode.POP })
            emitLoadValue(ops, cuOpnd, 'BOOL', timerIds, counterIds)
          }
          if (!isPinPlaceholder(c.cdOperand, ['CD'], inst)) {
            const cdOpnd = resolveOpnd(c.cdOperand, netNum, c.id)
            if (!cdOpnd) return
            emitLoadValue(ops, cdOpnd, 'BOOL', timerIds, counterIds)
          } else {
            ops.push({ op: Opcode.PUSH_FALSE })
          }
          if (!isPinPlaceholder(c.rLdOperand, ['R', 'LD'], inst)) {
            const rOpnd = resolveOpnd(c.rLdOperand, netNum, c.id)
            if (!rOpnd) return
            emitLoadValue(ops, rOpnd, 'BOOL', timerIds, counterIds)
          } else {
            ops.push({ op: Opcode.PUSH_FALSE })
          }
          // Load pin matches LadderEvaluator.ts:360 (false)
          ops.push({ op: Opcode.PUSH_FALSE })
          emitLoadValue(ops, pvOpnd, 'I32', timerIds, counterIds)
          ops.push({ op: Opcode.CTUD, counterId })
        } else {
          // CTU
          if (!isPinPlaceholder(c.cuOperand, ['CU'], inst)) {
            const cuOpnd = resolveOpnd(c.cuOperand, netNum, c.id)
            if (!cuOpnd) return
            ops.push({ op: Opcode.POP })
            emitLoadValue(ops, cuOpnd, 'BOOL', timerIds, counterIds)
          }
          if (!isPinPlaceholder(c.rLdOperand, ['R', 'LD'], inst)) {
            const rOpnd = resolveOpnd(c.rLdOperand, netNum, c.id)
            if (!rOpnd) return
            emitLoadValue(ops, rOpnd, 'BOOL', timerIds, counterIds)
          } else {
            ops.push({ op: Opcode.PUSH_FALSE })
          }
          emitLoadValue(ops, pvOpnd, 'I32', timerIds, counterIds)
          ops.push({ op: Opcode.CTU, counterId })
        }

        if (!isPinPlaceholder(c.quOperand, ['QU'], inst)) {
          const quRef = resolveMem(c.quOperand, 'write', netNum, c.id)
          if (quRef) {
            ops.push({ op: Opcode.DUP })
            emitCoerceAndStore(ops, 'BOOL', quRef, netNum, c.id, diagnostics)
          }
        }
        if (!isPinPlaceholder(c.qOperand, ['Q', 'QU', 'QD'], inst)) {
          const qRef = resolveMem(c.qOperand, 'write', netNum, c.id)
          if (qRef) {
            ops.push({ op: Opcode.DUP })
            emitCoerceAndStore(ops, 'BOOL', qRef, netNum, c.id, diagnostics)
          }
        }
        if (c.counterType === 'CTUD' && !isPinPlaceholder(c.qdOperand, ['QD'], inst)) {
          const qdRef = resolveMem(c.qdOperand, 'write', netNum, c.id)
          if (qdRef) {
            ops.push({ op: Opcode.LD_CNT_QD, counterId })
            emitCoerceAndStore(ops, 'BOOL', qdRef, netNum, c.id, diagnostics)
          }
        }
        if (!isPinPlaceholder(c.cvOperand, ['CV'], inst)) {
          const cvRef = resolveMem(c.cvOperand, 'write', netNum, c.id)
          if (cvRef) {
            ops.push({ op: Opcode.LD_CNT_CV, counterId })
            emitCoerceAndStore(ops, 'I32', cvRef, netNum, c.id, diagnostics)
          }
        }
        return
      }

      case 'comparator': {
        const cmp = node as LadderComparatorNode
        const op1 = resolveOpnd(cmp.op1, netNum, cmp.id)
        const op2 = resolveOpnd(cmp.op2, netNum, cmp.id)
        if (!op1 || !op2) return

        const isReal =
          cmp.dataType === 'REAL' ||
          (op1.kind === 'literal' && op1.valueKind === 'F32') ||
          (op2.kind === 'literal' && op2.valueKind === 'F32') ||
          (op1.kind === 'memory' && op1.valueKind === 'F32') ||
          (op2.kind === 'memory' && op2.valueKind === 'F32')

        const targetKind = isReal ? 'F32' : 'I32'
        emitLoadValue(ops, op1, targetKind, timerIds, counterIds)
        emitLoadValue(ops, op2, targetKind, timerIds, counterIds)

        type CmpOp =
          | Opcode.CMP_EQ_I32
          | Opcode.CMP_NE_I32
          | Opcode.CMP_GT_I32
          | Opcode.CMP_LT_I32
          | Opcode.CMP_GE_I32
          | Opcode.CMP_LE_I32
          | Opcode.CMP_EQ_F32
          | Opcode.CMP_NE_F32
          | Opcode.CMP_GT_F32
          | Opcode.CMP_LT_F32
          | Opcode.CMP_GE_F32
          | Opcode.CMP_LE_F32

        const cmpMap: Record<string, CmpOp> = isReal
          ? {
              CMP_EQ: Opcode.CMP_EQ_F32,
              CMP_NE: Opcode.CMP_NE_F32,
              CMP_GT: Opcode.CMP_GT_F32,
              CMP_LT: Opcode.CMP_LT_F32,
              CMP_GE: Opcode.CMP_GE_F32,
              CMP_LE: Opcode.CMP_LE_F32
            }
          : {
              CMP_EQ: Opcode.CMP_EQ_I32,
              CMP_NE: Opcode.CMP_NE_I32,
              CMP_GT: Opcode.CMP_GT_I32,
              CMP_LT: Opcode.CMP_LT_I32,
              CMP_GE: Opcode.CMP_GE_I32,
              CMP_LE: Opcode.CMP_LE_I32
            }
        ops.push({ op: cmpMap[cmp.comparatorType] || Opcode.CMP_EQ_I32 })
        ops.push({ op: Opcode.AND })
        return
      }

      case 'math': {
        const m = node as LadderMathNode
        const outRef = m.out ? resolveMem(m.out, 'write', netNum, m.id) : null
        if (m.out && !outRef) return

        const lEnFalse = nextLabel('L_en_false')
        const lDone = nextLabel('L_done')
        ops.push({ op: 'JMP_IF_FALSE_LABEL', target: lEnFalse })

        if (m.boxType === 'MOVE') {
          const in1 = resolveOpnd(m.in1 || '0', netNum, m.id)
          if (!in1) return
          const srcKind = operandSourceKind(in1)
          if (outRef) {
            const targetKind =
              outRef.valueKind === 'F32' ? 'F32' : outRef.valueKind === 'BOOL' ? 'BOOL' : 'I32'
            if ((srcKind === 'BOOL') !== (targetKind === 'BOOL')) {
              recordErr(
                {
                  severity: 'Error',
                  code: 'ERR_TYPE_MISMATCH',
                  message: `MOVE type mismatch: cannot move ${srcKind} into ${outRef.valueKind} '${outRef.rawAddress}'.`
                },
                netNum,
                m.id
              )
              return
            }
            emitLoadValue(ops, in1, targetKind, timerIds, counterIds)
            emitCoerceAndStore(ops, targetKind, outRef, netNum, m.id, diagnostics)
          } else {
            emitLoadValue(ops, in1, srcKind, timerIds, counterIds)
            ops.push({ op: Opcode.POP })
          }
          ops.push({ op: Opcode.PUSH_TRUE })
          ops.push({ op: 'JMP_LABEL', target: lDone })
          ops.push({ op: 'LABEL', label: lEnFalse })
          ops.push({ op: Opcode.PUSH_FALSE })
          ops.push({ op: 'LABEL', label: lDone })
          return
        }

        if (m.boxType === 'NORM_X' || m.boxType === 'SCALE_X') {
          const minOpnd = resolveOpnd(m.min || '0', netNum, m.id)
          const valOpnd = resolveOpnd(m.value || m.in1 || '0', netNum, m.id)
          const maxOpnd = resolveOpnd(
            m.max || m.in2 || (m.boxType === 'NORM_X' ? '27648' : '10'),
            netNum,
            m.id
          )
          if (!minOpnd || !valOpnd || !maxOpnd) return

          emitLoadValue(ops, minOpnd, 'F32', timerIds, counterIds)
          emitLoadValue(ops, valOpnd, 'F32', timerIds, counterIds)
          emitLoadValue(ops, maxOpnd, 'F32', timerIds, counterIds)
          ops.push({ op: m.boxType === 'NORM_X' ? Opcode.NORM_X : Opcode.SCALE_X })

          const lEnoFalse = nextLabel('L_eno_false')
          ops.push({ op: 'JMP_IF_FALSE_LABEL', target: lEnoFalse })
          if (outRef) {
            emitCoerceAndStore(ops, 'F32', outRef, netNum, m.id, diagnostics)
          } else {
            ops.push({ op: Opcode.POP })
          }
          ops.push({ op: Opcode.PUSH_TRUE })
          ops.push({ op: 'JMP_LABEL', target: lDone })
          ops.push({ op: 'LABEL', label: lEnoFalse })
          ops.push({ op: Opcode.POP })
          ops.push({ op: 'LABEL', label: lEnFalse })
          ops.push({ op: Opcode.PUSH_FALSE })
          ops.push({ op: 'LABEL', label: lDone })
          return
        }

        // ADD, SUB, MUL, DIV
        const in1 = resolveOpnd(m.in1 || '0', netNum, m.id)
        const in2 = resolveOpnd(m.in2 || '0', netNum, m.id)
        if (!in1 || !in2) return

        const effType = (m.dataType || outRef?.dataType || '').toUpperCase()
        const isInt16 =
          INT_16_TYPES.has(effType) ||
          (!effType && (outRef?.valueKind === 'I16' || outRef?.valueKind === 'U16'))
        const isInt32 =
          INT_32_TYPES.has(effType) || (!effType && outRef?.valueKind === 'I32')
        const isInt = isInt16 || isInt32
        const width: 16 | 32 = isInt16 ? 16 : 32

        if (isInt && m.boxType !== 'DIV') {
          // S7 integer ADD/SUB/MUL: ALWAYS store wrapped result, return ENO.
          emitLoadValue(ops, in1, 'I32', timerIds, counterIds)
          emitLoadValue(ops, in2, 'I32', timerIds, counterIds)
          const op =
            m.boxType === 'ADD'
              ? Opcode.ADD_I32
              : m.boxType === 'SUB'
                ? Opcode.SUB_I32
                : Opcode.MUL_I32
          ops.push({ op, width })
          ops.push({ op: Opcode.SWAP })
          if (outRef) {
            emitCoerceAndStore(ops, 'I32', outRef, netNum, m.id, diagnostics)
          } else {
            ops.push({ op: Opcode.POP })
          }
          ops.push({ op: 'JMP_LABEL', target: lDone })
          ops.push({ op: 'LABEL', label: lEnFalse })
          ops.push({ op: Opcode.PUSH_FALSE })
          ops.push({ op: 'LABEL', label: lDone })
          return
        }

        // DIV (int or float) or float ADD/SUB/MUL: skip OUT store and POP result when ENO == false.
        const valKind = isInt ? 'I32' : 'F32'
        emitLoadValue(ops, in1, valKind, timerIds, counterIds)
        emitLoadValue(ops, in2, valKind, timerIds, counterIds)
        if (isInt) {
          ops.push({ op: Opcode.DIV_I32, width })
        } else {
          const fOp =
            m.boxType === 'ADD'
              ? Opcode.ADD_F32
              : m.boxType === 'SUB'
                ? Opcode.SUB_F32
                : m.boxType === 'MUL'
                  ? Opcode.MUL_F32
                  : Opcode.DIV_F32
          ops.push({ op: fOp })
        }

        const lEnoFalse = nextLabel('L_eno_false')
        ops.push({ op: 'JMP_IF_FALSE_LABEL', target: lEnoFalse })
        if (outRef) {
          emitCoerceAndStore(ops, valKind, outRef, netNum, m.id, diagnostics)
        } else {
          ops.push({ op: Opcode.POP })
        }
        ops.push({ op: Opcode.PUSH_TRUE })
        ops.push({ op: 'JMP_LABEL', target: lDone })
        ops.push({ op: 'LABEL', label: lEnoFalse })
        ops.push({ op: Opcode.POP })
        ops.push({ op: 'LABEL', label: lEnFalse })
        ops.push({ op: Opcode.PUSH_FALSE })
        ops.push({ op: 'LABEL', label: lDone })
        return
      }
    }
  }

  for (const net of ob1.networks || []) {
    ops.push({ op: Opcode.PUSH_TRUE })
    for (const node of net.nodes || []) {
      lowerNode(node, net.networkNumber)
    }
    ops.push({ op: Opcode.POP })
  }

  ops.push({ op: Opcode.HALT })

  if (diagnostics.some((d) => d.severity === 'Error')) {
    return { ok: false, ops: [], diagnostics }
  }

  const toRecord = (m: Map<string, number>): Record<string, number> => {
    const rec: Record<string, number> = {}
    for (const [k, v] of m.entries()) rec[k] = v
    return rec
  }

  return {
    ok: true,
    ops,
    meta: {
      timerIds: toRecord(timerIds),
      counterIds: toRecord(counterIds),
      edgeIds: toRecord(edgeIds),
      scanCycleMs,
      watchdogMs
    },
    diagnostics
  }
}
