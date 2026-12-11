//! Wait-free shared memory layer between the RT scan thread, watchdog monitor,
//! and async network tasks. Zero mutexes on the RT scan path.

use serde::Serialize;
use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};

const DIRTY_BIT: u8 = 0x80;
const INDEX_MASK: u8 = 0x03;

/// Wait-free single-producer single-consumer triple buffer.
/// Never blocks either the RT writer or the reader.
pub struct TripleBuffer<T: Copy + Send> {
    slots: [UnsafeCell<T>; 3],
    write_idx: AtomicU8,
    mid: AtomicU8,
    read_idx: AtomicU8,
}

unsafe impl<T: Copy + Send> Send for TripleBuffer<T> {}
unsafe impl<T: Copy + Send> Sync for TripleBuffer<T> {}

impl<T: Copy + Send> TripleBuffer<T> {
    pub fn new(initial: T) -> Self {
        Self {
            slots: [
                UnsafeCell::new(initial),
                UnsafeCell::new(initial),
                UnsafeCell::new(initial),
            ],
            write_idx: AtomicU8::new(0),
            mid: AtomicU8::new(1),
            read_idx: AtomicU8::new(2),
        }
    }

    /// Publishes a new value from the single producer without blocking.
    pub fn write(&self, value: T) {
        let w = self.write_idx.load(Ordering::Relaxed) as usize;
        unsafe {
            *self.slots[w].get() = value;
        }
        let prev = self.mid.swap((w as u8) | DIRTY_BIT, Ordering::AcqRel);
        self.write_idx.store(prev & INDEX_MASK, Ordering::Relaxed);
    }

