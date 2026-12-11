import {
  MemoryArea,
  Opcode,
  RBC_HEADER_SIZE,
  RBC_MAGIC,
  RBC_MAX_FILE_BYTES,
  RBC_MAX_STACK_DEPTH,
  RBC_SHA256_OFFSET,
  RBC_TARGET_ABI_TINKER_V1,
  RBC_VERSION,
  RbcHeader
} from './schema'
import { bytesToHex, sha256 } from './sha256'

export interface VerifyResult {
  valid: boolean
  header?: RbcHeader
  observedMaxStack?: number
  errors: string[]
}

interface DecodedInsn {
  pc: number
  len: number
  opcode: number
  stackPop: number
  stackPush: number
  jumpTargetPc?: number
  isUnconditionalJump?: boolean
  isHalt?: boolean
}

function validateMemoryOperand(
  area: number,
  byteOffset: number,
  bitOffset: number,
  widthBytes: number,
  isBit: boolean,
  isWrite: boolean,
  header: RbcHeader
): string | null {
  if (area !== MemoryArea.I && area !== MemoryArea.Q && area !== MemoryArea.M) {
    return `Invalid memory area ${area}`
  }
  if (isWrite && area === MemoryArea.I) {
    return `Illegal write to read-only input area I (byte ${byteOffset})`
  }
  if (isBit && bitOffset > 7) {
    return `Bit offset ${bitOffset} out of range 0..7`
  }
  if (!isBit && bitOffset !== 0) {
    return `Non-bit instruction has non-zero bit offset ${bitOffset}`
  }

  if (area === MemoryArea.I || area === MemoryArea.Q) {
    const areaLen = area === MemoryArea.I ? header.piiBytes : header.piqBytes
    if (isBit) {
      if (byteOffset >= 8 && byteOffset < header.analogBaseOffset) {
        return `Unmapped I/O gap access at area ${area} byte ${byteOffset}`
      }
      if (byteOffset > 7 || byteOffset >= areaLen) {
        return `Bit I/O access out of range at area ${area} byte ${byteOffset}`
      }
    } else {
      const analogEnd = header.analogBaseOffset + header.analogWordCount * 2
      if (widthBytes !== 2 || byteOffset < header.analogBaseOffset || byteOffset + 2 > analogEnd || byteOffset % 2 !== 0) {
        return `Invalid I/Q word access at area ${area} byte ${byteOffset} width ${widthBytes}`
      }
    }
  } else {
    if (byteOffset + widthBytes > header.merkerBytes) {
      return `Merker access out of range: offset ${byteOffset} + ${widthBytes} > ${header.merkerBytes}`
    }
  }
  return null
}

