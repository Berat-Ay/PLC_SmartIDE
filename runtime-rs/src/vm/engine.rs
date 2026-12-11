//! Zero-allocation stack-based Soft-PLC virtual machine executing verified `.rbc` v1 bytecode.

use crate::vm::bytecode::{
    op, MemoryArea, VerifiedProgram, MERKER_SIZE, PII_SIZE, PIQ_SIZE, RBC_MAX_STACK_DEPTH,
};
use crate::vm::timers::{CounterState, EdgeState, TimerState};

/// Pre-allocated VM program state built on the non-RT Tokio thread so swapping
/// programs in the RT scan thread performs zero heap allocations or drops.
#[derive(Debug)]
pub struct PreparedProgram {
    pub program: VerifiedProgram,
    pub timers: Vec<TimerState>,
    pub counters: Vec<CounterState>,
    pub edges: Vec<EdgeState>,
}

impl PreparedProgram {
    pub fn from_verified(program: VerifiedProgram) -> Self {
        let timers = vec![TimerState::default(); program.header.timer_count as usize];
        let counters = vec![CounterState::default(); program.header.counter_count as usize];
        let edges = vec![EdgeState::default(); program.header.edge_count as usize];
        Self {
            program,
            timers,
            counters,
            edges,
        }
    }
}

pub struct PlcVm {
    pub pii: [u8; PII_SIZE],
    pub piq: [u8; PIQ_SIZE],
    pub merker: [u8; MERKER_SIZE],
    stack: [u32; RBC_MAX_STACK_DEPTH],
    sp: usize,
    loaded: Option<PreparedProgram>,
}

impl Default for PlcVm {
    fn default() -> Self {
        Self::new()
    }
}

impl PlcVm {
    pub fn new() -> Self {
        Self {
            pii: [0u8; PII_SIZE],
            piq: [0u8; PIQ_SIZE],
            merker: [0u8; MERKER_SIZE],
            stack: [0u32; RBC_MAX_STACK_DEPTH],
            sp: 0,
            loaded: None,
        }
    }

    /// Swaps in a pre-allocated `PreparedProgram` with zero heap allocations/drops on the RT thread.
    pub fn swap_prepared(&mut self, prepared: PreparedProgram) -> Option<PreparedProgram> {
        self.pii.fill(0);
        self.piq.fill(0);
        self.merker.fill(0);
        self.sp = 0;
        self.loaded.replace(prepared)
    }

    pub fn load_program(&mut self, program: VerifiedProgram) {
        let _ = self.swap_prepared(PreparedProgram::from_verified(program));
    }

    pub fn has_program(&self) -> bool {
        self.loaded.is_some()
    }

    pub fn timers(&self) -> &[TimerState] {
        self.loaded
            .as_ref()
            .map(|p| p.timers.as_slice())
            .unwrap_or(&[])
    }

    pub fn counters(&self) -> &[CounterState] {
        self.loaded
            .as_ref()
            .map(|p| p.counters.as_slice())
            .unwrap_or(&[])
    }

    pub fn zero_outputs(&mut self) {
        self.piq.fill(0);
    }

    pub fn reset_memory(&mut self) {
        self.piq.fill(0);
        self.merker.fill(0);
        if let Some(loaded) = &mut self.loaded {
            for t in &mut loaded.timers {
                *t = TimerState::default();
            }
            for c in &mut loaded.counters {
                *c = CounterState::default();
            }
            for e in &mut loaded.edges {
                *e = EdgeState::default();
            }
        }
        self.sp = 0;
    }

    fn area_slice(&self, area: MemoryArea) -> &[u8] {
        match area {
            MemoryArea::I => &self.pii,
            MemoryArea::Q => &self.piq,
            MemoryArea::M => &self.merker,
        }
    }

    fn area_slice_mut(&mut self, area: MemoryArea) -> &mut [u8] {
        match area {
            MemoryArea::I => &mut self.pii,
            MemoryArea::Q => &mut self.piq,
            MemoryArea::M => &mut self.merker,
        }
    }

    pub fn read_bit(&self, area: MemoryArea, byte_offset: usize, bit_offset: u8) -> bool {
        let buf = self.area_slice(area);
        (buf[byte_offset] & (1u8 << bit_offset)) != 0
    }

