//! Independent high-priority watchdog monitor thread.
//! Detects scan-thread stalls via atomic monotonic heartbeat and forces outputs to safe_state.

use crate::rt_timing::{monotonic_now_ns, set_realtime_fifo};
use crate::shared_mem::{CpuState, SharedRuntimeState};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct WatchdogConfig {
    pub poll_interval_ms: u64,
    pub rt_priority: Option<i32>,
}

impl Default for WatchdogConfig {
    fn default() -> Self {
        Self {
            poll_interval_ms: 5,
            rt_priority: Some(85),
        }
    }
}

pub struct WatchdogHandle {
    stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl WatchdogHandle {
    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for WatchdogHandle {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

pub fn spawn_watchdog_monitor(
    shared: Arc<SharedRuntimeState>,
    cfg: WatchdogConfig,
    on_trip: Arc<dyn Fn() + Send + Sync>,
) -> WatchdogHandle {
    let stop_flag = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop_flag);
    let poll_dur = Duration::from_millis(cfg.poll_interval_ms.max(1));

    let handle = thread::spawn(move || {
        if let Some(prio) = cfg.rt_priority {
            if let Err(e) = set_realtime_fifo(prio) {
                eprintln!("[watchdog] WARN: {}", e);
            }
        }

        while !thread_stop.load(Ordering::Acquire) {
            if shared.cpu_state() == CpuState::Run {
                let heartbeat = shared.scan_heartbeat_ns.load(Ordering::Acquire);
                if heartbeat != 0 {
                    let limit_ns = shared
                        .watchdog_limit_ms
                        .load(Ordering::Acquire)
                        .saturating_mul(1_000_000);
                    let elapsed_ns = monotonic_now_ns().saturating_sub(heartbeat);
                    if elapsed_ns > limit_ns {
                        shared.watchdog_fault.store(true, Ordering::Release);
                        shared.set_cpu_state(CpuState::Error);
                        shared.modbus_di.store(0, Ordering::Release);
                        on_trip();
                    }
                }
            }
            thread::sleep(poll_dur);
        }
    });

    WatchdogHandle {
        stop_flag,
        handle: Some(handle),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_trips_when_scan_heartbeat_stalls() {
        let shared = Arc::new(SharedRuntimeState::new());
        shared.watchdog_limit_ms.store(30, Ordering::Release);
        shared.modbus_di.store(0xDEAD_BEEF, Ordering::Release);
        shared.modbus_ir.write([1234; 16]);
        shared
            .scan_heartbeat_ns
            .store(monotonic_now_ns(), Ordering::Release);
        shared.set_cpu_state(CpuState::Run);

        let tripped = Arc::new(AtomicBool::new(false));
        let trip_flag = Arc::clone(&tripped);
        let wd = spawn_watchdog_monitor(
            Arc::clone(&shared),
            WatchdogConfig {
                poll_interval_ms: 5,
                rt_priority: None,
            },
            Arc::new(move || {
                trip_flag.store(true, Ordering::Release);
            }),
        );

        let deadline = std::time::Instant::now() + Duration::from_millis(250);
        while !tripped.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }

        wd.stop();
        assert!(tripped.load(Ordering::Acquire), "Watchdog did not fire");
        assert!(shared.watchdog_fault.load(Ordering::Acquire));
        assert_eq!(shared.cpu_state(), CpuState::Error);
        assert_eq!(shared.modbus_di.load(Ordering::Acquire), 0);
        assert_eq!(shared.read_di_or_zero(), 0);
        assert_eq!(shared.read_ir_or_zero(), [0u16; 16]);
    }
}
