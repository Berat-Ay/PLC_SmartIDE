use clap::Parser;
use rungline_plc::rt_timing::{
    lock_memory, monotonic_now_ns, pin_to_cpu, set_realtime_fifo, sleep_until_ns, JitterHistogram,
};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const COIL_COUNT: usize = 64;
const PLANT_COIL_COUNT: usize = 56;
const REG_COUNT: usize = 16;

#[derive(Parser, Debug)]
#[command(name = "m0_jitter_bench", about = "Rungline M0 RT scan-cycle jitter & Modbus load benchmark")]
struct Args {
    #[arg(long, default_value_t = 10)]
    period_ms: u64,

    #[arg(long, default_value_t = 60)]
    duration_sec: u64,

    #[arg(long, default_value = "0.0.0.0:502")]
    modbus_bind: String,

    #[arg(long, default_value_t = 80)]
    priority: i32,

    #[arg(long)]
    cpu: Option<usize>,

    #[arg(long, default_value_t = false)]
    no_rt: bool,

    #[arg(long)]
    json_out: Option<PathBuf>,
}

struct SharedState {
    coils: AtomicU64,
    discrete_inputs: AtomicU64,
    holding_regs: [AtomicU16; REG_COUNT],
    input_regs: [AtomicU16; REG_COUNT],
    modbus_requests: AtomicU64,
    stop_flag: AtomicBool,
}

impl SharedState {
    fn new() -> Self {
        Self {
            coils: AtomicU64::new(0),
            discrete_inputs: AtomicU64::new(0),
            holding_regs: std::array::from_fn(|_| AtomicU16::new(0)),
            input_regs: std::array::from_fn(|_| AtomicU16::new(0)),
            modbus_requests: AtomicU64::new(0),
            stop_flag: AtomicBool::new(false),
        }
    }
}

#[derive(Serialize)]
struct M0BenchmarkReport {
    period_ms: u64,
    duration_sec: u64,
    rt_enabled: bool,
    cpu_pinned: Option<usize>,
    priority: i32,
    cycles: u64,
    min_jitter_us: u64,
    avg_jitter_us: f64,
    p99_jitter_us: u64,
    max_jitter_us: u64,
    max_exec_us: u64,
    overrun_count: u64,
    missed_cycles: u64,
    modbus_requests: u64,
    gate_status: &'static str,
}

fn exception_pdu(fc: u8, code: u8) -> Vec<u8> {
    vec![fc | 0x80, code]
}

fn read_bits_pdu(fc: u8, bits: u64, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(fc, 0x03);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    if count == 0 || start + count > COIL_COUNT {
        return exception_pdu(fc, 0x02);
    }
    let byte_count = count.div_ceil(8);
    let mut resp = Vec::with_capacity(2 + byte_count);
    resp.push(fc);
    resp.push(byte_count as u8);
    resp.resize(2 + byte_count, 0);
    for i in 0..count {
        if ((bits >> (start + i)) & 1) != 0 {
            resp[2 + (i / 8)] |= 1 << (i % 8);
        }
    }
    resp
}

fn read_regs_pdu(fc: u8, regs: &[AtomicU16; REG_COUNT], pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(fc, 0x03);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    if count == 0 || start + count > REG_COUNT {
        return exception_pdu(fc, 0x02);
    }
    let mut resp = Vec::with_capacity(2 + count * 2);
    resp.push(fc);
    resp.push((count * 2) as u8);
    for reg in &regs[start..start + count] {
        let v = reg.load(Ordering::Relaxed);
        resp.extend_from_slice(&v.to_be_bytes());
    }
    resp
}

fn write_single_coil_pdu(state: &SharedState, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(0x05, 0x03);
    }
    let addr = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let val = u16::from_be_bytes([pdu[3], pdu[4]]);
    if addr >= COIL_COUNT {
        return exception_pdu(0x05, 0x02);
    }
    if val != 0x0000 && val != 0xFF00 {
        return exception_pdu(0x05, 0x03);
    }
    // Reserved physical GPIO bits (56..63) are ignored on Modbus writes.
    if addr < PLANT_COIL_COUNT {
        let mask = 1u64 << addr;
        if val == 0xFF00 {
            state.coils.fetch_or(mask, Ordering::Relaxed);
        } else {
            state.coils.fetch_and(!mask, Ordering::Relaxed);
        }
    }
    pdu[0..5].to_vec()
}

fn write_single_reg_pdu(state: &SharedState, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(0x06, 0x03);
    }
    let addr = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let val = u16::from_be_bytes([pdu[3], pdu[4]]);
    if addr >= REG_COUNT {
        return exception_pdu(0x06, 0x02);
    }
    state.holding_regs[addr].store(val, Ordering::Relaxed);
    pdu[0..5].to_vec()
}