    pub fn write_bit(&mut self, area: MemoryArea, byte_offset: usize, bit_offset: u8, val: bool) {
        let buf = self.area_slice_mut(area);
        let mask = 1u8 << bit_offset;
        if val {
            buf[byte_offset] |= mask;
        } else {
            buf[byte_offset] &= !mask;
        }
    }

    pub fn read_i16(&self, area: MemoryArea, byte_offset: usize) -> i16 {
        let buf = self.area_slice(area);
        i16::from_be_bytes([buf[byte_offset], buf[byte_offset + 1]])
    }

    pub fn read_u16(&self, area: MemoryArea, byte_offset: usize) -> u16 {
        let buf = self.area_slice(area);
        u16::from_be_bytes([buf[byte_offset], buf[byte_offset + 1]])
    }

    pub fn write_u16(&mut self, area: MemoryArea, byte_offset: usize, val: u16) {
        let buf = self.area_slice_mut(area);
        let be = val.to_be_bytes();
        buf[byte_offset] = be[0];
        buf[byte_offset + 1] = be[1];
    }

    pub fn read_i32(&self, area: MemoryArea, byte_offset: usize) -> i32 {
        let buf = self.area_slice(area);
        i32::from_be_bytes([
            buf[byte_offset],
            buf[byte_offset + 1],
            buf[byte_offset + 2],
            buf[byte_offset + 3],
        ])
    }

    pub fn write_i32(&mut self, area: MemoryArea, byte_offset: usize, val: i32) {
        let buf = self.area_slice_mut(area);
        let be = val.to_be_bytes();
        buf[byte_offset..byte_offset + 4].copy_from_slice(&be);
    }

    pub fn read_f32(&self, area: MemoryArea, byte_offset: usize) -> f32 {
        f32::from_bits(self.read_i32(area, byte_offset) as u32)
    }

    pub fn write_f32(&mut self, area: MemoryArea, byte_offset: usize, val: f32) {
        self.write_i32(area, byte_offset, val.to_bits() as i32);
    }

    #[inline(always)]
    fn push_u32(&mut self, v: u32) -> Result<(), String> {
        if self.sp >= RBC_MAX_STACK_DEPTH {
            return Err("VM stack overflow".to_string());
        }
        self.stack[self.sp] = v;
        self.sp += 1;
        Ok(())
    }

    #[inline(always)]
    fn pop_u32(&mut self) -> Result<u32, String> {
        if self.sp == 0 {
            return Err("VM stack underflow".to_string());
        }
        self.sp -= 1;
        Ok(self.stack[self.sp])
    }

    #[inline(always)]
    fn push_bool(&mut self, v: bool) -> Result<(), String> {
        self.push_u32(u32::from(v))
    }

    #[inline(always)]
    fn pop_bool(&mut self) -> Result<bool, String> {
        Ok(self.pop_u32()? != 0)
    }

    #[inline(always)]
    fn push_i32(&mut self, v: i32) -> Result<(), String> {
        self.push_u32(v as u32)
    }

    #[inline(always)]
    fn pop_i32(&mut self) -> Result<i32, String> {
        Ok(self.pop_u32()? as i32)
    }

    #[inline(always)]
    fn push_f32(&mut self, v: f32) -> Result<(), String> {
        self.push_u32(v.to_bits())
    }

