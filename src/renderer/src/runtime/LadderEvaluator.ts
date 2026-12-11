import {
  LadderNetwork,
  LadderNode,
  LadderContactNode,
  LadderCoilNode,
  LadderTimerNode,
  LadderCounterNode,
  LadderComparatorNode,
  LadderMathNode,
  LadderParallelBranchNode
} from '@shared/types/ladder'
import { SclExecutionContext, SclInterpreter } from './SclInterpreter'
import { S7BinaryMemory, S7TimerState } from './S7BinaryMemory'
import { parseS7Time } from '@shared/s7/time'

/**
 * Reads a timer preset: a number of ms, a TIME literal or a symbol holding a TIME.
 * An empty or unresolvable preset falls back to 10 s; the compiler reports invalid literals.
 */
export function parseTimePresetMs(val: unknown, context?: SclExecutionContext): number {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.round(val)
  }
  if (val === undefined || val === null || val === '') return 10000

  const s = String(val).replace(/^["']|["']$/g, '').trim()
  if (!s) return 10000

  if (/^\d+$/.test(s)) {
    const parsed = parseInt(s, 10)
    return parsed >= 0 ? parsed : 10000
  }

  const literal = parseS7Time(s)
  if (literal !== null && literal >= 0) return literal
  if (/^(LTIME|TIME|LT|T)#/i.test(s)) return 10000

  if (context) {
    try {
      const evalRes = Number(SclInterpreter.evaluateExpression(s, context))
      if (Number.isFinite(evalRes) && evalRes >= 0) return Math.round(evalRes)
    } catch {
      // Falls through to the default preset
    }
  }
  return 10000
}

export function normalizeTimerKey(inst: unknown): string {
  if (!inst) return 'T1'
  return String(inst).replace(/^["']|["']$/g, '').trim().toUpperCase()
}

export interface EdgeInternalState {
  prevVal: boolean
}

export interface LadderEvaluationResult {
  nodePowerStates: Record<
    string,
    {
      powered: boolean
      rloIn?: boolean
      isConducting?: boolean
      bitValue?: boolean
      liveValues?: Record<string, string | number>
    }
  >
}

export class LadderEvaluator {
  private static fallbackMemory = new S7BinaryMemory()
  private static edgeStates = new Map<string, EdgeInternalState>()

  public static resetInternalStates(): void {
    this.fallbackMemory = new S7BinaryMemory()
    this.edgeStates.clear()
  }

  /** Keeps the current state aside and returns how to bring it back, for a second CPU run in between. */
  public static saveInternalStates(): () => void {
    const fallbackMemory = this.fallbackMemory
    const edgeStates = this.edgeStates
    this.fallbackMemory = new S7BinaryMemory()
    this.edgeStates = new Map()
    return () => {
      this.fallbackMemory = fallbackMemory
      this.edgeStates = edgeStates
    }
  }

  /** Reads an operand that may be a literal, a symbol or a small expression. */
  private static readOperand(op: string | undefined, context: SclExecutionContext): unknown {
    const trimmed = (op || '').trim()
    if (!trimmed) return undefined
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
    return SclInterpreter.evaluateExpression(trimmed, context)
  }

  private static writeOperand(op: string, value: unknown, context: SclExecutionContext): void {
    const raw = op.trim()
    const clean = raw.replace(/"/g, '')
    const quoted = raw.startsWith('"')
    // An output pin holding a literal or just its own unconnected pin name is ignored,
    // unless the current block actually declares a local/output symbol with that name.
    if (/^(LTIME|TIME|LT|T)#/i.test(raw)) return
    if (/^(Q|ET|QU|QD|CV)$/i.test(clean) && !context.hasSymbol?.(clean, quoted)) return
    context.setVar(clean, value, quoted)
  }

  private static instanceKey(raw: string, context: SclExecutionContext): string {
    const trimmed = raw.trim()
    const quoted = trimmed.startsWith('"')
    const clean = trimmed.replace(/"/g, '')
    return context.resolveInstanceKey ? context.resolveInstanceKey(clean, quoted) : clean
  }

  /**
   * Evaluates a complete Ladder Network given runtime context, current timestamp, and optional binary memory
   */
  public static evaluateNetwork(
    network: LadderNetwork,
    context: SclExecutionContext,
    currentTimeMs: number,
    memory?: S7BinaryMemory
  ): LadderEvaluationResult {
    const nodePowerStates: Record<
      string,
      {
        powered: boolean
        rloIn?: boolean
        isConducting?: boolean
        bitValue?: boolean
        liveValues?: Record<string, string | number>
      }
    > = {}

    // Handle Hybrid SCL Network
    if (network.isSclNetwork && network.sclCode) {
      const result = SclInterpreter.execute(network.sclCode, context)
      if (!result.success) context.onError?.(`Network ${network.networkNumber}: ${result.error}`)
      return { nodePowerStates }
    }

    // Evaluate series ladder rungs starting with power = true from left rail
    let currentPower = true

    if (network.nodes && Array.isArray(network.nodes)) {
      for (const node of network.nodes) {
        currentPower = this.evaluateNode(node, currentPower, context, currentTimeMs, nodePowerStates, network.networkNumber, memory)
      }
    }

    return { nodePowerStates }
  }

  /**
   * Evaluates a single node and returns the outgoing power state
   */
  private static evaluateNode(
    node: LadderNode,
    incomingPower: boolean,
    context: SclExecutionContext,
    currentTimeMs: number,
    results: Record<
      string,
      {
        powered: boolean
        rloIn?: boolean
        isConducting?: boolean
        bitValue?: boolean
        liveValues?: Record<string, string | number>
      }
    >,
    networkNumber: number,
    memory?: S7BinaryMemory
  ): boolean {
    switch (node.kind) {
      case 'contact': {
        const c = node as LadderContactNode
        const cleanOp = (c.operand || '').replace(/"/g, '').trim()
        const operandQuoted = (c.operand || '').trim().startsWith('"')
        // The tag table decides where a symbol lives. The address stored on the node can be out of date
        const isSymbol = !!context.hasSymbol?.(cleanOp, operandQuoted)
        let rawVal: unknown = c.address && !isSymbol ? context.getVar(c.address) : undefined
        if (rawVal === undefined) rawVal = context.getVar(cleanOp, operandQuoted)
        const isTrue = !!rawVal
        let isConducting = false

        if (c.contactType === 'NO_CONTACT') {
          isConducting = isTrue
        } else if (c.contactType === 'NC_CONTACT') {
          isConducting = !isTrue
        } else if (c.contactType === 'P_TRIG' || c.contactType === 'N_TRIG') {
          // The edge bit lives in its declared operand when there is one, as on a real CPU. Without one, each
          // contact has its own memory: two edge contacts on one signal must both see its edge. The network number
          // is part of the key because node ids repeat when networks are added to a block in separate steps
          const ownEdge = c.id ? `N${networkNumber}:${c.id}` : c.address || cleanOp
          const edgeKey = (context.instancePrefix?.() || '') + (c.edgeTag || ownEdge)
          const usesEdgeBit = !!c.edgeTag && !!context.hasSymbol?.(c.edgeTag)
          if (memory) {
            const memEdgeKey = `__LAD_EDGE__:${edgeKey}`
            const memEdge = memory.edgeStates.get(memEdgeKey)
            const previous = usesEdgeBit ? !!context.getVar(c.edgeTag as string) : memEdge ? memEdge.prevClk : false
            isConducting = c.contactType === 'P_TRIG' ? !previous && isTrue : previous && !isTrue
            memory.edgeStates.set(memEdgeKey, { CLK: isTrue, Q: isConducting, prevClk: isTrue })
          } else {
            const edgeState = this.edgeStates.get(edgeKey) || { prevVal: false }
            const previous = usesEdgeBit ? !!context.getVar(c.edgeTag as string) : edgeState.prevVal
            isConducting = c.contactType === 'P_TRIG' ? !previous && isTrue : previous && !isTrue
            edgeState.prevVal = isTrue
            this.edgeStates.set(edgeKey, edgeState)
          }
          if (usesEdgeBit) context.setVar(c.edgeTag as string, isTrue)
        }

        const passesPower = incomingPower && isConducting

        results[c.id] = {
          powered: passesPower,
          rloIn: incomingPower,
          isConducting,
          bitValue: isTrue,
          liveValues: {
            val: isTrue ? 'TRUE' : 'FALSE',
            conducting: isConducting ? 'TRUE' : 'FALSE',
            bit: isTrue ? '1' : '0'
          }
        }
        return passesPower
      }

      case 'coil': {
        const c = node as LadderCoilNode
        const operandQuoted = (c.operand || '').trim().startsWith('"')
        const cleanOp = (c.operand || '').replace(/"/g, '').trim()
        const isSymbol = !!context.hasSymbol?.(cleanOp, operandQuoted)
        const write = (value: boolean): void => {
          if (isSymbol) {
            context.setVar(cleanOp, value, operandQuoted)
            return
          }
          if (c.address) context.setVar(c.address, value)
          // With real memory the address and the symbol are one location
          if (!c.address || (!memory && cleanOp && c.address !== cleanOp)) context.setVar(cleanOp, value, operandQuoted)
        }

        if (c.coilType === 'OUTPUT_COIL') write(incomingPower)
        else if (c.coilType === 'NEGATED_COIL') write(!incomingPower)
        else if (c.coilType === 'SET_COIL' && incomingPower) write(true)
        else if (c.coilType === 'RESET_COIL' && incomingPower) write(false)

        results[c.id] = {
          powered: incomingPower,
          rloIn: incomingPower,
          isConducting: true,
          bitValue: incomingPower,
          liveValues: {
            state: incomingPower ? 'ON' : 'OFF',
            val: incomingPower ? 'TRUE' : 'FALSE'
          }
        }
        return incomingPower
      }

      case 'parallel': {
        const p = node as LadderParallelBranchNode
        let anyBranchPassed = false

        for (const branch of p.branches) {
          let branchPower = incomingPower
          for (const subNode of branch) {
            branchPower = this.evaluateNode(subNode, branchPower, context, currentTimeMs, results, networkNumber, memory)
          }
          if (branchPower) {
            anyBranchPassed = true
          }
        }

        results[p.id] = {
          powered: anyBranchPassed,
          rloIn: incomingPower
        }
        return anyBranchPassed
      }

      case 'timer': {
        const t = node as LadderTimerNode
        const instName = normalizeTimerKey(
          this.instanceKey(
            t.instanceDb ||
              (t as unknown as { instanceName?: string }).instanceName ||
              (t as unknown as { operand?: string }).operand ||
              (t as unknown as { label?: string }).label ||
              (t as unknown as { id?: string }).id ||
              'T1',
            context
          )
        )

        const ptRaw =
          (t as unknown as { ptMs?: number }).ptMs ??
          t.ptOperand ??
          (t as unknown as { presetTime?: string | number }).presetTime ??
          (t as unknown as { timePreset?: string }).timePreset ??
          'T#10s'
        const ptVal = parseTimePresetMs(ptRaw, context)

        const mem = memory || this.fallbackMemory
        const resetIn = t.rOperand ? !!this.readOperand(t.rOperand, context) : false
        const s7t: S7TimerState =
          t.timerType === 'TON'
            ? mem.updateTonTimer(instName, incomingPower, ptVal, currentTimeMs)
            : t.timerType === 'TOF'
              ? mem.updateTofTimer(instName, incomingPower, ptVal, currentTimeMs)
              : t.timerType === 'TONR'
                ? mem.updateTonrTimer(instName, incomingPower, resetIn, ptVal, currentTimeMs)
                : mem.updateTpTimer(instName, incomingPower, ptVal, currentTimeMs)
        const q = s7t.Q
        const etMs = Math.round(s7t.ET)
        const ptMs = Math.round(ptVal)
        const progress = ptMs > 0 ? Math.min(100, Math.round((etMs / ptMs) * 100)) : 0

        // Without binary memory the caller's context is the only place these can be read back
        if (!memory) {
          context.setVar(`${instName}.IN`, incomingPower)
          context.setVar(`${instName}.Q`, q)
          context.setVar(`${instName}.ET`, etMs)
          context.setVar(`${instName}.PT`, ptMs)
        }
        if (t.qOperand) this.writeOperand(t.qOperand, q, context)
        if (t.etOperand) this.writeOperand(t.etOperand, etMs, context)

        results[t.id] = {
          powered: q,
          rloIn: incomingPower,
          liveValues: {
            ET: `${etMs}ms`,
            PT: `${ptMs}ms`,
            display: `${etMs}ms / ${ptMs}ms`,
            progress,
            Q: q ? 'TRUE' : 'FALSE'
          }
        }
        return q
      }

      case 'counter': {
        const c = node as LadderCounterNode
        const instName = normalizeTimerKey(this.instanceKey(c.instanceDb || 'C1', context))

        const rawPv = this.readOperand(c.pvOperand, context)
        const parsedPv = rawPv === undefined || rawPv === '' ? NaN : Number(rawPv)
        const pv = Number.isFinite(parsedPv) ? parsedPv : 10
        const isReset = !!this.readOperand(c.rLdOperand, context)
        const isLoad = c.ldOperand
          ? !!this.readOperand(c.ldOperand, context)
          : c.counterType === 'CTD'
            ? isReset
            : false
        const cuRlo = c.cuOperand ? incomingPower && !!this.readOperand(c.cuOperand, context) : incomingPower
        const cdRlo =
          c.counterType === 'CTD'
            ? c.cdOperand
              ? incomingPower && !!this.readOperand(c.cdOperand, context)
              : incomingPower
            : c.cdOperand
              ? !!this.readOperand(c.cdOperand, context)
              : false

        const mem = memory || this.fallbackMemory
        const s7c =
          c.counterType === 'CTUD'
            ? mem.updateCtudCounter(instName, cuRlo, cdRlo, isReset, isLoad, pv)
            : c.counterType === 'CTD'
              ? mem.updateCtdCounter(instName, cdRlo, isLoad, pv)
              : mem.updateCtuCounter(instName, cuRlo, isReset, pv)
        const { QU: qu, QD: qd, CV: cv } = s7c
        const q = c.counterType === 'CTD' ? qd : qu

        if (!memory) {
          context.setVar(`${instName}.QU`, qu)
          context.setVar(`${instName}.QD`, qd)
          context.setVar(`${instName}.Q`, q)
          context.setVar(`${instName}.CV`, cv)
          context.setVar(`${instName}.PV`, pv)
        }
        if (c.qOperand) this.writeOperand(c.qOperand, q, context)
        if (c.quOperand) this.writeOperand(c.quOperand, qu, context)
        if (c.qdOperand) this.writeOperand(c.qdOperand, qd, context)
        if (c.cvOperand) this.writeOperand(c.cvOperand, cv, context)

        results[c.id] = {
          powered: q,
          liveValues: { CV: cv, PV: pv, QU: qu ? 'TRUE' : 'FALSE', QD: qd ? 'TRUE' : 'FALSE', Q: q ? 'TRUE' : 'FALSE' }
        }
        return q
      }

      case 'comparator': {
        const cmp = node as LadderComparatorNode
        const evalOperand = (op: string): number => {
          const value = this.readOperand(op, context)
          if (typeof value === 'boolean') return value ? 1 : 0
          const num = Number(value)
          return isNaN(num) ? 0 : num
        }

        const v1 = evalOperand(cmp.op1)
        const v2 = evalOperand(cmp.op2)
        let res = false

        if (cmp.comparatorType === 'CMP_EQ') res = v1 === v2
        else if (cmp.comparatorType === 'CMP_NE') res = v1 !== v2
        else if (cmp.comparatorType === 'CMP_GT') res = v1 > v2
        else if (cmp.comparatorType === 'CMP_LT') res = v1 < v2
        else if (cmp.comparatorType === 'CMP_GE') res = v1 >= v2
        else if (cmp.comparatorType === 'CMP_LE') res = v1 <= v2

        const passesPower = incomingPower && res
        results[cmp.id] = {
          powered: passesPower,
          liveValues: { in1: v1, in2: v2, result: res ? 'TRUE' : 'FALSE' }
        }
        return passesPower
      }

      case 'math': {
        const m = node as LadderMathNode
        if (!incomingPower) {
          results[m.id] = { powered: false }
          return false
        }

        const evalFiniteNumber = (expr: string | undefined, fallback: number): number => {
          if (expr === undefined || expr.trim() === '') return fallback
          const parsed = Number(SclInterpreter.evaluateExpression(expr, context))
          return Number.isFinite(parsed) ? parsed : fallback
        }

        if (m.boxType === 'NORM_X') {
          const min = evalFiniteNumber(m.min, 0)
          const maxExpr = m.max !== undefined && m.max.trim() !== '' ? m.max : m.in2
          const valExpr = m.value !== undefined && m.value.trim() !== '' ? m.value : m.in1
          const max = evalFiniteNumber(maxExpr, 27648)
          const val = evalFiniteNumber(valExpr, 0)
          const norm = max !== min ? (val - min) / (max - min) : NaN
          if (!Number.isFinite(norm)) {
            results[m.id] = {
              powered: false,
              liveValues: { in: val, out: 'ERR' }
            }
            return false
          }
          if (m.out) this.writeOperand(m.out, norm, context)
          results[m.id] = {
            powered: true,
            liveValues: { in: val, out: Math.round(norm * 1000) / 1000 }
          }
          return true
        } else if (m.boxType === 'SCALE_X') {
          const min = evalFiniteNumber(m.min, 0)
          const maxExpr = m.max !== undefined && m.max.trim() !== '' ? m.max : m.in2
          const valExpr = m.value !== undefined && m.value.trim() !== '' ? m.value : m.in1
          const max = evalFiniteNumber(maxExpr, 10)
          const val = evalFiniteNumber(valExpr, 0)
          const scaled = min + val * (max - min)
          if (!Number.isFinite(scaled)) {
            results[m.id] = {
              powered: false,
              liveValues: { in: Math.round(val * 1000) / 1000, out: 'ERR' }
            }
            return false
          }
          if (m.out) this.writeOperand(m.out, scaled, context)
          results[m.id] = {
            powered: true,
            liveValues: { in: Math.round(val * 1000) / 1000, out: Math.round(scaled * 100) / 100 }
          }
          return true
        } else if (m.boxType === 'MOVE') {
          const val = SclInterpreter.evaluateExpression(m.in1 || '0', context)
          if (m.out) this.writeOperand(m.out, val, context)
          results[m.id] = { powered: true, liveValues: { val: String(val) } }
          return true
        } else {
          const in1 = evalFiniteNumber(m.in1, 0)
          const in2 = evalFiniteNumber(m.in2, 0)
          const outType = m.out ? context.typeOf?.(m.out.replace(/"/g, ''), m.out.trim().startsWith('"'))?.toUpperCase() : undefined
          const effType = (m.dataType || outType || '').toUpperCase()
          const isInt16 = ['INT', 'UINT', 'WORD', 'SINT', 'USINT', 'BYTE'].includes(effType)
          const isInt32 = ['DINT', 'UDINT', 'DWORD', 'TIME'].includes(effType)
          const isInt = isInt16 || isInt32

          let raw = 0
          let outVal = 0
          let eno = true

          if (m.boxType === 'DIV') {
            if (isInt) {
              const a = Math.trunc(in1)
              const b = Math.trunc(in2)
              if (b === 0 || (a === -2147483648 && b === -1)) {
                results[m.id] = { powered: false, liveValues: { in1, in2, out: 'ERR' } }
                return false
              }
              raw = Math.trunc(a / b)
            } else {
              raw = in2 !== 0 ? in1 / in2 : NaN
              if (!Number.isFinite(raw)) {
                results[m.id] = { powered: false, liveValues: { in1, in2, out: 'ERR' } }
                return false
              }
            }
          } else {
            const a = isInt ? Math.trunc(in1) : in1
            const b = isInt ? Math.trunc(in2) : in2
            if (m.boxType === 'ADD') raw = a + b
            else if (m.boxType === 'SUB') raw = a - b
            else if (m.boxType === 'MUL') raw = a * b
          }

          if (isInt16) {
            eno = raw >= -32768 && raw <= 32767
            outVal = (Math.trunc(raw) << 16) >> 16
          } else if (isInt32) {
            eno = raw >= -2147483648 && raw <= 2147483647
            outVal = Math.trunc(raw) | 0
          } else {
            if (!Number.isFinite(raw)) {
              results[m.id] = { powered: false, liveValues: { in1, in2, out: 'ERR' } }
              return false
            }
            outVal = raw
          }

          if (m.out) this.writeOperand(m.out, outVal, context)
          results[m.id] = {
            powered: eno,
            liveValues: { in1, in2, out: Math.round(outVal * 100) / 100 }
          }
          return eno
        }
      }
    }

    return incomingPower
  }
}
