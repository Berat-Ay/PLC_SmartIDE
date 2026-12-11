use crate::vm::bytecode::{
    op, MemoryArea, RbcHeader, VerifiedProgram, MERKER_SIZE, PII_SIZE, PIQ_SIZE, RBC_HEADER_SIZE,
    RBC_MAGIC, RBC_MAX_FILE_BYTES, RBC_MAX_STACK_DEPTH, RBC_SHA256_OFFSET,
    RBC_TARGET_ABI_TINKER_V1, RBC_VERSION,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

struct DecodedInsn {
    pc: usize,
    stack_pop: usize,
    stack_push: usize,
    jump_target_pc: Option<usize>,
    is_unconditional_jump: bool,
    is_halt: bool,
}

fn read_u16_le(buf: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([buf[off], buf[off + 1]])
}

fn read_i16_le(buf: &[u8], off: usize) -> i16 {
    i16::from_le_bytes([buf[off], buf[off + 1]])
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn validate_memory_operand(
    area_byte: u8,
    byte_offset: usize,
    bit_offset: u8,
    width_bytes: usize,
    is_bit: bool,
    is_write: bool,
    header: &RbcHeader,
) -> Result<(), String> {
    let area = MemoryArea::from_u8(area_byte)
        .ok_or_else(|| format!("Invalid memory area {}", area_byte))?;
    if is_write && area == MemoryArea::I {
        return Err(format!(
            "Illegal write to read-only input area I (byte {})",
            byte_offset
        ));
    }
    if is_bit && bit_offset > 7 {
        return Err(format!("Bit offset {} out of range 0..7", bit_offset));
    }
    if !is_bit && bit_offset != 0 {
        return Err(format!(
            "Non-bit instruction has non-zero bit offset {}",
            bit_offset
        ));
    }

    match area {
        MemoryArea::I | MemoryArea::Q => {
            let area_len = if area == MemoryArea::I {
                header.pii_bytes as usize
            } else {
                header.piq_bytes as usize
            };
            let analog_base = header.analog_base_offset as usize;
            let analog_end = analog_base + (header.analog_word_count as usize) * 2;
            if is_bit {
                if byte_offset >= 8 && byte_offset < analog_base {
                    return Err(format!(
                        "Unmapped I/O gap access at area {:?} byte {}",
                        area, byte_offset
                    ));
                }
                if byte_offset > 7 || byte_offset >= area_len {
                    return Err(format!(
                        "Bit I/O access out of range at area {:?} byte {}",
                        area, byte_offset
                    ));
                }
            } else if width_bytes != 2
                || byte_offset < analog_base
                || byte_offset + 2 > analog_end
                || byte_offset % 2 != 0
            {
                return Err(format!(
                    "Invalid I/Q word access at area {:?} byte {} width {}",
                    area, byte_offset, width_bytes
                ));
            }
        }
        MemoryArea::M => {
            if byte_offset + width_bytes > header.merker_bytes as usize {
                return Err(format!(
                    "Merker access out of range: offset {} + {} > {}",
                    byte_offset, width_bytes, header.merker_bytes
                ));
            }
        }
    }
    Ok(())
}

pub fn verify_rbc(bytes: &[u8]) -> Result<VerifiedProgram, Vec<String>> {
    let mut errors = Vec::new();
    if bytes.len() < RBC_HEADER_SIZE || bytes.len() > RBC_MAX_FILE_BYTES {
        return Err(vec![format!(
            "Invalid .rbc size {} (expected {}..{})",
            bytes.len(),
            RBC_HEADER_SIZE,
            RBC_MAX_FILE_BYTES
        )]);
    }

    if bytes[0..4] != RBC_MAGIC {
        return Err(vec!["Invalid RBC magic header".to_string()]);
    }

    let mut stored_sha = [0u8; 32];
    stored_sha.copy_from_slice(&bytes[RBC_SHA256_OFFSET..RBC_SHA256_OFFSET + 32]);

    let header = RbcHeader {
        version: read_u16_le(bytes, 4),
        target_abi: read_u16_le(bytes, 6),
        flags: read_u16_le(bytes, 8),
        scan_cycle_ms: read_u16_le(bytes, 10),
        watchdog_ms: read_u16_le(bytes, 12),
        pii_bytes: read_u16_le(bytes, 14),
        piq_bytes: read_u16_le(bytes, 16),
        merker_bytes: read_u16_le(bytes, 18),
        analog_base_offset: read_u16_le(bytes, 20),
        analog_word_count: read_u16_le(bytes, 22),
        timer_count: read_u16_le(bytes, 24),
        counter_count: read_u16_le(bytes, 26),
        edge_count: read_u16_le(bytes, 28),
        max_stack_depth: read_u16_le(bytes, 30),
        code_offset: read_u32_le(bytes, 32),
        code_length: read_u32_le(bytes, 36),
        debug_offset: read_u32_le(bytes, 40),
        debug_length: read_u32_le(bytes, 44),
        sha256: stored_sha,
    };

    for (idx, &b) in bytes[48..64].iter().enumerate() {
        if b != 0 {
            errors.push(format!("Reserved header byte {} must be 0", 48 + idx));
            break;
        }
    }

    if header.version != RBC_VERSION {
        errors.push(format!("Unsupported version {}", header.version));
    }
    if header.target_abi != RBC_TARGET_ABI_TINKER_V1 {
        errors.push(format!("Unsupported target_abi {}", header.target_abi));
    }
    if header.scan_cycle_ms < 5 || header.scan_cycle_ms > 100 {
        errors.push(format!(
            "scan_cycle_ms {} outside 5..100",
            header.scan_cycle_ms
        ));
    }
    if header.watchdog_ms < header.scan_cycle_ms.saturating_mul(3) {
        errors.push(format!(
            "watchdog_ms {} < scan_cycle_ms * 3",
            header.watchdog_ms
        ));
    }
    if (header.pii_bytes as usize) != PII_SIZE
        || (header.piq_bytes as usize) != PIQ_SIZE
        || (header.merker_bytes as usize) == 0
        || (header.merker_bytes as usize) > MERKER_SIZE
    {
        errors.push(format!(
            "Unsupported memory layout {}/{}/{}",
            header.pii_bytes, header.piq_bytes, header.merker_bytes
        ));
    }

    let analog_end = (header.analog_base_offset as usize)
        .saturating_add((header.analog_word_count as usize).saturating_mul(2));
    if analog_end > header.pii_bytes as usize || analog_end > header.piq_bytes as usize {
        errors.push("Analog window exceeds PII/PIQ bounds".to_string());
    }
    if header.max_stack_depth == 0 || header.max_stack_depth as usize > RBC_MAX_STACK_DEPTH {
        errors.push(format!("Invalid max_stack_depth {}", header.max_stack_depth));
    }

    let code_off = header.code_offset as usize;
    let code_len = header.code_length as usize;
    if code_off < RBC_HEADER_SIZE || code_len == 0 || code_off.saturating_add(code_len) > bytes.len() {
        errors.push(format!(
            "Invalid code slice offset={} length={}",
            code_off, code_len
        ));
    }
    let dbg_off = header.debug_offset as usize;
    let dbg_len = header.debug_length as usize;
    if dbg_len > 0
        && (dbg_off < code_off.saturating_add(code_len)
            || dbg_off.saturating_add(dbg_len) > bytes.len())
    {
        errors.push(format!(
            "Invalid debug slice offset={} length={}",
            dbg_off, dbg_len
        ));
    }

    // Constant-time full-file SHA-256 verification (bytes 64..96 zeroed).
    let mut hasher = Sha256::new();
    hasher.update(&bytes[..RBC_SHA256_OFFSET]);
    hasher.update([0u8; 32]);
    hasher.update(&bytes[RBC_SHA256_OFFSET + 32..]);
    let computed = hasher.finalize();
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= computed[i] ^ stored_sha[i];
    }
    if diff != 0 {
        errors.push("SHA-256 integrity mismatch".to_string());
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    // Pass 1: Linear decode & static operand bounds check.
    let code = &bytes[code_off..code_off + code_len];
    let mut insns = Vec::new();
    let mut pc_to_idx = HashMap::new();
    let mut pc: usize = 0;

    while pc < code.len() {
        let opcode = code[pc];
        let mut len: usize = 1;
        let mut stack_pop: usize = 0;
        let mut stack_push: usize = 0;
        let mut jump_target_pc: Option<usize> = None;
        let mut is_unconditional_jump = false;
        let mut is_halt = false;

        let need = |n: usize| -> Result<usize, String> {
            if pc + n > code.len() {
                Err(format!(
                    "Truncated instruction 0x{:02x} at pc={}",
                    opcode, pc
                ))
            } else {
                Ok(n)
            }
        };

        match opcode {
            op::PUSH_TRUE | op::PUSH_FALSE => {
                stack_push = 1;
            }
            op::LD_BIT
            | op::LD_NOT_BIT
            | op::ST_BIT
            | op::ST_NOT_BIT
            | op::SET_BIT
            | op::RST_BIT => {
                len = match need(5) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let is_write = opcode != op::LD_BIT && opcode != op::LD_NOT_BIT;
                let byte_off = read_u16_le(code, pc + 2) as usize;
                if let Err(e) = validate_memory_operand(
                    code[pc + 1],
                    byte_off,
                    code[pc + 4],
                    1,
                    true,
                    is_write,
                    &header,
                ) {
                    errors.push(format!("pc={}: {}", pc, e));
                }
                stack_pop = usize::from(is_write);
                stack_push = usize::from(!is_write);
            }
            op::AND | op::OR => {
                stack_pop = 2;
                stack_push = 1;
            }
            op::NOT => {
                stack_pop = 1;
                stack_push = 1;
            }
            op::DUP => {
                stack_pop = 1;
                stack_push = 2;
            }
            op::POP => {
                stack_pop = 1;
            }
            op::SWAP => {
                stack_pop = 2;
                stack_push = 2;
            }
            op::P_TRIG | op::N_TRIG => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.edge_count {
                    errors.push(format!(
                        "pc={}: edge_id {} >= edge_count {}",
                        pc, id, header.edge_count
                    ));
                }
                stack_pop = 1;
                stack_push = 1;
            }
            op::LD_I16
            | op::LD_U16
            | op::LD_I32
            | op::LD_F32
            | op::ST_I16
            | op::ST_U16
            | op::ST_I32
            | op::ST_F32 => {
                len = match need(5) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let is_write = opcode >= op::ST_I16;
                let width = if matches!(
                    opcode,
                    op::LD_I16 | op::LD_U16 | op::ST_I16 | op::ST_U16
                ) {
                    2
                } else {
                    4
                };
                let byte_off = read_u16_le(code, pc + 2) as usize;
                if let Err(e) = validate_memory_operand(
                    code[pc + 1],
                    byte_off,
                    code[pc + 4],
                    width,
                    false,
                    is_write,
                    &header,
                ) {
                    errors.push(format!("pc={}: {}", pc, e));
                }
                stack_pop = usize::from(is_write);
                stack_push = usize::from(!is_write);
            }
            op::PUSH_I32 | op::PUSH_F32 => {
                len = match need(5) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                stack_push = 1;
            }
            op::I32_TO_F32 | op::F32_TO_I32 => {
                stack_pop = 1;
                stack_push = 1;
            }
            op::CMP_EQ_I32..=op::CMP_LE_F32 => {
                stack_pop = 2;
                stack_push = 1;
            }
            op::ADD_I32 | op::SUB_I32 | op::MUL_I32 | op::DIV_I32 => {
                len = match need(2) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let w = code[pc + 1];
                if w != 16 && w != 32 {
                    errors.push(format!("pc={}: invalid integer width {}", pc, w));
                }
                stack_pop = 2;
                stack_push = 2;
            }
            op::ADD_F32 | op::SUB_F32 | op::MUL_F32 | op::DIV_F32 => {
                stack_pop = 2;
                stack_push = 2;
            }
            op::NORM_X | op::SCALE_X => {
                stack_pop = 3;
                stack_push = 2;
            }
            op::TON | op::TOF | op::TP => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.timer_count {
                    errors.push(format!(
                        "pc={}: timer_id {} >= timer_count {}",
                        pc, id, header.timer_count
                    ));
                }
                stack_pop = 2;
                stack_push = 1;
            }
            op::CTU | op::CTD => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.counter_count {
                    errors.push(format!(
                        "pc={}: counter_id {} >= counter_count {}",
                        pc, id, header.counter_count
                    ));
                }
                stack_pop = 3;
                stack_push = 1;
            }
            op::CTUD => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.counter_count {
                    errors.push(format!(
                        "pc={}: counter_id {} >= counter_count {}",
                        pc, id, header.counter_count
                    ));
                }
                stack_pop = 5;
                stack_push = 1;
            }
            op::LD_TMR_Q | op::LD_TMR_ET => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.timer_count {
                    errors.push(format!(
                        "pc={}: timer_id {} >= timer_count {}",
                        pc, id, header.timer_count
                    ));
                }
                stack_push = 1;
            }
            op::LD_CNT_QU | op::LD_CNT_QD | op::LD_CNT_CV => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let id = read_u16_le(code, pc + 1);
                if id >= header.counter_count {
                    errors.push(format!(
                        "pc={}: counter_id {} >= counter_count {}",
                        pc, id, header.counter_count
                    ));
                }
                stack_push = 1;
            }
            op::JMP | op::JMP_IF_FALSE => {
                len = match need(3) {
                    Ok(n) => n,
                    Err(e) => {
                        errors.push(e);
                        break;
                    }
                };
                let rel = read_i16_le(code, pc + 1);
                if rel <= 0 {
                    errors.push(format!(
                        "pc={}: backward/self jump rel={} is forbidden in v1 LAD",
                        pc, rel
                    ));
                    break;
                }
                jump_target_pc = Some(pc + 3 + (rel as usize));
                is_unconditional_jump = opcode == op::JMP;
                stack_pop = usize::from(opcode == op::JMP_IF_FALSE);
            }
            op::HALT => {
                is_halt = true;
            }
            _ => {
                errors.push(format!("pc={}: unknown opcode 0x{:02x}", pc, opcode));
                break;
            }
        }

        if !errors.is_empty() {
            break;
        }
        pc_to_idx.insert(pc, insns.len());
        insns.push(DecodedInsn {
            pc,
            stack_pop,
            stack_push,
            jump_target_pc,
            is_unconditional_jump,
            is_halt,
        });
        pc += len;
    }

    if errors.is_empty() && !insns.last().map(|i| i.is_halt).unwrap_or(false) {
        errors.push("Program must terminate with HALT (0xFF)".to_string());
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    // Pass 2: Forward-only control-flow & static stack-height consistency at all join points.
    let mut stack_heights: Vec<Option<usize>> = vec![None; insns.len()];
    stack_heights[0] = Some(0);
    let stack_limit = (header.max_stack_depth as usize).min(RBC_MAX_STACK_DEPTH);

    for i in 0..insns.len() {
        let insn = &insns[i];
        let Some(entry_h) = stack_heights[i] else {
            continue;
        };
        if entry_h < insn.stack_pop {
            errors.push(format!(
                "Stack underflow at pc={}: height={}, pops={}",
                insn.pc, entry_h, insn.stack_pop
            ));
            break;
        }
        let post_h = entry_h - insn.stack_pop + insn.stack_push;
        if post_h > stack_limit {
            errors.push(format!(
                "Stack overflow at pc={}: height={} > limit={}",
                insn.pc, post_h, stack_limit
            ));
            break;
        }

        if insn.is_halt {
            if post_h != 0 {
                errors.push(format!("Non-empty stack ({}) at HALT pc={}", post_h, insn.pc));
            }
            continue;
        }

        if let Some(target_pc) = insn.jump_target_pc {
            let Some(&target_idx) = pc_to_idx.get(&target_pc) else {
                errors.push(format!(
                    "Unaligned or out-of-bounds jump target pc={} from pc={}",
                    target_pc, insn.pc
                ));
                break;
            };
            match stack_heights[target_idx] {
                None => stack_heights[target_idx] = Some(post_h),
                Some(expected) if expected != post_h => {
                    errors.push(format!(
                        "Stack height mismatch at pc={}: expected {}, got {} from pc={}",
                        insns[target_idx].pc, expected, post_h, insn.pc
                    ));
                    break;
                }
                Some(_) => {}
            }
        }

        if !insn.is_unconditional_jump && i + 1 < insns.len() {
            match stack_heights[i + 1] {
                None => stack_heights[i + 1] = Some(post_h),
                Some(expected) if expected != post_h => {
                    errors.push(format!(
                        "Stack height mismatch at pc={}: expected {}, got {} from pc={}",
                        insns[i + 1].pc, expected, post_h, insn.pc
                    ));
                    break;
                }
                Some(_) => {}
            }
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(VerifiedProgram {
        header,
        code: code.to_vec(),
    })
}
