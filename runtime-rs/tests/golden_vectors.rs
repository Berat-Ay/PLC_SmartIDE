use base64::{engine::general_purpose::STANDARD, Engine as _};
use rungline_plc::vm::bytecode::{
    op, MemoryArea, RBC_HEADER_SIZE, RBC_MAGIC, RBC_MAX_STACK_DEPTH, RBC_SHA256_OFFSET,
    RBC_TARGET_ABI_TINKER_V1, RBC_VERSION,
};
use rungline_plc::vm::engine::PlcVm;
use rungline_plc::vm::verifier::verify_rbc;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Deserialize)]
struct GoldenMeta {
    #[serde(rename = "timerIds", default)]
    timer_ids: HashMap<String, usize>,
    #[serde(rename = "counterIds", default)]
    counter_ids: HashMap<String, usize>,
}

#[derive(Deserialize, Default)]
struct CycleInputs {
    #[serde(default)]
    bits: HashMap<String, bool>,
    #[serde(default)]
    words: HashMap<String, u16>,
}

#[derive(Deserialize)]
struct TimerExpect {
    #[serde(rename = "Q")]
    q: bool,
    #[serde(rename = "ET")]
    et: u64,
}

#[derive(Deserialize)]
struct CounterExpect {
    #[serde(rename = "QU")]
    qu: Option<bool>,
    #[serde(rename = "QD")]
    qd: Option<bool>,
    #[serde(rename = "CV")]
    cv: Option<i32>,
}

#[derive(Deserialize, Default)]
struct CycleExpect {
    #[serde(default)]
    bits: HashMap<String, bool>,
    #[serde(default)]
    words: HashMap<String, u16>,
    #[serde(default)]
    reals: HashMap<String, f32>,
    #[serde(default)]
    timers: HashMap<String, TimerExpect>,
    #[serde(default)]
    counters: HashMap<String, CounterExpect>,
}

#[derive(Deserialize)]
struct CycleVec {
    dt_ms: u64,
    #[serde(default)]
    inputs: CycleInputs,
    #[serde(default)]
    expect: CycleExpect,
}

#[derive(Deserialize)]
struct GoldenVector {
    name: String,
    rbc_base64: String,
    meta: GoldenMeta,
    cycles: Vec<CycleVec>,
}

fn parse_bit_addr(addr: &str) -> (MemoryArea, usize, u8) {
    let clean = addr.trim().trim_start_matches('%').to_uppercase();
    let area = match clean.chars().next().expect("area char") {
        'I' => MemoryArea::I,
        'Q' => MemoryArea::Q,
        'M' => MemoryArea::M,
        other => panic!("Unexpected area {}", other),
    };
    let rest = &clean[1..];
    let (b, bit) = rest.split_once('.').expect("dot in bit address");
    (
        area,
        b.parse::<usize>().expect("byte offset"),
        bit.parse::<u8>().expect("bit offset"),
    )
}

fn parse_word_or_dword_addr(addr: &str) -> (MemoryArea, usize) {
    let clean = addr.trim().trim_start_matches('%').to_uppercase();
    let area = match clean.chars().next().expect("area char") {
        'I' => MemoryArea::I,
        'Q' => MemoryArea::Q,
        'M' => MemoryArea::M,
        other => panic!("Unexpected area {}", other),
    };
    let rest = &clean[2..]; // skip 'W' or 'D'
    (area, rest.parse::<usize>().expect("byte offset"))
}

fn sign_raw_rbc(code: &[u8], version: u16) -> Vec<u8> {
    let mut buf = vec![0u8; RBC_HEADER_SIZE + code.len()];
    buf[0..4].copy_from_slice(&RBC_MAGIC);
    buf[4..6].copy_from_slice(&version.to_le_bytes());
    buf[6..8].copy_from_slice(&RBC_TARGET_ABI_TINKER_V1.to_le_bytes());
    buf[10..12].copy_from_slice(&10u16.to_le_bytes());
    buf[12..14].copy_from_slice(&150u16.to_le_bytes());
    buf[14..16].copy_from_slice(&96u16.to_le_bytes());
    buf[16..18].copy_from_slice(&96u16.to_le_bytes());
    buf[18..20].copy_from_slice(&256u16.to_le_bytes());
    buf[20..22].copy_from_slice(&64u16.to_le_bytes());
    buf[22..24].copy_from_slice(&16u16.to_le_bytes());
    buf[30..32].copy_from_slice(&(RBC_MAX_STACK_DEPTH as u16).to_le_bytes());
    buf[32..36].copy_from_slice(&(RBC_HEADER_SIZE as u32).to_le_bytes());
    buf[36..40].copy_from_slice(&(code.len() as u32).to_le_bytes());
    buf[RBC_HEADER_SIZE..].copy_from_slice(code);

    let mut hasher = Sha256::new();
    hasher.update(&buf);
    let digest = hasher.finalize();
    buf[RBC_SHA256_OFFSET..RBC_SHA256_OFFSET + 32].copy_from_slice(&digest);
    buf
}