    #[inline(always)]
    fn pop_f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.pop_u32()?))
    }

    #[inline(always)]
    fn read_addr4(code: &[u8], pc: usize) -> Result<(MemoryArea, usize, u8), String> {
        let area = MemoryArea::from_u8(code[pc + 1]).ok_or_else(|| "Bad area".to_string())?;
        let byte_off = u16::from_le_bytes([code[pc + 2], code[pc + 3]]) as usize;
        let bit_off = code[pc + 4];
        Ok((area, byte_off, bit_off))
    }

    /// Executes one full OB1 scan cycle. Performs zero heap allocations.
    pub fn execute_cycle(&mut self, dt_ms: u64) -> Result<(), String> {
        let Some(mut loaded) = self.loaded.take() else {
            return Ok(());
        };
        let res = self.execute_code(
            &loaded.program.code,
            &mut loaded.timers,
            &mut loaded.counters,
            &mut loaded.edges,
            dt_ms,
        );
        self.loaded = Some(loaded);
        res
    }

    fn execute_code(
        &mut self,
        code: &[u8],
        timers: &mut [TimerState],
        counters: &mut [CounterState],
        edges: &mut [EdgeState],
        dt_ms: u64,
    ) -> Result<(), String> {
        self.sp = 0;
        let mut pc: usize = 0;

        loop {
            if pc >= code.len() {
                return Err("PC out of bounds without HALT".to_string());
            }
            let opcode = code[pc];
            match opcode {
                op::PUSH_TRUE => {
                    self.push_bool(true)?;
                    pc += 1;
                }
                op::PUSH_FALSE => {
                    self.push_bool(false)?;
                    pc += 1;
                }
                op::LD_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    self.push_bool(self.read_bit(area, byte_off, bit_off))?;
                    pc += 5;
                }
                op::LD_NOT_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    self.push_bool(!self.read_bit(area, byte_off, bit_off))?;
                    pc += 5;
                }
                op::ST_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    let rlo = self.pop_bool()?;
                    self.write_bit(area, byte_off, bit_off, rlo);
                    pc += 5;
                }
                op::ST_NOT_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    let rlo = self.pop_bool()?;
                    self.write_bit(area, byte_off, bit_off, !rlo);
                    pc += 5;
                }
                op::SET_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    let rlo = self.pop_bool()?;
                    if rlo {
                        self.write_bit(area, byte_off, bit_off, true);
                    }
                    pc += 5;
                }
                op::RST_BIT => {
                    let (area, byte_off, bit_off) = Self::read_addr4(code, pc)?;
                    let rlo = self.pop_bool()?;
                    if rlo {
                        self.write_bit(area, byte_off, bit_off, false);
                    }
                    pc += 5;
                }
                op::AND => {
                    let b = self.pop_bool()?;
                    let a = self.pop_bool()?;
                    self.push_bool(a && b)?;
                    pc += 1;
                }
                op::OR => {
                    let b = self.pop_bool()?;
                    let a = self.pop_bool()?;
                    self.push_bool(a || b)?;
                    pc += 1;
                }
                op::NOT => {
                    let a = self.pop_bool()?;
                    self.push_bool(!a)?;
                    pc += 1;
                }
                op::DUP => {
                    if self.sp == 0 {
                        return Err("DUP on empty stack".to_string());
                    }
                    let top = self.stack[self.sp - 1];
                    self.push_u32(top)?;
                    pc += 1;
                }
                op::POP => {
                    self.pop_u32()?;
                    pc += 1;
                }
                op::SWAP => {
                    let b = self.pop_u32()?;
                    let a = self.pop_u32()?;
                    self.push_u32(b)?;
                    self.push_u32(a)?;
                    pc += 1;
                }
                op::P_TRIG | op::N_TRIG => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    let clk = self.pop_bool()?;
                    let edge = &mut edges[id];
                    let q = if opcode == op::P_TRIG {
                        edge.p_trig(clk)
                    } else {
                        edge.n_trig(clk)
                    };
                    self.push_bool(q)?;
                    pc += 3;
                }
                op::LD_I16 => {
                    let (area, byte_off, _) = Self::read_addr4(code, pc)?;
                    self.push_i32(self.read_i16(area, byte_off) as i32)?;
                    pc += 5;
                }
                op::LD_U16 => {
                    let (area, byte_off, _) = Self::read_addr4(code, pc)?;
                    self.push_u32(self.read_u16(area, byte_off) as u32)?;
                    pc += 5;
                }
                op::LD_I32 | op::LD_F32 => {
                    let (area, byte_off, _) = Self::read_addr4(code, pc)?;
                    self.push_i32(self.read_i32(area, byte_off))?;
                    pc += 5;
                }
                op::ST_I16 | op::ST_U16 => {
                    let (area, byte_off, _) = Self::read_addr4(code, pc)?;
                    let val = self.pop_u32()?;
                    self.write_u16(area, byte_off, val as u16);
                    pc += 5;
                }
                op::ST_I32 | op::ST_F32 => {
                    let (area, byte_off, _) = Self::read_addr4(code, pc)?;
                    let val = self.pop_i32()?;
                    self.write_i32(area, byte_off, val);
                    pc += 5;
                }
                op::PUSH_I32 | op::PUSH_F32 => {
                    let v = u32::from_le_bytes([
                        code[pc + 1],
                        code[pc + 2],
                        code[pc + 3],
                        code[pc + 4],
                    ]);
                    self.push_u32(v)?;
                    pc += 5;
                }
                op::I32_TO_F32 => {
                    let v = self.pop_i32()?;
                    self.push_f32(v as f32)?;
                    pc += 1;
                }
                op::F32_TO_I32 => {
                    let v = self.pop_f32()?;
                    let iv = if !v.is_finite() {
                        0
                    } else {
                        v.round_ties_even() as i32
                    };
                    self.push_i32(iv)?;
                    pc += 1;
                }
                op::CMP_EQ_I32..=op::CMP_LE_I32 => {
                    let b = self.pop_i32()?;
                    let a = self.pop_i32()?;
                    let res = match opcode {
                        op::CMP_EQ_I32 => a == b,
                        op::CMP_NE_I32 => a != b,
                        op::CMP_GT_I32 => a > b,
                        op::CMP_LT_I32 => a < b,
                        op::CMP_GE_I32 => a >= b,
                        op::CMP_LE_I32 => a <= b,
                        _ => unreachable!(),
                    };
                    self.push_bool(res)?;
                    pc += 1;
                }
                op::CMP_EQ_F32..=op::CMP_LE_F32 => {
                    let b = self.pop_f32()?;
                    let a = self.pop_f32()?;
                    let res = match opcode {
                        op::CMP_EQ_F32 => a == b,
                        op::CMP_NE_F32 => a != b,
                        op::CMP_GT_F32 => a > b,
                        op::CMP_LT_F32 => a < b,
                        op::CMP_GE_F32 => a >= b,
                        op::CMP_LE_F32 => a <= b,
                        _ => unreachable!(),
                    };
                    self.push_bool(res)?;
                    pc += 1;
                }
                op::ADD_I32 | op::SUB_I32 | op::MUL_I32 | op::DIV_I32 => {
                    let width = code[pc + 1];
                    let b = self.pop_i32()? as i64;
                    let a = self.pop_i32()? as i64;
                    let (res, eno) = if opcode == op::DIV_I32 {
                        if b == 0 || (a == i32::MIN as i64 && b == -1) {
                            (0i32, false)
                        } else {
                            let raw = a / b;
                            Self::check_wrap_int(raw, width)
                        }
                    } else {
                        let raw = match opcode {
                            op::ADD_I32 => a.wrapping_add(b),
                            op::SUB_I32 => a.wrapping_sub(b),
                            op::MUL_I32 => a.wrapping_mul(b),
                            _ => unreachable!(),
                        };
                        Self::check_wrap_int(raw, width)
                    };
                    self.push_i32(res)?;
                    self.push_bool(eno)?;
                    pc += 2;
                }
                op::ADD_F32 | op::SUB_F32 | op::MUL_F32 | op::DIV_F32 => {
                    let b = self.pop_f32()?;
                    let a = self.pop_f32()?;
                    let (raw, ok) = if opcode == op::DIV_F32 {
                        if b == 0.0 {
                            (0.0f32, false)
                        } else {
                            let q = a / b;
                            (q, q.is_finite())
                        }
                    } else {
                        let r = match opcode {
                            op::ADD_F32 => a + b,
                            op::SUB_F32 => a - b,
                            op::MUL_F32 => a * b,
                            _ => unreachable!(),
                        };
                        (r, r.is_finite())
                    };
                    if ok {
                        self.push_f32(raw)?;
                        self.push_bool(true)?;
                    } else {
                        self.push_u32(0)?;
                        self.push_bool(false)?;
                    }
                    pc += 1;
                }
                op::NORM_X => {
                    let max_f = self.pop_f32()?;
                    let val_f = self.pop_f32()?;
                    let min_f = self.pop_f32()?;
                    let span = max_f - min_f;
                    let norm = if span != 0.0 {
                        (val_f - min_f) / span
                    } else {
                        f32::NAN
                    };
                    if norm.is_finite() {
                        self.push_f32(norm)?;
                        self.push_bool(true)?;
                    } else {
                        self.push_u32(0)?;
                        self.push_bool(false)?;
                    }
                    pc += 1;
                }
                op::SCALE_X => {
                    let max_f = self.pop_f32()?;
                    let val_f = self.pop_f32()?;
                    let min_f = self.pop_f32()?;
                    let scaled = min_f + val_f * (max_f - min_f);
                    if scaled.is_finite() {
                        self.push_f32(scaled)?;
                        self.push_bool(true)?;
                    } else {
                        self.push_u32(0)?;
                        self.push_bool(false)?;
                    }
                    pc += 1;
                }
                op::TON | op::TOF | op::TP => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    let pt_ms = self.pop_i32()?.max(0) as u64;
                    let in_b = self.pop_bool()?;
                    let t = &mut timers[id];
                    let q = match opcode {
                        op::TON => t.update_ton(in_b, pt_ms, dt_ms),
                        op::TOF => t.update_tof(in_b, pt_ms, dt_ms),
                        op::TP => t.update_tp(in_b, pt_ms, dt_ms),
                        _ => unreachable!(),
                    };
                    self.push_bool(q)?;
                    pc += 3;
                }
                op::CTU | op::CTD => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    let pv = self.pop_i32()?;
                    let r_or_ld = self.pop_bool()?;
                    let clk = self.pop_bool()?;
                    let c = &mut counters[id];
                    let q = if opcode == op::CTU {
                        c.update_ctu(clk, r_or_ld, pv)
                    } else {
                        c.update_ctd(clk, r_or_ld, pv)
                    };
                    self.push_bool(q)?;
                    pc += 3;
                }
                op::CTUD => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    let pv = self.pop_i32()?;
                    let ld = self.pop_bool()?;
                    let r = self.pop_bool()?;
                    let cd = self.pop_bool()?;
                    let cu = self.pop_bool()?;
                    let qu = counters[id].update_ctud(cu, cd, r, ld, pv);
                    self.push_bool(qu)?;
                    pc += 3;
                }
                op::LD_TMR_Q => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    self.push_bool(timers[id].q)?;
                    pc += 3;
                }
                op::LD_TMR_ET => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    self.push_i32(timers[id].et_ms as i32)?;
                    pc += 3;
                }
                op::LD_CNT_QU => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    self.push_bool(counters[id].qu)?;
                    pc += 3;
                }
                op::LD_CNT_QD => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    self.push_bool(counters[id].qd)?;
                    pc += 3;
                }
                op::LD_CNT_CV => {
                    let id = u16::from_le_bytes([code[pc + 1], code[pc + 2]]) as usize;
                    self.push_i32(counters[id].cv)?;
                    pc += 3;
                }
                op::JMP => {
                    let rel = i16::from_le_bytes([code[pc + 1], code[pc + 2]]);
                    pc = ((pc as isize) + 3 + (rel as isize)) as usize;
                }
                op::JMP_IF_FALSE => {
                    let rel = i16::from_le_bytes([code[pc + 1], code[pc + 2]]);
                    let cond = self.pop_bool()?;
                    if !cond {
                        pc = ((pc as isize) + 3 + (rel as isize)) as usize;
                    } else {
                        pc += 3;
                    }
                }
                op::HALT => {
                    return Ok(());
                }
                _ => return Err(format!("Illegal opcode 0x{:02x} at pc={}", opcode, pc)),
            }
        }
    }

    #[inline(always)]
    fn check_wrap_int(raw: i64, width: u8) -> (i32, bool) {
        if width == 16 {
            let eno = raw >= -32_768 && raw <= 32_767;
            let wrapped = (raw as i16) as i32;
            (wrapped, eno)
        } else {
            let eno = raw >= (i32::MIN as i64) && raw <= (i32::MAX as i64);
            (raw as i32, eno)
        }
    }
}