export function verifyRbc(bytes: Uint8Array): VerifyResult {
  const errors: string[] = []
  if (bytes.length < RBC_HEADER_SIZE || bytes.length > RBC_MAX_FILE_BYTES) {
    return { valid: false, errors: [`Invalid .rbc size ${bytes.length} (expected ${RBC_HEADER_SIZE}..${RBC_MAX_FILE_BYTES})`] }
  }

  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== RBC_MAGIC[i]) {
      return { valid: false, errors: ['Invalid RBC magic header'] }
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint16(4, true)
  const targetAbi = view.getUint16(6, true)
  const flags = view.getUint16(8, true)
  const scanCycleMs = view.getUint16(10, true)
  const watchdogMs = view.getUint16(12, true)
  const piiBytes = view.getUint16(14, true)
  const piqBytes = view.getUint16(16, true)
  const merkerBytes = view.getUint16(18, true)
  const analogBaseOffset = view.getUint16(20, true)
  const analogWordCount = view.getUint16(22, true)
  const timerCount = view.getUint16(24, true)
  const counterCount = view.getUint16(26, true)
  const edgeCount = view.getUint16(28, true)
  const maxStackDepth = view.getUint16(30, true)
  const codeOffset = view.getUint32(32, true)
  const codeLength = view.getUint32(36, true)
  const debugOffset = view.getUint32(40, true)
  const debugLength = view.getUint32(44, true)

  for (let i = 48; i < 64; i++) {
    if (bytes[i] !== 0) {
      errors.push(`Reserved header byte ${i} must be 0`)
      break
    }
  }

  const storedSha = bytes.subarray(RBC_SHA256_OFFSET, RBC_SHA256_OFFSET + 32)
  const header: RbcHeader = {
    magic: 'RBC1',
    version,
    targetAbi,
    flags,
    scanCycleMs,
    watchdogMs,
    piiBytes,
    piqBytes,
    merkerBytes,
    analogBaseOffset,
    analogWordCount,
    timerCount,
    counterCount,
    edgeCount,
    maxStackDepth,
    codeOffset,
    codeLength,
    debugOffset,
    debugLength,
    sha256Hex: bytesToHex(storedSha)
  }

  if (version !== RBC_VERSION) errors.push(`Unsupported version ${version}`)
  if (targetAbi !== RBC_TARGET_ABI_TINKER_V1) errors.push(`Unsupported target_abi ${targetAbi}`)
  if (scanCycleMs < 5 || scanCycleMs > 100) errors.push(`scan_cycle_ms ${scanCycleMs} outside 5..100`)
  if (watchdogMs < scanCycleMs * 3) errors.push(`watchdog_ms ${watchdogMs} < scan_cycle_ms * 3`)
  if (piiBytes !== 96 || piqBytes !== 96 || merkerBytes < 1 || merkerBytes > 256) {
    errors.push(`Invalid memory layout ${piiBytes}/${piqBytes}/${merkerBytes}`)
  }
  if (analogBaseOffset + analogWordCount * 2 > piiBytes || analogBaseOffset + analogWordCount * 2 > piqBytes) {
    errors.push('Analog window exceeds PII/PIQ bounds')
  }
  if (maxStackDepth === 0 || maxStackDepth > RBC_MAX_STACK_DEPTH) {
    errors.push(`Invalid max_stack_depth ${maxStackDepth}`)
  }
  if (codeOffset < RBC_HEADER_SIZE || codeLength === 0 || codeOffset + codeLength > bytes.length) {
    errors.push(`Invalid code slice offset=${codeOffset} length=${codeLength}`)
  }
  if (debugLength > 0 && (debugOffset < codeOffset + codeLength || debugOffset + debugLength > bytes.length)) {
    errors.push(`Invalid debug slice offset=${debugOffset} length=${debugLength}`)
  }

  // Verify full-file SHA-256 with bytes 64..96 zeroed.
  const copy = new Uint8Array(bytes)
  copy.fill(0, RBC_SHA256_OFFSET, RBC_SHA256_OFFSET + 32)
  const computed = sha256(copy)
  for (let i = 0; i < 32; i++) {
    if (computed[i] !== storedSha[i]) {
      errors.push('SHA-256 integrity mismatch')
      break
    }
  }

  if (errors.length > 0) {
    return { valid: false, header, errors }
  }

  // Pass 1: Linear decode & operand validation.
  const code = bytes.subarray(codeOffset, codeOffset + codeLength)
  const insns: DecodedInsn[] = []
  const pcToInsnIdx = new Map<number, number>()
  let pc = 0

  while (pc < code.length) {
    const opcode = code[pc]
    let len = 1
    let stackPop = 0
    let stackPush = 0
    let jumpTargetPc: number | undefined
    let isUnconditionalJump = false
    let isHalt = false

    const need = (n: number): boolean => {
      if (pc + n > code.length) {
        errors.push(`Truncated instruction 0x${opcode.toString(16)} at pc=${pc}`)
        return false
      }
      len = n
      return true
    }

    const readU16 = (off: number): number => code[pc + off] | (code[pc + off + 1] << 8)
    const readI16 = (off: number): number => {
      const u = readU16(off)
      return u >= 0x8000 ? u - 0x10000 : u
    }

    switch (opcode) {
      case Opcode.PUSH_TRUE:
      case Opcode.PUSH_FALSE:
        stackPush = 1
        break

      case Opcode.LD_BIT:
      case Opcode.LD_NOT_BIT:
      case Opcode.ST_BIT:
      case Opcode.ST_NOT_BIT:
      case Opcode.SET_BIT:
      case Opcode.RST_BIT: {
        if (!need(5)) break
        const isWrite = opcode !== Opcode.LD_BIT && opcode !== Opcode.LD_NOT_BIT
        const err = validateMemoryOperand(code[pc + 1], readU16(2), code[pc + 4], 1, true, isWrite, header)
        if (err) errors.push(`pc=${pc}: ${err}`)
        stackPop = isWrite ? 1 : 0
        stackPush = isWrite ? 0 : 1
        break
      }

      case Opcode.AND:
      case Opcode.OR:
        stackPop = 2
        stackPush = 1
        break
      case Opcode.NOT:
        stackPop = 1
        stackPush = 1
        break
      case Opcode.DUP:
        stackPop = 1
        stackPush = 2
        break
      case Opcode.POP:
        stackPop = 1
        stackPush = 0
        break
      case Opcode.SWAP:
        stackPop = 2
        stackPush = 2
        break

      case Opcode.P_TRIG:
      case Opcode.N_TRIG: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= edgeCount) errors.push(`pc=${pc}: edge_id ${id} >= edge_count ${edgeCount}`)
        stackPop = 1
        stackPush = 1
        break
      }

      case Opcode.LD_I16:
      case Opcode.LD_U16:
      case Opcode.LD_I32:
      case Opcode.LD_F32:
      case Opcode.ST_I16:
      case Opcode.ST_U16:
      case Opcode.ST_I32:
      case Opcode.ST_F32: {
        if (!need(5)) break
        const isWrite = opcode >= Opcode.ST_I16
        const width =
          opcode === Opcode.LD_I16 || opcode === Opcode.LD_U16 || opcode === Opcode.ST_I16 || opcode === Opcode.ST_U16
            ? 2
            : 4
        const err = validateMemoryOperand(code[pc + 1], readU16(2), code[pc + 4], width, false, isWrite, header)
        if (err) errors.push(`pc=${pc}: ${err}`)
        stackPop = isWrite ? 1 : 0
        stackPush = isWrite ? 0 : 1
        break
      }

      case Opcode.PUSH_I32:
      case Opcode.PUSH_F32:
        if (!need(5)) break
        stackPush = 1
        break

      case Opcode.I32_TO_F32:
      case Opcode.F32_TO_I32:
        stackPop = 1
        stackPush = 1
        break

      case Opcode.CMP_EQ_I32:
      case Opcode.CMP_NE_I32:
      case Opcode.CMP_GT_I32:
      case Opcode.CMP_LT_I32:
      case Opcode.CMP_GE_I32:
      case Opcode.CMP_LE_I32:
      case Opcode.CMP_EQ_F32:
      case Opcode.CMP_NE_F32:
      case Opcode.CMP_GT_F32:
      case Opcode.CMP_LT_F32:
      case Opcode.CMP_GE_F32:
      case Opcode.CMP_LE_F32:
        stackPop = 2
        stackPush = 1
        break

      case Opcode.ADD_I32:
      case Opcode.SUB_I32:
      case Opcode.MUL_I32:
      case Opcode.DIV_I32: {
        if (!need(2)) break
        const w = code[pc + 1]
        if (w !== 16 && w !== 32) errors.push(`pc=${pc}: invalid integer width ${w}`)
        stackPop = 2
        stackPush = 2 // [res, eno]
        break
      }

      case Opcode.ADD_F32:
      case Opcode.SUB_F32:
      case Opcode.MUL_F32:
      case Opcode.DIV_F32:
        stackPop = 2
        stackPush = 2 // [res, eno]
        break

      case Opcode.NORM_X:
      case Opcode.SCALE_X:
        stackPop = 3
        stackPush = 2 // [out_f, eno]
        break

      case Opcode.TON:
      case Opcode.TOF:
      case Opcode.TP: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= timerCount) errors.push(`pc=${pc}: timer_id ${id} >= timer_count ${timerCount}`)
        stackPop = 2
        stackPush = 1
        break
      }

      case Opcode.CTU:
      case Opcode.CTD: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= counterCount) errors.push(`pc=${pc}: counter_id ${id} >= counter_count ${counterCount}`)
        stackPop = 3
        stackPush = 1
        break
      }

      case Opcode.CTUD: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= counterCount) errors.push(`pc=${pc}: counter_id ${id} >= counter_count ${counterCount}`)
        stackPop = 5
        stackPush = 1
        break
      }

      case Opcode.LD_TMR_Q:
      case Opcode.LD_TMR_ET: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= timerCount) errors.push(`pc=${pc}: timer_id ${id} >= timer_count ${timerCount}`)
        stackPush = 1
        break
      }

      case Opcode.LD_CNT_QU:
      case Opcode.LD_CNT_QD:
      case Opcode.LD_CNT_CV: {
        if (!need(3)) break
        const id = readU16(1)
        if (id >= counterCount) errors.push(`pc=${pc}: counter_id ${id} >= counter_count ${counterCount}`)
        stackPush = 1
        break
      }

      case Opcode.JMP:
      case Opcode.JMP_IF_FALSE: {
        if (!need(3)) break
        const rel = readI16(1)
        if (rel <= 0) {
          errors.push(`pc=${pc}: backward/self jump rel=${rel} is forbidden in v1 LAD`)
        }
        jumpTargetPc = pc + 3 + rel
        isUnconditionalJump = opcode === Opcode.JMP
        stackPop = opcode === Opcode.JMP_IF_FALSE ? 1 : 0
        break
      }

      case Opcode.HALT:
        isHalt = true
        break

      default:
        errors.push(`pc=${pc}: unknown opcode 0x${opcode.toString(16)}`)
        break
    }

    if (errors.length > 0) break
    pcToInsnIdx.set(pc, insns.length)
    insns.push({ pc, len, opcode, stackPop, stackPush, jumpTargetPc, isUnconditionalJump, isHalt })
    pc += len
  }

  if (errors.length === 0 && (insns.length === 0 || !insns[insns.length - 1].isHalt)) {
    errors.push('Program must terminate with HALT (0xFF)')
  }

  if (errors.length > 0) {
    return { valid: false, header, errors }
  }

  // Pass 2: Forward-only control-flow & static stack-height consistency at all join points.
  const stackHeight: Array<number | undefined> = new Array(insns.length).fill(undefined)
  stackHeight[0] = 0
  let observedMax = 0
  const stackLimit = Math.min(header.maxStackDepth, RBC_MAX_STACK_DEPTH)

  const recordTargetHeight = (targetIdx: number, h: number, fromPc: number): void => {
    if (stackHeight[targetIdx] === undefined) {
      stackHeight[targetIdx] = h
    } else if (stackHeight[targetIdx] !== h) {
      errors.push(
        `Stack height mismatch at pc=${insns[targetIdx].pc}: expected ${stackHeight[targetIdx]}, got ${h} from pc=${fromPc}`
      )
    }
  }

  for (let i = 0; i < insns.length; i++) {
    const insn = insns[i]
    const entryH = stackHeight[i]
    if (entryH === undefined) {
      // Unreachable code; ignore or flag
      continue
    }
    if (entryH < insn.stackPop) {
      errors.push(`Stack underflow at pc=${insn.pc}: height=${entryH}, pops=${insn.stackPop}`)
      break
    }
    const postH = entryH - insn.stackPop + insn.stackPush
    if (postH > stackLimit) {
      errors.push(`Stack overflow at pc=${insn.pc}: height=${postH} > limit=${stackLimit}`)
      break
    }
    if (postH > observedMax) observedMax = postH

    if (insn.isHalt) {
      if (postH !== 0) {
        errors.push(`Non-empty stack (${postH}) at HALT pc=${insn.pc}`)
      }
      continue
    }

    if (insn.jumpTargetPc !== undefined) {
      const targetIdx = pcToInsnIdx.get(insn.jumpTargetPc)
      if (targetIdx === undefined) {
        errors.push(`Unaligned or out-of-bounds jump target pc=${insn.jumpTargetPc} from pc=${insn.pc}`)
        break
      }
      recordTargetHeight(targetIdx, postH, insn.pc)
      if (errors.length > 0) break
    }

    if (!insn.isUnconditionalJump && i + 1 < insns.length) {
      recordTargetHeight(i + 1, postH, insn.pc)
      if (errors.length > 0) break
    }
  }

  return {
    valid: errors.length === 0,
    header,
    observedMaxStack: observedMax,
    errors
  }
}