    /// Reads the latest published value from the single consumer without blocking.
    pub fn read(&self) -> T {
        if (self.mid.load(Ordering::Acquire) & DIRTY_BIT) != 0 {
            let r = self.read_idx.load(Ordering::Relaxed);
            let prev = self.mid.swap(r, Ordering::AcqRel);
            self.read_idx.store(prev & INDEX_MASK, Ordering::Relaxed);
        }
        let r = self.read_idx.load(Ordering::Relaxed) as usize;
        unsafe { *self.slots[r].get() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CpuState {
    Stop = 0,
    Run = 1,
    Estop = 2,
    Error = 3,
}

impl CpuState {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Run,
            2 => Self::Estop,
            3 => Self::Error,
            _ => Self::Stop,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stop => "STOP",
            Self::Run => "RUN",
            Self::Estop => "ESTOP",
            Self::Error => "ERROR",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct TelemetrySnapshot {
    pub cpu_state: u8,
    pub cycle_number: u64,
    pub scan_cycle_ms: u16,
    pub watchdog_ms: u16,
    pub last_exec_us: u64,
    pub max_exec_us: u64,
    pub last_jitter_us: u64,
    pub avg_jitter_us: f64,
    pub p99_jitter_us: u64,
    pub max_jitter_us: u64,
    pub overrun_count: u64,
    pub missed_cycles: u64,
    pub estop_active: bool,
    pub watchdog_fault: bool,
    pub plant_link_alive: bool,
    pub plant_link_lost_count: u64,
    pub pii_digital: [u8; 8],
    pub piq_digital: [u8; 8],
    pub ai_words: [u16; 16],
    pub aq_words: [u16; 16],
    pub has_program: bool,
    pub program_sha256: [u8; 32],
}

impl Default for TelemetrySnapshot {
    fn default() -> Self {
        Self {
            cpu_state: CpuState::Stop as u8,
            cycle_number: 0,
            scan_cycle_ms: 10,
            watchdog_ms: 150,
            last_exec_us: 0,
            max_exec_us: 0,
            last_jitter_us: 0,
            avg_jitter_us: 0.0,
            p99_jitter_us: 0,
            max_jitter_us: 0,
            overrun_count: 0,
            missed_cycles: 0,
            estop_active: false,
            watchdog_fault: false,
            plant_link_alive: false,
            plant_link_lost_count: 0,
            pii_digital: [0; 8],
            piq_digital: [0; 8],
            ai_words: [0; 16],
            aq_words: [0; 16],
            has_program: false,
            program_sha256: [0; 32],
        }
    }
}

pub struct SharedRuntimeState {
    pub modbus_coils: AtomicU64,
    pub gpio_inputs: AtomicU8,
    pub modbus_di: AtomicU64,
    pub modbus_hr: TripleBuffer<[u16; 16]>,
    pub modbus_ir: TripleBuffer<[u16; 16]>,
    pub telemetry_snap: TripleBuffer<TelemetrySnapshot>,
    pub scan_heartbeat_ns: AtomicU64,
    pub watchdog_limit_ms: AtomicU64,
    pub plant_link_timeout_ms: AtomicU64,
    pub cpu_state: AtomicU8,
    pub estop_latched: AtomicBool,
    pub watchdog_fault: AtomicBool,
    pub plant_link_alive: AtomicBool,
    pub last_writer_activity_ns: AtomicU64,
    pub plant_link_lost_count: AtomicU64,
    pub reserved_coil_write_warnings: AtomicU64,
    pub writer_busy_rejections: AtomicU64,
    pub modbus_requests: AtomicU64,
    pub active_modbus_clients: AtomicUsize,
}

impl Default for SharedRuntimeState {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedRuntimeState {
    pub fn new() -> Self {
        Self {
            modbus_coils: AtomicU64::new(0),
            gpio_inputs: AtomicU8::new(0),
            modbus_di: AtomicU64::new(0),
            modbus_hr: TripleBuffer::new([0u16; 16]),
            modbus_ir: TripleBuffer::new([0u16; 16]),
            telemetry_snap: TripleBuffer::new(TelemetrySnapshot::default()),
            scan_heartbeat_ns: AtomicU64::new(0),
            watchdog_limit_ms: AtomicU64::new(150),
            plant_link_timeout_ms: AtomicU64::new(1000),
            cpu_state: AtomicU8::new(CpuState::Stop as u8),
            estop_latched: AtomicBool::new(false),
            watchdog_fault: AtomicBool::new(false),
            plant_link_alive: AtomicBool::new(false),
            last_writer_activity_ns: AtomicU64::new(0),
            plant_link_lost_count: AtomicU64::new(0),
            reserved_coil_write_warnings: AtomicU64::new(0),
            writer_busy_rejections: AtomicU64::new(0),
            modbus_requests: AtomicU64::new(0),
            active_modbus_clients: AtomicUsize::new(0),
        }
    }

    pub fn read_coils_with_gpio(&self) -> u64 {
        (self.modbus_coils.load(Ordering::Acquire) & 0x00FF_FFFF_FFFF_FFFF)
            | ((self.gpio_inputs.load(Ordering::Acquire) as u64) << 56)
    }

    pub fn cpu_state(&self) -> CpuState {
        CpuState::from_u8(self.cpu_state.load(Ordering::Acquire))
    }

    pub fn set_cpu_state(&self, state: CpuState) {
        self.cpu_state.store(state as u8, Ordering::Release);
    }

    pub fn read_di_or_zero(&self) -> u64 {
        if self.cpu_state() != CpuState::Run
            || self.estop_latched.load(Ordering::Acquire)
            || self.watchdog_fault.load(Ordering::Acquire)
        {
            0
        } else {
            self.modbus_di.load(Ordering::Acquire)
        }
    }

    pub fn read_ir_or_zero(&self) -> [u16; 16] {
        if self.cpu_state() != CpuState::Run
            || self.estop_latched.load(Ordering::Acquire)
            || self.watchdog_fault.load(Ordering::Acquire)
        {
            [0u16; 16]
        } else {
            self.modbus_ir.read()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn triple_buffer_never_tears_under_concurrent_updates() {
        let buf = Arc::new(TripleBuffer::new([0u16; 16]));
        let done = Arc::new(AtomicBool::new(false));

        let w_buf = Arc::clone(&buf);
        let w_done = Arc::clone(&done);
        let writer = thread::spawn(move || {
            for seq in 1..=50_000u32 {
                let tag = (seq & 0xFFFF) as u16;
                w_buf.write([tag; 16]);
            }
            w_done.store(true, Ordering::Release);
        });

        let mut last_seen = 0u16;
        let mut reads = 0u64;
        while !done.load(Ordering::Acquire) {
            let snap = buf.read();
            let first = snap[0];
            for &elem in &snap[1..] {
                assert_eq!(elem, first, "Torn read detected in TripleBuffer");
            }
            last_seen = first;
            reads += 1;
        }
        writer.join().unwrap();

        // Final read after writer joins must see the last published value (50000 & 0xFFFF).
        let final_snap = buf.read();
        let expected = (50_000u32 & 0xFFFF) as u16;
        assert_eq!(final_snap, [expected; 16]);
        assert!(reads > 0 || last_seen == expected);
    }
}
