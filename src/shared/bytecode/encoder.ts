import {
  Addr4,
  CompiledProgramMeta,
  IrOp,
  Opcode,
  RBC_HEADER_SIZE,
  RBC_MAGIC,
  RBC_MAX_STACK_DEPTH,
  RBC_SHA256_OFFSET,
  RBC_TARGET_ABI_TINKER_V1,
  RBC_VERSION
} from './schema'
import { sha256 } from './sha256'

function encodedOpSize(op: IrOp): number {
  if (op.op === 'LABEL') return 0
  if (op.op === 'JMP_LABEL' || op.op === 'JMP_IF_FALSE_LABEL') return 3
  switch (op.op) {
    case Opcode.LD_BIT:
    case Opcode.LD_NOT_BIT:
    case Opcode.ST_BIT:
    case Opcode.ST_NOT_BIT:
    case Opcode.SET_BIT:
    case Opcode.RST_BIT:
    case Opcode.LD_I16:
    case Opcode.LD_U16:
    case Opcode.LD_I32:
    case Opcode.LD_F32:
    case Opcode.ST_I16:
    case Opcode.ST_U16:
    case Opcode.ST_I32:
    case Opcode.ST_F32:
    case Opcode.PUSH_I32:
    case Opcode.PUSH_F32:
      return 5
    case Opcode.P_TRIG:
    case Opcode.N_TRIG:
    case Opcode.TON:
    case Opcode.TOF:
    case Opcode.TP:
    case Opcode.CTU:
    case Opcode.CTD:
    case Opcode.CTUD:
    case Opcode.LD_TMR_Q:
    case Opcode.LD_TMR_ET:
    case Opcode.LD_CNT_QU:
    case Opcode.LD_CNT_QD:
    case Opcode.LD_CNT_CV:
      return 3
    case Opcode.ADD_I32:
    case Opcode.SUB_I32:
    case Opcode.MUL_I32:
    case Opcode.DIV_I32:
      return 2
    default:
      return 1
  }
}

function writeAddr4(buf: Uint8Array, view: DataView, pos: number, addr: Addr4): void {
  buf[pos] = addr.area & 0xff
  view.setUint16(pos + 1, addr.byteOffset & 0xffff, true)
  buf[pos + 3] = addr.bitOffset & 0x07
}

export function encodeRbc(ops: IrOp[], meta: CompiledProgramMeta): Uint8Array {
  // Pass 1: Resolve label PCs.
  const labels = new Map<string, number>()
  let pc = 0
  for (const op of ops) {
    if (op.op === 'LABEL') {
      if (labels.has(op.label)) {
        throw new Error(`Duplicate label '${op.label}'`)
      }
      labels.set(op.label, pc)
    } else {
      pc += encodedOpSize(op)
    }
  }

  const codeLength = pc
  const totalSize = RBC_HEADER_SIZE + codeLength
  const out = new Uint8Array(totalSize)
  const view = new DataView(out.buffer)

  // Pass 2: Emit bytecode payload at offset RBC_HEADER_SIZE.
  let cur = RBC_HEADER_SIZE
  let curPc = 0
  for (const op of ops) {
    if (op.op === 'LABEL') continue

    if (op.op === 'JMP_LABEL' || op.op === 'JMP_IF_FALSE_LABEL') {
      const targetPc = labels.get(op.target)
      if (targetPc === undefined) {
        throw new Error(`Undefined jump label '${op.target}'`)
      }
      const nextPc = curPc + 3
      const rel = targetPc - nextPc
      if (rel < -32768 || rel > 32767) {
        throw new Error(`Jump offset out of i16 range: ${rel}`)
      }
      out[cur] = op.op === 'JMP_LABEL' ? Opcode.JMP : Opcode.JMP_IF_FALSE
      view.setInt16(cur + 1, rel, true)
      cur += 3
      curPc = nextPc
      continue
    }

    out[cur] = op.op
    switch (op.op) {
      case Opcode.LD_BIT:
      case Opcode.LD_NOT_BIT:
      case Opcode.ST_BIT:
      case Opcode.ST_NOT_BIT:
      case Opcode.SET_BIT:
      case Opcode.RST_BIT:
      case Opcode.LD_I16:
      case Opcode.LD_U16:
      case Opcode.LD_I32:
      case Opcode.LD_F32:
      case Opcode.ST_I16:
      case Opcode.ST_U16:
      case Opcode.ST_I32:
      case Opcode.ST_F32:
        writeAddr4(out, view, cur + 1, op.addr)
        break
      case Opcode.PUSH_I32:
        view.setInt32(cur + 1, op.value | 0, true)
        break
      case Opcode.PUSH_F32:
        view.setFloat32(cur + 1, op.value, true)
        break
      case Opcode.P_TRIG:
      case Opcode.N_TRIG:
        view.setUint16(cur + 1, op.edgeId, true)
        break
      case Opcode.TON:
      case Opcode.TOF:
      case Opcode.TP:
      case Opcode.LD_TMR_Q:
      case Opcode.LD_TMR_ET:
        view.setUint16(cur + 1, op.timerId, true)
        break
      case Opcode.CTU:
      case Opcode.CTD:
      case Opcode.CTUD:
      case Opcode.LD_CNT_QU:
      case Opcode.LD_CNT_QD:
      case Opcode.LD_CNT_CV:
        view.setUint16(cur + 1, op.counterId, true)
        break
      case Opcode.ADD_I32:
      case Opcode.SUB_I32:
      case Opcode.MUL_I32:
      case Opcode.DIV_I32:
        out[cur + 1] = op.width
        break
      default:
        break
    }

    const sz = encodedOpSize(op)
    cur += sz
    curPc += sz
  }

  // Write 96-byte header (Little-Endian), leaving bytes 64..96 zeroed during SHA calculation.
  out.set(RBC_MAGIC, 0)
  view.setUint16(4, RBC_VERSION, true)
  view.setUint16(6, RBC_TARGET_ABI_TINKER_V1, true)
  view.setUint16(8, 0, true) // flags
  view.setUint16(10, meta.scanCycleMs, true)
  view.setUint16(12, meta.watchdogMs, true)
  view.setUint16(14, 96, true) // pii_bytes
  view.setUint16(16, 96, true) // piq_bytes
  view.setUint16(18, 256, true) // merker_bytes
  view.setUint16(20, 64, true) // analog_base_offset
  view.setUint16(22, 16, true) // analog_word_count
  view.setUint16(24, Object.keys(meta.timerIds).length, true)
  view.setUint16(26, Object.keys(meta.counterIds).length, true)
  view.setUint16(28, Object.keys(meta.edgeIds).length, true)
  view.setUint16(30, RBC_MAX_STACK_DEPTH, true)
  view.setUint32(32, RBC_HEADER_SIZE, true) // code_offset
  view.setUint32(36, codeLength, true) // code_length
  view.setUint32(40, 0, true) // debug_offset
  view.setUint32(44, 0, true) // debug_length
  // bytes 48..64 reserved = 0, bytes 64..96 sha256 = 0 before hashing

  const digest = sha256(out)
  out.set(digest, RBC_SHA256_OFFSET)
  return out
}
