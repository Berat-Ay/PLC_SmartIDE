//! Deterministic real-time scan-cycle timing primitives and zero-allocation
//! cumulative microsecond jitter histogram.

pub const HIST_BUCKETS: usize = 500;
pub const BUCKET_WIDTH_US: usize = 10;
pub const HIST_MAX_US: u64 = (HIST_BUCKETS * BUCKET_WIDTH_US) as u64;

/// Fixed-size, zero-allocation cumulative jitter histogram covering 0..5000 µs
/// at 10 µs resolution plus an overflow bucket for >= 5000 µs.
#[derive(Debug, Clone)]
pub struct JitterHistogram {
    buckets: [u32; HIST_BUCKETS],
    overflow: u32,
    pub total_samples: u64,
    pub min_jitter_us: u64,
    pub max_jitter_us: u64,
    pub sum_jitter_us: u64,
    pub max_exec_us: u64,
    pub overrun_count: u64,
    pub missed_cycles: u64,
}

impl Default for JitterHistogram {
    fn default() -> Self {
        Self::new()
    }
}

impl JitterHistogram {
    pub fn new() -> Self {
        Self {
            buckets: [0; HIST_BUCKETS],
            overflow: 0,
            total_samples: 0,
            min_jitter_us: u64::MAX,
            max_jitter_us: 0,
            sum_jitter_us: 0,
            max_exec_us: 0,
            overrun_count: 0,
            missed_cycles: 0,
        }
    }

    pub fn record_wakeup_jitter(&mut self, jitter_us: u64) {
        let idx = (jitter_us as usize) / BUCKET_WIDTH_US;
        if idx < HIST_BUCKETS {
            self.buckets[idx] = self.buckets[idx].saturating_add(1);
        } else {
            self.overflow = self.overflow.saturating_add(1);
        }
        self.total_samples = self.total_samples.saturating_add(1);
        if jitter_us < self.min_jitter_us {
            self.min_jitter_us = jitter_us;
        }
        if jitter_us > self.max_jitter_us {
            self.max_jitter_us = jitter_us;
        }
        self.sum_jitter_us = self.sum_jitter_us.saturating_add(jitter_us);
    }

    pub fn record_exec_us(&mut self, exec_us: u64) {
        if exec_us > self.max_exec_us {
            self.max_exec_us = exec_us;
        }
    }

    /// Advances the scan-cycle deadline after a cycle finishes at `finish_ns`.
    ///
    /// - If `finish_ns <= current_deadline_ns + period_ns`, returns `next_deadline` normally.
    /// - Otherwise records an overrun, skips missed periods without burst catch-up,
    ///   and aligns the returned deadline to the next future period boundary.
    pub fn advance_deadline(
        &mut self,
        finish_ns: u64,
        current_deadline_ns: u64,
        period_ns: u64,
    ) -> u64 {
        let next_deadline = current_deadline_ns.saturating_add(period_ns);
        if finish_ns <= next_deadline || period_ns == 0 {
            return next_deadline;
        }

        self.overrun_count = self.overrun_count.saturating_add(1);
        let skipped = ((finish_ns - next_deadline) / period_ns).saturating_add(1);
        self.missed_cycles = self.missed_cycles.saturating_add(skipped);
        next_deadline.saturating_add(skipped.saturating_mul(period_ns))
    }

    /// Computes cumulative percentile (e.g., 99.0 for p99) over all recorded samples.
    /// Returns the bucket upper bound in microseconds, or `HIST_MAX_US` (5000) for overflow.
    pub fn percentile_us(&self, pct: f64) -> u64 {
        if self.total_samples == 0 {
            return 0;
        }
        let clamped_pct = pct.clamp(0.0, 100.0);
        let target = ((self.total_samples as f64) * (clamped_pct / 100.0))
            .ceil()
            .max(1.0) as u64;
        let target = target.min(self.total_samples);

        let mut cumulative: u64 = 0;
        for (i, &count) in self.buckets.iter().enumerate() {
            cumulative = cumulative.saturating_add(count as u64);
            if cumulative >= target {
                return ((i + 1) * BUCKET_WIDTH_US) as u64;
            }
        }
        HIST_MAX_US
    }

    pub fn avg_jitter_us(&self) -> f64 {
        if self.total_samples == 0 {
            0.0
        } else {
            (self.sum_jitter_us as f64) / (self.total_samples as f64)
        }
    }

    pub fn min_jitter_or_zero(&self) -> u64 {
        if self.total_samples == 0 {
            0
        } else {
            self.min_jitter_us
        }
    }
}

#[cfg(target_os = "linux")]
pub fn monotonic_now_ns() -> u64 {
    let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    if rc != 0 {
        return 0;
    }
    (ts.tv_sec as u64)
        .saturating_mul(1_000_000_000)
        .saturating_add(ts.tv_nsec as u64)
}

#[cfg(target_os = "linux")]
pub fn sleep_until_ns(target_ns: u64) {
    let ts = libc::timespec {
        tv_sec: (target_ns / 1_000_000_000) as libc::time_t,
        tv_nsec: (target_ns % 1_000_000_000) as libc::c_long,
    };
    loop {
        let rc = unsafe {
            libc::clock_nanosleep(
                libc::CLOCK_MONOTONIC,
                libc::TIMER_ABSTIME,
                &ts,
                std::ptr::null_mut(),
            )
        };
        if rc == 0 || rc != libc::EINTR {
            break;
        }
    }
}