fn write_multi_coils_pdu(state: &SharedState, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 6 {
        return exception_pdu(0x0F, 0x03);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    let byte_count = pdu[5] as usize;
    if count == 0 || start + count > COIL_COUNT || byte_count != count.div_ceil(8) || pdu.len() < 6 + byte_count {
        return exception_pdu(0x0F, 0x02);
    }

    let mut set_mask: u64 = 0;
    let mut clear_mask: u64 = 0;
    for i in 0..count {
        let idx = start + i;
        // Write 0..55, silently ignore reserved GPIO bits 56..63.
        if idx >= PLANT_COIL_COUNT {
            continue;
        }
        let bit_on = ((pdu[6 + (i / 8)] >> (i % 8)) & 1) != 0;
        let bit_mask = 1u64 << idx;
        if bit_on {
            set_mask |= bit_mask;
        } else {
            clear_mask |= bit_mask;
        }
    }
    loop {
        let cur = state.coils.load(Ordering::Relaxed);
        let next = (cur & !clear_mask) | set_mask;
        if state
            .coils
            .compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            break;
        }
    }
    vec![0x0F, pdu[1], pdu[2], pdu[3], pdu[4]]
}

fn write_multi_regs_pdu(state: &SharedState, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 6 {
        return exception_pdu(0x10, 0x03);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    let byte_count = pdu[5] as usize;
    if count == 0 || start + count > REG_COUNT || byte_count != count * 2 || pdu.len() < 6 + byte_count {
        return exception_pdu(0x10, 0x02);
    }
    for i in 0..count {
        let v = u16::from_be_bytes([pdu[6 + i * 2], pdu[6 + i * 2 + 1]]);
        state.holding_regs[start + i].store(v, Ordering::Relaxed);
    }
    vec![0x10, pdu[1], pdu[2], pdu[3], pdu[4]]
}

fn handle_pdu(state: &SharedState, pdu: &[u8]) -> Vec<u8> {
    if pdu.is_empty() {
        return exception_pdu(0x00, 0x01);
    }
    let fc = pdu[0];
    match fc {
        0x01 => read_bits_pdu(0x01, state.coils.load(Ordering::Relaxed), pdu),
        0x02 => read_bits_pdu(0x02, state.discrete_inputs.load(Ordering::Relaxed), pdu),
        0x03 => read_regs_pdu(0x03, &state.holding_regs, pdu),
        0x04 => read_regs_pdu(0x04, &state.input_regs, pdu),
        0x05 => write_single_coil_pdu(state, pdu),
        0x06 => write_single_reg_pdu(state, pdu),
        0x0F => write_multi_coils_pdu(state, pdu),
        0x10 => write_multi_regs_pdu(state, pdu),
        _ => exception_pdu(fc, 0x01),
    }
}

async fn handle_modbus_client(mut stream: TcpStream, state: Arc<SharedState>) {
    let _ = stream.set_nodelay(true);
    let mut mbap = [0u8; 7];
    let mut pdu_buf = [0u8; 260];

    while !state.stop_flag.load(Ordering::Relaxed) {
        let read_res = match tokio::time::timeout(Duration::from_millis(50), stream.read_exact(&mut mbap)).await {
            Ok(res) => res,
            Err(_) => continue,
        };
        if read_res.is_err() {
            break;
        }

        let tx_id = u16::from_be_bytes([mbap[0], mbap[1]]);
        let proto_id = u16::from_be_bytes([mbap[2], mbap[3]]);
        let length = u16::from_be_bytes([mbap[4], mbap[5]]) as usize;
        let unit_id = mbap[6];

        if proto_id != 0 || length < 2 || length > 256 {
            break;
        }
        let pdu_len = length - 1;
        if stream.read_exact(&mut pdu_buf[..pdu_len]).await.is_err() {
            break;
        }

        state.modbus_requests.fetch_add(1, Ordering::Relaxed);
        let resp_pdu = handle_pdu(&state, &pdu_buf[..pdu_len]);

        let resp_len = (1 + resp_pdu.len()) as u16;
        let mut frame = Vec::with_capacity(7 + resp_pdu.len());
        frame.extend_from_slice(&tx_id.to_be_bytes());
        frame.extend_from_slice(&0u16.to_be_bytes());
        frame.extend_from_slice(&resp_len.to_be_bytes());
        frame.push(unit_id);
        frame.extend_from_slice(&resp_pdu);

        if stream.write_all(&frame).await.is_err() {
            break;
        }
    }
}

async fn run_modbus_server(bind_addr: String, state: Arc<SharedState>) -> Result<(), String> {
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|e| format!("Failed to bind Modbus TCP on {}: {}", bind_addr, e))?;
    eprintln!("[M0] Modbus TCP listening on {}", bind_addr);

    while !state.stop_flag.load(Ordering::Relaxed) {
        match tokio::time::timeout(Duration::from_millis(50), listener.accept()).await {
            Ok(Ok((stream, _addr))) => {
                let st = Arc::clone(&state);
                tokio::spawn(async move {
                    handle_modbus_client(stream, st).await;
                });
            }
            Ok(Err(_)) | Err(_) => continue,
        }
    }
    Ok(())
}

