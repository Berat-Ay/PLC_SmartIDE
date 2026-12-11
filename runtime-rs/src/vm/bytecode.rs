//! Rungline Bytecode (.rbc) v1 binary schema and opcode definitions.
//! Must match `src/shared/bytecode/schema.ts` byte-for-byte.

pub const RBC_MAGIC: [u8; 4] = *b"RBC1";
pub const RBC_VERSION: u16 = 1;
pub const RBC_TARGET_ABI_TINKER_V1: u16 = 1;
pub const RBC_HEADER_SIZE: usize = 96;
pub const RBC_SHA256_OFFSET: usize = 64;
pub const RBC_MAX_STACK_DEPTH: usize = 64;
pub const RBC_MAX_FILE_BYTES: usize = 65_536;

pub const PII_SIZE: usize = 96;
pub const PIQ_SIZE: usize = 96;
pub const MERKER_SIZE: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum MemoryArea {
    I = 0,
    Q = 1,
    M = 2,
}

impl MemoryArea {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::I),
            1 => Some(Self::Q),
            2 => Some(Self::M),
            _ => None,
        }
    }
}

pub mod op {
    pub const PUSH_TRUE: u8 = 0x01;
    pub const PUSH_FALSE: u8 = 0x02;

    pub const LD_BIT: u8 = 0x10;
    pub const LD_NOT_BIT: u8 = 0x11;
    pub const ST_BIT: u8 = 0x12;
    pub const ST_NOT_BIT: u8 = 0x13;
    pub const SET_BIT: u8 = 0x14;
    pub const RST_BIT: u8 = 0x15;
    pub const AND: u8 = 0x16;
    pub const OR: u8 = 0x17;
    pub const NOT: u8 = 0x18;
    pub const DUP: u8 = 0x19;
    pub const POP: u8 = 0x1A;
    pub const P_TRIG: u8 = 0x1B;
    pub const N_TRIG: u8 = 0x1C;
    pub const SWAP: u8 = 0x1D;

    pub const LD_I16: u8 = 0x20;
    pub const LD_U16: u8 = 0x21;
    pub const LD_I32: u8 = 0x22;
    pub const LD_F32: u8 = 0x23;
    pub const ST_I16: u8 = 0x24;
    pub const ST_U16: u8 = 0x25;
    pub const ST_I32: u8 = 0x26;
    pub const ST_F32: u8 = 0x27;
    pub const PUSH_I32: u8 = 0x28;
    pub const PUSH_F32: u8 = 0x29;
    pub const I32_TO_F32: u8 = 0x2A;
    pub const F32_TO_I32: u8 = 0x2B;

    pub const CMP_EQ_I32: u8 = 0x30;
    pub const CMP_NE_I32: u8 = 0x31;
    pub const CMP_GT_I32: u8 = 0x32;
    pub const CMP_LT_I32: u8 = 0x33;
    pub const CMP_GE_I32: u8 = 0x34;
    pub const CMP_LE_I32: u8 = 0x35;
    pub const CMP_EQ_F32: u8 = 0x36;
    pub const CMP_NE_F32: u8 = 0x37;
    pub const CMP_GT_F32: u8 = 0x38;
    pub const CMP_LT_F32: u8 = 0x39;
    pub const CMP_GE_F32: u8 = 0x3A;
    pub const CMP_LE_F32: u8 = 0x3B;

    pub const ADD_I32: u8 = 0x40;
    pub const SUB_I32: u8 = 0x41;
    pub const MUL_I32: u8 = 0x42;
    pub const DIV_I32: u8 = 0x43;
    pub const ADD_F32: u8 = 0x44;
    pub const SUB_F32: u8 = 0x45;
    pub const MUL_F32: u8 = 0x46;
    pub const DIV_F32: u8 = 0x47;
    pub const NORM_X: u8 = 0x48;
    pub const SCALE_X: u8 = 0x49;

    pub const TON: u8 = 0x50;
    pub const TOF: u8 = 0x51;
    pub const TP: u8 = 0x52;
    pub const CTU: u8 = 0x53;
    pub const CTD: u8 = 0x54;
    pub const CTUD: u8 = 0x55;
    pub const LD_TMR_Q: u8 = 0x56;
    pub const LD_TMR_ET: u8 = 0x57;
    pub const LD_CNT_QU: u8 = 0x58;
    pub const LD_CNT_QD: u8 = 0x59;
    pub const LD_CNT_CV: u8 = 0x5A;

    pub const JMP: u8 = 0x60;
    pub const JMP_IF_FALSE: u8 = 0x61;

    pub const HALT: u8 = 0xFF;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RbcHeader {
    pub version: u16,
    pub target_abi: u16,
    pub flags: u16,
    pub scan_cycle_ms: u16,
    pub watchdog_ms: u16,
    pub pii_bytes: u16,
    pub piq_bytes: u16,
    pub merker_bytes: u16,
    pub analog_base_offset: u16,
    pub analog_word_count: u16,
    pub timer_count: u16,
    pub counter_count: u16,
    pub edge_count: u16,
    pub max_stack_depth: u16,
    pub code_offset: u32,
    pub code_length: u32,
    pub debug_offset: u32,
    pub debug_length: u32,
    pub sha256: [u8; 32],
}

#[derive(Debug, Clone)]
pub struct VerifiedProgram {
    pub header: RbcHeader,
    pub code: Vec<u8>,
}