#[cfg(target_os = "linux")]
pub fn lock_memory() -> Result<(), String> {
    let rc = unsafe { libc::mlockall(libc::MCL_CURRENT | libc::MCL_FUTURE) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("mlockall failed: {}", std::io::Error::last_os_error()))
    }
}

#[cfg(target_os = "linux")]
pub fn set_realtime_fifo(priority: i32) -> Result<(), String> {
    let param = libc::sched_param {
        sched_priority: priority,
    };
    let rc = unsafe { libc::sched_setscheduler(0, libc::SCHED_FIFO, &param) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!(
            "sched_setscheduler(SCHED_FIFO, {}) failed: {}",
            priority,
            std::io::Error::last_os_error()
        ))
    }
}

#[cfg(target_os = "linux")]
pub fn pin_to_cpu(cpu_id: usize) -> Result<(), String> {
    unsafe {
        let mut set: libc::cpu_set_t = std::mem::zeroed();
        libc::CPU_ZERO(&mut set);
        libc::CPU_SET(cpu_id, &mut set);
        let rc = libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &set);
        if rc == 0 {
            Ok(())
        } else {
            Err(format!(
                "sched_setaffinity(cpu={}) failed: {}",
                cpu_id,
                std::io::Error::last_os_error()
            ))
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod portable {
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    static START: OnceLock<Instant> = OnceLock::new();

    fn base() -> Instant {
        *START.get_or_init(Instant::now)
    }

    pub fn monotonic_now_ns() -> u64 {
        base().elapsed().as_nanos() as u64
    }

    pub fn sleep_until_ns(target_ns: u64) {
        let now = monotonic_now_ns();
        if target_ns > now {
            std::thread::sleep(Duration::from_nanos(target_ns - now));
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn monotonic_now_ns() -> u64 {
    portable::monotonic_now_ns()
}

#[cfg(not(target_os = "linux"))]
pub fn sleep_until_ns(target_ns: u64) {
    portable::sleep_until_ns(target_ns)
}

#[cfg(not(target_os = "linux"))]
pub fn lock_memory() -> Result<(), String> {
    Err("mlockall is only supported on Linux".to_string())
}

#[cfg(not(target_os = "linux"))]
pub fn set_realtime_fifo(_priority: i32) -> Result<(), String> {
    Err("SCHED_FIFO is only supported on Linux".to_string())
}

#[cfg(not(target_os = "linux"))]
pub fn pin_to_cpu(_cpu_id: usize) -> Result<(), String> {
    Err("sched_setaffinity is only supported on Linux".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_wakeup_without_overrun() {
        let mut hist = JitterHistogram::new();
        let period_ns = 10_000_000;
        let current_deadline = 100_000_000;
        // Woke up 50 us late, finished 100 us later (well before 110 ms).
        hist.record_wakeup_jitter(50);
        let finish_ns = current_deadline + 150_000;
        let next = hist.advance_deadline(finish_ns, current_deadline, period_ns);

        assert_eq!(next, current_deadline + period_ns);
        assert_eq!(hist.overrun_count, 0);
        assert_eq!(hist.missed_cycles, 0);
        assert_eq!(hist.max_jitter_us, 50);
    }

    #[test]
    fn single_overrun_skips_one_period_no_burst_catchup() {
        let mut hist = JitterHistogram::new();
        let period_ns = 10_000_000;
        let current_deadline = 100_000_000;
        let next_deadline = current_deadline + period_ns;
        let finish_ns = next_deadline + 2_000_000; // +2 ms past next_deadline

        let aligned = hist.advance_deadline(finish_ns, current_deadline, period_ns);

        assert_eq!(hist.overrun_count, 1);
        assert_eq!(hist.missed_cycles, 1);
        assert_eq!(aligned, current_deadline + 2 * period_ns);
    }

    #[test]
    fn multi_period_stall_advances_forward_to_future_boundary() {
        let mut hist = JitterHistogram::new();
        let period_ns = 10_000_000;
        let current_deadline = 100_000_000;
        let next_deadline = current_deadline + period_ns;
        let finish_ns = next_deadline + 25_000_000; // +25 ms past next_deadline

        let aligned = hist.advance_deadline(finish_ns, current_deadline, period_ns);

        assert_eq!(hist.overrun_count, 1);
        assert_eq!(hist.missed_cycles, 3);
        assert_eq!(aligned, current_deadline + 4 * period_ns);
        assert!(aligned > finish_ns);
    }

    #[test]
    fn cumulative_p99_over_60000_samples_and_overflow() {
        let mut hist = JitterHistogram::new();
        for _ in 0..59_350 {
            hist.record_wakeup_jitter(120);
        }
        for _ in 0..650 {
            hist.record_wakeup_jitter(850);
        }

        assert_eq!(hist.total_samples, 60_000);
        assert_eq!(hist.percentile_us(99.0), 860);

        // Overflow handling: push 1000 samples >= 5000 us so p99 falls in overflow
        let mut overflow_hist = JitterHistogram::new();
        for _ in 0..900 {
            overflow_hist.record_wakeup_jitter(100);
        }
        for _ in 0..100 {
            overflow_hist.record_wakeup_jitter(7_500);
        }
        assert_eq!(overflow_hist.percentile_us(99.0), HIST_MAX_US);
    }
}