fn run_scan_loop(args: &Args, state: &SharedState) -> JitterHistogram {
    if !args.no_rt {
        if let Err(e) = lock_memory() {
            eprintln!("[M0] WARN: {}", e);
        }
        if let Err(e) = set_realtime_fifo(args.priority) {
            eprintln!("[M0] WARN: {}", e);
        }
        if let Some(cpu_id) = args.cpu {
            if let Err(e) = pin_to_cpu(cpu_id) {
                eprintln!("[M0] WARN: {}", e);
            }
        }
    }

    let period_ns = args.period_ms.saturating_mul(1_000_000).max(1_000_000);
    let end_ns = monotonic_now_ns().saturating_add(args.duration_sec.saturating_mul(1_000_000_000));
    let mut deadline_ns = monotonic_now_ns().saturating_add(period_ns);
    let mut hist = JitterHistogram::new();

    while !state.stop_flag.load(Ordering::Relaxed) {
        sleep_until_ns(deadline_ns);
        let wakeup_ns = monotonic_now_ns();
        let jitter_us = wakeup_ns.saturating_sub(deadline_ns) / 1_000;
        hist.record_wakeup_jitter(jitter_us);

        // Realistic empty-cycle I/O copy across wait-free atomics.
        let coils = state.coils.load(Ordering::Relaxed);
        state.discrete_inputs.store(coils, Ordering::Relaxed);
        for i in 0..REG_COUNT {
            let val = state.holding_regs[i].load(Ordering::Relaxed);
            state.input_regs[i].store(val, Ordering::Relaxed);
        }

        let finish_ns = monotonic_now_ns();
        let exec_us = finish_ns.saturating_sub(wakeup_ns) / 1_000;
        hist.record_exec_us(exec_us);

        deadline_ns = hist.advance_deadline(finish_ns, deadline_ns, period_ns);
        if finish_ns >= end_ns {
            break;
        }
    }

    hist
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let state = Arc::new(SharedState::new());

    let server_state = Arc::clone(&state);
    let bind_addr = args.modbus_bind.clone();
    let server_handle = tokio::spawn(async move {
        if let Err(e) = run_modbus_server(bind_addr, server_state).await {
            eprintln!("[M0] ERROR: {}", e);
        }
    });

    let scan_state = Arc::clone(&state);
    let period_ms = args.period_ms;
    let duration_sec = args.duration_sec;
    let no_rt = args.no_rt;
    let cpu = args.cpu;
    let priority = args.priority;

    let scan_handle = std::thread::spawn(move || {
        let scan_args = Args {
            period_ms,
            duration_sec,
            modbus_bind: String::new(),
            priority,
            cpu,
            no_rt,
            json_out: None,
        };
        let hist = run_scan_loop(&scan_args, &scan_state);
        scan_state.stop_flag.store(true, Ordering::Release);
        hist
    });

    let hist = scan_handle.join().expect("RT scan thread panicked");
    let _ = server_handle.await;

    let p99 = hist.percentile_us(99.0);
    let gate_status = if p99 < 1_000 && hist.max_jitter_us < 3_000 && hist.missed_cycles == 0 {
        "PASS"
    } else {
        "CHECK_PREEMPT_RT"
    };

    let report = M0BenchmarkReport {
        period_ms: args.period_ms,
        duration_sec: args.duration_sec,
        rt_enabled: !args.no_rt,
        cpu_pinned: args.cpu,
        priority: args.priority,
        cycles: hist.total_samples,
        min_jitter_us: hist.min_jitter_or_zero(),
        avg_jitter_us: (hist.avg_jitter_us() * 100.0).round() / 100.0,
        p99_jitter_us: p99,
        max_jitter_us: hist.max_jitter_us,
        max_exec_us: hist.max_exec_us,
        overrun_count: hist.overrun_count,
        missed_cycles: hist.missed_cycles,
        modbus_requests: state.modbus_requests.load(Ordering::Relaxed),
        gate_status,
    };

    let json = serde_json::to_string_pretty(&report).expect("serialize M0 report");
    println!("\n=== Rungline M0 Jitter Report ===");
    println!(
        "cycles={} min={}us avg={:.2}us p99={}us max={}us max_exec={}us overruns={} missed={} modbus_reqs={} gate={}",
        report.cycles,
        report.min_jitter_us,
        report.avg_jitter_us,
        report.p99_jitter_us,
        report.max_jitter_us,
        report.max_exec_us,
        report.overrun_count,
        report.missed_cycles,
        report.modbus_requests,
        report.gate_status
    );
    println!("{}", json);

    if let Some(out_path) = &args.json_out {
        if let Err(e) = std::fs::write(out_path, format!("{}\n", json)) {
            eprintln!("[M0] WARN: failed to write {}: {}", out_path.display(), e);
        }
    }
}