#[test]
fn all_six_shared_golden_vectors_match_bit_for_bit() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("tests")
        .join("golden_vectors");
    let mut paths: Vec<PathBuf> = fs::read_dir(&dir)
        .expect("read golden_vectors dir")
        .filter_map(|e| e.ok().map(|p| p.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();
    assert_eq!(paths.len(), 6, "Expected 6 golden vectors");

    for path in paths {
        let raw = fs::read_to_string(&path).expect("read golden json");
        let vec: GoldenVector = serde_json::from_str(&raw).expect("parse golden json");
        let bytes = STANDARD
            .decode(vec.rbc_base64.trim())
            .expect("decode rbc_base64");
        let prog = verify_rbc(&bytes)
            .unwrap_or_else(|errs| panic!("verify_rbc failed for {}: {:?}", vec.name, errs));

        let mut vm = PlcVm::new();
        vm.load_program(prog);

        for (ci, cycle) in vec.cycles.iter().enumerate() {
            for (addr, &val) in &cycle.inputs.bits {
                let (area, byte_off, bit_off) = parse_bit_addr(addr);
                vm.write_bit(area, byte_off, bit_off, val);
            }
            for (addr, &val) in &cycle.inputs.words {
                let (area, byte_off) = parse_word_or_dword_addr(addr);
                vm.write_u16(area, byte_off, val);
            }

            vm.execute_cycle(cycle.dt_ms)
                .unwrap_or_else(|e| panic!("{} cycle {} failed: {}", vec.name, ci, e));

            for (addr, &exp) in &cycle.expect.bits {
                let (area, byte_off, bit_off) = parse_bit_addr(addr);
                let got = vm.read_bit(area, byte_off, bit_off);
                assert_eq!(got, exp, "{} cycle {} bit {}", vec.name, ci, addr);
            }
            for (addr, &exp) in &cycle.expect.words {
                let (area, byte_off) = parse_word_or_dword_addr(addr);
                let got = vm.read_u16(area, byte_off);
                assert_eq!(got, exp, "{} cycle {} word {}", vec.name, ci, addr);
            }
            for (addr, &exp) in &cycle.expect.reals {
                let (area, byte_off) = parse_word_or_dword_addr(addr);
                let got = vm.read_f32(area, byte_off);
                assert!(
                    (got - exp).abs() <= 1e-3,
                    "{} cycle {} real {}: expected {}, got {}",
                    vec.name,
                    ci,
                    addr,
                    exp,
                    got
                );
            }
            for (name, exp) in &cycle.expect.timers {
                let idx = *vec
                    .meta
                    .timer_ids
                    .get(&name.to_uppercase())
                    .expect("timer id in meta");
                let got = vm.timers()[idx];
                assert_eq!(got.q, exp.q, "{} cycle {} {}.Q", vec.name, ci, name);
                assert_eq!(got.et_ms, exp.et, "{} cycle {} {}.ET", vec.name, ci, name);
            }
            for (name, exp) in &cycle.expect.counters {
                let idx = *vec
                    .meta
                    .counter_ids
                    .get(&name.to_uppercase())
                    .expect("counter id in meta");
                let got = vm.counters()[idx];
                if let Some(qu) = exp.qu {
                    assert_eq!(got.qu, qu, "{} cycle {} {}.QU", vec.name, ci, name);
                }
                if let Some(qd) = exp.qd {
                    assert_eq!(got.qd, qd, "{} cycle {} {}.QD", vec.name, ci, name);
                }
                if let Some(cv) = exp.cv {
                    assert_eq!(got.cv, cv, "{} cycle {} {}.CV", vec.name, ci, name);
                }
            }
        }
    }
}

#[test]
fn verifier_rejects_negative_and_malformed_bytecode_cases() {
    // 1. 1-bit SHA-256 tamper
    let mut valid = sign_raw_rbc(&[op::HALT], RBC_VERSION);
    assert!(verify_rbc(&valid).is_ok());
    valid[RBC_HEADER_SIZE] ^= 0x01;
    let err = verify_rbc(&valid).unwrap_err();
    assert!(err.iter().any(|e| e.contains("SHA-256")));

    // 2. Wrong version
    let bad_ver = sign_raw_rbc(&[op::HALT], 99);
    let err = verify_rbc(&bad_ver).unwrap_err();
    assert!(err.iter().any(|e| e.contains("Unsupported version")));

    // 3. Backward jump (rel_off = -3)
    let back_jmp = sign_raw_rbc(&[op::JMP, 0xFD, 0xFF, op::HALT], RBC_VERSION);
    let err = verify_rbc(&back_jmp).unwrap_err();
    assert!(err.iter().any(|e| e.contains("backward/self jump")));

    // 4. Unaligned jump target
    let unaligned = sign_raw_rbc(
        &[op::JMP, 0x01, 0x00, op::JMP, 0x01, 0x00, op::HALT],
        RBC_VERSION,
    );
    let err = verify_rbc(&unaligned).unwrap_err();
    assert!(err.iter().any(|e| e.contains("Unaligned")));

    // 5. Stack-height mismatch at join point
    let mismatch = sign_raw_rbc(
        &[
            op::PUSH_FALSE,
            op::JMP_IF_FALSE,
            0x02,
            0x00,
            op::PUSH_TRUE,
            op::PUSH_TRUE,
            op::POP,
            op::HALT,
        ],
        RBC_VERSION,
    );
    let err = verify_rbc(&mismatch).unwrap_err();
    assert!(err.iter().any(|e| e.contains("Stack height mismatch")));

    // 6. Raw ST_BIT to %I0.0
    let write_i = sign_raw_rbc(
        &[op::PUSH_TRUE, op::ST_BIT, MemoryArea::I as u8, 0, 0, 0, op::HALT],
        RBC_VERSION,
    );
    let err = verify_rbc(&write_i).unwrap_err();
    assert!(err.iter().any(|e| e.contains("read-only input area I")));
}
