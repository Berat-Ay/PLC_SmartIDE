// Rungline Bytecode (.rbc) v1 Binary Schema & Opcode Contracts.
// Shared identically between Rungline IDE (TS) and Tinker Board Soft-PLC (Rust).

export const RBC_MAGIC = new Uint8Array([0x52, 0x42, 0x43, 0x31]) // "RBC1"
export const RBC_VERSION = 1
export const RBC_TARGET_ABI_TINKER_V1 = 1
export const RBC_HEADER_SIZE = 96
export const RBC_SHA256_OFFSET = 64
export const RBC_MAX_STACK_DEPTH = 64
export const RBC_MAX_FILE_BYTES = 65536

export const RBC_FLAG_HAS_DEBUG_MAP = 0x0001

export enum MemoryArea {
  I = 0,
  Q = 1,
  M = 2
}

export enum Opcode {
  PUSH_TRUE = 0x01,
  PUSH_FALSE = 0x02,

  LD_BIT = 0x10,
  LD_NOT_BIT = 0x11,
  ST_BIT = 0x12,
  ST_NOT_BIT = 0x13,
  SET_BIT = 0x14,
  RST_BIT = 0x15,
  AND = 0x16,
  OR = 0x17,
  NOT = 0x18,
  DUP = 0x19,
  POP = 0x1a,
  P_TRIG = 0x1b,
  N_TRIG = 0x1c,
  SWAP = 0x1d,

  LD_I16 = 0x20,
  LD_U16 = 0x21,
  LD_I32 = 0x22,
  LD_F32 = 0x23,
  ST_I16 = 0x24,
  ST_U16 = 0x25,
  ST_I32 = 0x26,
  ST_F32 = 0x27,
  PUSH_I32 = 0x28,
  PUSH_F32 = 0x29,
  I32_TO_F32 = 0x2a,
  F32_TO_I32 = 0x2b,

  CMP_EQ_I32 = 0x30,
  CMP_NE_I32 = 0x31,
  CMP_GT_I32 = 0x32,
  CMP_LT_I32 = 0x33,
  CMP_GE_I32 = 0x34,
  CMP_LE_I32 = 0x35,
  CMP_EQ_F32 = 0x36,
  CMP_NE_F32 = 0x37,
  CMP_GT_F32 = 0x38,
  CMP_LT_F32 = 0x39,
  CMP_GE_F32 = 0x3a,
  CMP_LE_F32 = 0x3b,

  ADD_I32 = 0x40,
  SUB_I32 = 0x41,
  MUL_I32 = 0x42,
  DIV_I32 = 0x43,
  ADD_F32 = 0x44,
  SUB_F32 = 0x45,
  MUL_F32 = 0x46,
  DIV_F32 = 0x47,
  NORM_X = 0x48,
  SCALE_X = 0x49,

  TON = 0x50,
  TOF = 0x51,
  TP = 0x52,
  CTU = 0x53,
  CTD = 0x54,
  CTUD = 0x55,
  LD_TMR_Q = 0x56,
  LD_TMR_ET = 0x57,
  LD_CNT_QU = 0x58,
  LD_CNT_QD = 0x59,
  LD_CNT_CV = 0x5a,

  JMP = 0x60,
  JMP_IF_FALSE = 0x61,

  HALT = 0xff
}

export interface Addr4 {
  area: MemoryArea
  byteOffset: number
  bitOffset: number
}

export interface RbcHeader {
  magic: string
  version: number
  targetAbi: number
  flags: number
  scanCycleMs: number
  watchdogMs: number
  piiBytes: number
  piqBytes: number
  merkerBytes: number
  analogBaseOffset: number
  analogWordCount: number
  timerCount: number
  counterCount: number
  edgeCount: number
  maxStackDepth: number
  codeOffset: number
  codeLength: number
  debugOffset: number
  debugLength: number
  sha256Hex: string
}

export interface BytecodeDiagnostic {
  severity: 'Error' | 'Warning'
  code: string
  message: string
  networkNumber?: number
  nodeId?: string
}

export type IrOp =
  | { op: 'LABEL'; label: string }
  | { op: Opcode.PUSH_TRUE | Opcode.PUSH_FALSE }
  | { op: Opcode.LD_BIT | Opcode.LD_NOT_BIT | Opcode.ST_BIT | Opcode.ST_NOT_BIT | Opcode.SET_BIT | Opcode.RST_BIT; addr: Addr4 }
  | { op: Opcode.AND | Opcode.OR | Opcode.NOT | Opcode.DUP | Opcode.POP | Opcode.SWAP }
  | { op: Opcode.P_TRIG | Opcode.N_TRIG; edgeId: number }
  | {
      op:
        | Opcode.LD_I16
        | Opcode.LD_U16
        | Opcode.LD_I32
        | Opcode.LD_F32
        | Opcode.ST_I16
        | Opcode.ST_U16
        | Opcode.ST_I32
        | Opcode.ST_F32
      addr: Addr4
    }
  | { op: Opcode.PUSH_I32; value: number }
  | { op: Opcode.PUSH_F32; value: number }
  | { op: Opcode.I32_TO_F32 | Opcode.F32_TO_I32 }
  | {
      op:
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
    }
  | { op: Opcode.ADD_I32 | Opcode.SUB_I32 | Opcode.MUL_I32 | Opcode.DIV_I32; width: 16 | 32 }
  | { op: Opcode.ADD_F32 | Opcode.SUB_F32 | Opcode.MUL_F32 | Opcode.DIV_F32 | Opcode.NORM_X | Opcode.SCALE_X }
  | { op: Opcode.TON | Opcode.TOF | Opcode.TP; timerId: number }
  | { op: Opcode.CTU | Opcode.CTD | Opcode.CTUD; counterId: number }
  | { op: Opcode.LD_TMR_Q | Opcode.LD_TMR_ET; timerId: number }
  | { op: Opcode.LD_CNT_QU | Opcode.LD_CNT_QD | Opcode.LD_CNT_CV; counterId: number }
  | { op: 'JMP_LABEL'; target: string }
  | { op: 'JMP_IF_FALSE_LABEL'; target: string }
  | { op: Opcode.HALT }

export interface CompiledProgramMeta {
  timerIds: Record<string, number>
  counterIds: Record<string, number>
  edgeIds: Record<string, number>
  scanCycleMs: number
  watchdogMs: number
}
