//! Deterministic real-time scan-cycle thread and lock-free fast-path command mailbox.

use crate::gpio::{GpioDriver, StatusLeds};
use crate::rt_timing::{
    lock_memory, monotonic_now_ns, pin_to_cpu, set_realtime_fifo, sleep_until_ns, JitterHistogram,
};
use crate::shared_mem::{CpuState, SharedRuntimeState, TelemetrySnapshot};
use crate::vm::bytecode::VerifiedProgram;
use crate::vm::engine::{PlcVm, PreparedProgram};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

pub enum ScanCommand {
    Deploy(PreparedProgram),
    Run,
    Stop,
    AckFault,
    ResetMemory,
}

#[derive(Debug)]
pub enum CommandOutcome {
    Ok {
        cpu_state: CpuState,
        dropped_program: Option<PreparedProgram>,
    },
    Conflict(String),
}

struct Mailbox {
    cmd_pending: AtomicBool,
    slot: Mutex<Option<(ScanCommand, oneshot::Sender<CommandOutcome>)>>,
}

#[derive(Clone)]
pub struct ScanController {
    mailbox: Arc<Mailbox>,
    send_gate: Arc<AsyncMutex<()>>,
}

impl ScanController {
    pub async fn send_command(&self, cmd: ScanCommand) -> Result<CommandOutcome, String> {
        let _gate = self.send_gate.lock().await;
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.mailbox.slot.lock().unwrap();
            *guard = Some((cmd, tx));
            self.mailbox.cmd_pending.store(true, Ordering::Release);
        }
        rx.await
            .map_err(|_| "Scan thread stopped before answering command".to_string())
    }
}

#[derive(Debug, Clone)]
pub struct ScanConfig {
    pub rt_enabled: bool,
    pub priority: i32,
    pub cpu: Option<usize>,
    pub default_period_ms: u64,
}

impl Default for ScanConfig {
    fn default() -> Self {
        Self {
            rt_enabled: true,
            priority: 80,
            cpu: Some(3),
            default_period_ms: 10,
        }
    }
}

pub struct ScanHandle {
    stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl ScanHandle {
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

impl Drop for ScanHandle {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

fn read_words_be(buf: &[u8]) -> [u16; 16] {
    let mut out = [0u16; 16];
    for i in 0..16 {
        let base = i * 2;
        out[i] = u16::from_be_bytes([buf[base], buf[base + 1]]);
    }
    out
}

fn build_snapshot(
    shared: &SharedRuntimeState,
    vm: &PlcVm,
    hist: &JitterHistogram,
    cycle_number: u64,
    scan_cycle_ms: u16,
    watchdog_ms: u16,
    last_exec_us: u64,
    last_jitter_us: u64,
    program_sha256: [u8; 32],
) -> TelemetrySnapshot {
    let mut pii_digital = [0u8; 8];
    pii_digital.copy_from_slice(&vm.pii[0..8]);
    let mut piq_digital = [0u8; 8];
    piq_digital.copy_from_slice(&vm.piq[0..8]);

    TelemetrySnapshot {
        cpu_state: shared.cpu_state.load(Ordering::Acquire),
        cycle_number,
        scan_cycle_ms,
        watchdog_ms,
        last_exec_us,
        max_exec_us: hist.max_exec_us,
        last_jitter_us,
        avg_jitter_us: (hist.avg_jitter_us() * 100.0).round() / 100.0,
        p99_jitter_us: hist.percentile_us(99.0),
        max_jitter_us: hist.max_jitter_us,
        overrun_count: hist.overrun_count,
        missed_cycles: hist.missed_cycles,
        estop_active: shared.estop_latched.load(Ordering::Acquire),
        watchdog_fault: shared.watchdog_fault.load(Ordering::Acquire),
        plant_link_alive: shared.plant_link_alive.load(Ordering::Acquire),
        plant_link_lost_count: shared.plant_link_lost_count.load(Ordering::Acquire),
        pii_digital,
        piq_digital,
        ai_words: read_words_be(&vm.pii[64..96]),
        aq_words: read_words_be(&vm.piq[64..96]),
        has_program: vm.has_program(),
        program_sha256,
    }
}

fn zero_all_outputs(
    vm: &mut PlcVm,
    shared: &SharedRuntimeState,
    gpio: &Arc<dyn GpioDriver>,
    fault_led: bool,
) {
    vm.zero_outputs();
    shared.modbus_di.store(0, Ordering::Release);
    shared.modbus_ir.write([0u16; 16]);
    gpio.force_safe_state(fault_led);
}

fn accumulate_dt_ms(prev_run_wakeup_ns: Option<u64>, wakeup_ns: u64, timer_rem_ns: &mut u64) -> u64 {
    match prev_run_wakeup_ns {
        Some(p) => {
            let elapsed_ns = wakeup_ns.saturating_sub(p).saturating_add(*timer_rem_ns);
            *timer_rem_ns = elapsed_ns % 1_000_000;
            elapsed_ns / 1_000_000
        }
        None => {
            *timer_rem_ns = 0;
            0
        }
    }
}

pub fn spawn_scan_thread(
    shared: Arc<SharedRuntimeState>,
    gpio: Arc<dyn GpioDriver>,
    initial_program: Option<VerifiedProgram>,
    cfg: ScanConfig,
) -> (ScanController, ScanHandle) {
    let mailbox = Arc::new(Mailbox {
        cmd_pending: AtomicBool::new(false),
        slot: Mutex::new(None),
    });
    let controller = ScanController {
        mailbox: Arc::clone(&mailbox),
        send_gate: Arc::new(AsyncMutex::new(())),
    };
    let stop_flag = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop_flag);

    let initial_prepared = initial_program.map(PreparedProgram::from_verified);

    let handle = thread::spawn(move || {
        if cfg.rt_enabled {
            if let Err(e) = lock_memory() {
                eprintln!("[scan] WARN: {}", e);
            }
            if let Err(e) = set_realtime_fifo(cfg.priority) {
                eprintln!("[scan] WARN: {}", e);
            }
            if let Some(cpu_id) = cfg.cpu {
                if let Err(e) = pin_to_cpu(cpu_id) {
                    eprintln!("[scan] WARN: {}", e);
                }
            }
        }

        let mut vm = PlcVm::new();
        let mut scan_cycle_ms: u16 = cfg.default_period_ms.clamp(5, 100) as u16;
        let mut watchdog_ms: u16 = 150;
        let mut program_sha256 = [0u8; 32];

        if let Some(prepared) = initial_prepared {
            scan_cycle_ms = prepared.program.header.scan_cycle_ms;
            watchdog_ms = prepared.program.header.watchdog_ms;
            program_sha256 = prepared.program.header.sha256;
            shared
                .watchdog_limit_ms
                .store(watchdog_ms as u64, Ordering::Release);
            let _ = vm.swap_prepared(prepared);
        }

        // Cold startup always begins safely in STOP mode (no fault LED).
        shared.set_cpu_state(CpuState::Stop);
        gpio.force_safe_state(false);

        let mut period_ns = (scan_cycle_ms as u64).saturating_mul(1_000_000);
        let mut hist = JitterHistogram::new();
        let mut cycle_number: u64 = 0;
        let mut prev_run_wakeup_ns: Option<u64> = None;
        let mut timer_rem_ns: u64 = 0;
        let mut realign_deadline = false;

        let init_snap = build_snapshot(
            &shared,
            &vm,
            &hist,
            cycle_number,
            scan_cycle_ms,
            watchdog_ms,
            0,
            0,
            program_sha256,
        );
        shared.telemetry_snap.write(init_snap);

        let mut deadline_ns = monotonic_now_ns().saturating_add(period_ns);

        while !thread_stop.load(Ordering::Acquire) {
            sleep_until_ns(deadline_ns);
            let wakeup_ns = monotonic_now_ns();
            let jitter_us = if realign_deadline {
                0
            } else {
                let j = wakeup_ns.saturating_sub(deadline_ns) / 1_000;
                hist.record_wakeup_jitter(j);
                j
            };

            // Fast-path: single atomic Acquire load in normal operation (zero mutexes).
            if mailbox.cmd_pending.load(Ordering::Acquire) {
                let pending_item = {
                    let mut guard = mailbox.slot.lock().unwrap();
                    mailbox.cmd_pending.store(false, Ordering::Release);
                    guard.take()
                };
                if let Some((cmd, tx)) = pending_item {
                    let outcome = match cmd {
                        ScanCommand::Deploy(prepared) => {
                            prev_run_wakeup_ns = None;
                            timer_rem_ns = 0;
                            realign_deadline = true;

                            scan_cycle_ms = prepared.program.header.scan_cycle_ms;
                            watchdog_ms = prepared.program.header.watchdog_ms;
                            program_sha256 = prepared.program.header.sha256;
                            period_ns = (scan_cycle_ms as u64).saturating_mul(1_000_000);
                            shared
                                .watchdog_limit_ms
                                .store(watchdog_ms as u64, Ordering::Release);

                            let old_program = vm.swap_prepared(prepared);
                            cycle_number = 0;
                            hist = JitterHistogram::new();

                            let has_fault = shared.estop_latched.load(Ordering::Acquire)
                                || shared.watchdog_fault.load(Ordering::Acquire);
                            zero_all_outputs(&mut vm, &shared, &gpio, has_fault);

                            let next_state = if shared.estop_latched.load(Ordering::Acquire) {
                                CpuState::Estop
                            } else if shared.watchdog_fault.load(Ordering::Acquire) {
                                CpuState::Error
                            } else {
                                CpuState::Stop
                            };
                            shared.set_cpu_state(next_state);
                            CommandOutcome::Ok {
                                cpu_state: next_state,
                                dropped_program: old_program,
                            }
                        }
                        ScanCommand::Run => {
                            if !vm.has_program() {
                                CommandOutcome::Conflict("No program loaded".to_string())
                            } else if gpio.read_estop_pressed()
                                || shared.estop_latched.load(Ordering::Acquire)
                                || shared.watchdog_fault.load(Ordering::Acquire)
                            {
                                CommandOutcome::Conflict(
                                    "Fault/E-Stop active; release E-Stop and call ack-fault first"
                                        .to_string(),
                                )
                            } else {
                                prev_run_wakeup_ns = None;
                                timer_rem_ns = 0;
                                realign_deadline = true;
                                hist = JitterHistogram::new();
                                shared
                                    .scan_heartbeat_ns
                                    .store(monotonic_now_ns(), Ordering::Release);
                                shared.set_cpu_state(CpuState::Run);
                                CommandOutcome::Ok {
                                    cpu_state: CpuState::Run,
                                    dropped_program: None,
                                }
                            }
                        }
                        ScanCommand::Stop => {
                            prev_run_wakeup_ns = None;
                            timer_rem_ns = 0;
                            let has_fault = shared.estop_latched.load(Ordering::Acquire)
                                || shared.watchdog_fault.load(Ordering::Acquire);
                            zero_all_outputs(&mut vm, &shared, &gpio, has_fault);
                            let next_state = if shared.estop_latched.load(Ordering::Acquire) {
                                CpuState::Estop
                            } else if shared.watchdog_fault.load(Ordering::Acquire) {
                                CpuState::Error
                            } else {
                                CpuState::Stop
                            };
                            shared.set_cpu_state(next_state);
                            CommandOutcome::Ok {
                                cpu_state: next_state,
                                dropped_program: None,
                            }
                        }
                        ScanCommand::AckFault => {
                            if gpio.read_estop_pressed() {
                                CommandOutcome::Conflict(
                                    "Physical E-Stop is still active".to_string(),
                                )
                            } else {
                                prev_run_wakeup_ns = None;
                                timer_rem_ns = 0;
                                shared.estop_latched.store(false, Ordering::Release);
                                shared.watchdog_fault.store(false, Ordering::Release);
                                shared.set_cpu_state(CpuState::Stop);
                                gpio.force_safe_state(false);
                                CommandOutcome::Ok {
                                    cpu_state: CpuState::Stop,
                                    dropped_program: None,
                                }
                            }
                        }
                        ScanCommand::ResetMemory => {
                            if shared.cpu_state() != CpuState::Stop {
                                CommandOutcome::Conflict(
                                    "reset-memory is only allowed in STOP mode".to_string(),
                                )
                            } else {
                                prev_run_wakeup_ns = None;
                                timer_rem_ns = 0;
                                vm.reset_memory();
                                cycle_number = 0;
                                CommandOutcome::Ok {
                                    cpu_state: CpuState::Stop,
                                    dropped_program: None,
                                }
                            }
                        }
                    };
                    let snap = build_snapshot(
                        &shared,
                        &vm,
                        &hist,
                        cycle_number,
                        scan_cycle_ms,
                        watchdog_ms,
                        0,
                        jitter_us,
                        program_sha256,
                    );
                    shared.telemetry_snap.write(snap);
                    let _ = tx.send(outcome);
                }
            }

            // 2. Physical GPIO inputs (%I7.0..%I7.7) and hardware E-Stop poll.
            let gpio_in = gpio.read_inputs();
            shared.gpio_inputs.store(gpio_in, Ordering::Release);
            vm.pii[7] = gpio_in;
            if gpio.read_estop_pressed() {
                shared.estop_latched.store(true, Ordering::Release);
                shared.set_cpu_state(CpuState::Estop);
            }

            // 3. Copy Modbus plant inputs into vm.pii (or zero on plant link lost).
            let plant_alive = shared.plant_link_alive.load(Ordering::Acquire);
            if plant_alive {
                let coils = shared.modbus_coils.load(Ordering::Acquire);
                let coil_bytes = coils.to_le_bytes();
                vm.pii[0..7].copy_from_slice(&coil_bytes[0..7]);
                let hrs = shared.modbus_hr.read();
                for (idx, &w) in hrs.iter().enumerate() {
                    let be = w.to_be_bytes();
                    vm.pii[64 + idx * 2] = be[0];
                    vm.pii[64 + idx * 2 + 1] = be[1];
                }
            } else {
                vm.pii[0..7].fill(0);
                vm.pii[64..96].fill(0);
            }

            // 4. Execute OB1 cycle if RUN and no fault/E-Stop latched.
            let state = shared.cpu_state();
            let estop = shared.estop_latched.load(Ordering::Acquire);
            let wd_fault = shared.watchdog_fault.load(Ordering::Acquire);

            if state == CpuState::Run && !estop && !wd_fault {
                let dt_ms = accumulate_dt_ms(prev_run_wakeup_ns, wakeup_ns, &mut timer_rem_ns);
                prev_run_wakeup_ns = Some(wakeup_ns);
                cycle_number = cycle_number.saturating_add(1);

                match vm.execute_cycle(dt_ms) {
                    Ok(()) => {
                        // Inline single-threshold watchdog check before publishing outputs.
                        let exec_ns = monotonic_now_ns().saturating_sub(wakeup_ns);
                        let wd_limit_ns = shared
                            .watchdog_limit_ms
                            .load(Ordering::Acquire)
                            .saturating_mul(1_000_000);
                        if exec_ns > wd_limit_ns {
                            shared.watchdog_fault.store(true, Ordering::Release);
                            shared.set_cpu_state(CpuState::Error);
                        }

                        // Guard against concurrent watchdog/E-Stop fault triggered mid-cycle.
                        if shared.estop_latched.load(Ordering::Acquire)
                            || shared.watchdog_fault.load(Ordering::Acquire)
                            || shared.cpu_state() != CpuState::Run
                        {
                            prev_run_wakeup_ns = None;
                            timer_rem_ns = 0;
                            zero_all_outputs(&mut vm, &shared, &gpio, true);
                        } else {
                            let mut di_bytes = [0u8; 8];
                            di_bytes.copy_from_slice(&vm.piq[0..8]);
                            shared
                                .modbus_di
                                .store(u64::from_le_bytes(di_bytes), Ordering::Release);
                            shared.modbus_ir.write(read_words_be(&vm.piq[64..96]));

                            if !gpio.write_outputs_guarded(
                                vm.piq[7],
                                StatusLeds {
                                    run: true,
                                    fault: false,
                                    plant_link: plant_alive,
                                },
                                &shared.estop_latched,
                                &shared.watchdog_fault,
                            ) {
                                prev_run_wakeup_ns = None;
                                timer_rem_ns = 0;
                                zero_all_outputs(&mut vm, &shared, &gpio, true);
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("[scan] VM error: {}", e);
                        prev_run_wakeup_ns = None;
                        timer_rem_ns = 0;
                        shared.set_cpu_state(CpuState::Error);
                        zero_all_outputs(&mut vm, &shared, &gpio, true);
                    }
                }
            } else {
                prev_run_wakeup_ns = None;
                timer_rem_ns = 0;
                let has_fault = estop || wd_fault || state == CpuState::Error;
                vm.zero_outputs();
                shared.modbus_di.store(0, Ordering::Release);
                shared.modbus_ir.write([0u16; 16]);
                if has_fault {
                    gpio.force_safe_state(true);
                } else if !gpio.write_outputs_guarded(
                    0,
                    StatusLeds {
                        run: false,
                        fault: false,
                        plant_link: plant_alive,
                    },
                    &shared.estop_latched,
                    &shared.watchdog_fault,
                ) {
                    gpio.force_safe_state(true);
                }
            }

            let finish_ns = monotonic_now_ns();
            if shared.cpu_state() == CpuState::Run
                && !shared.watchdog_fault.load(Ordering::Acquire)
                && !shared.estop_latched.load(Ordering::Acquire)
            {
                shared
                    .scan_heartbeat_ns
                    .store(finish_ns, Ordering::Release);
            }

            let exec_us = finish_ns.saturating_sub(wakeup_ns) / 1_000;
            hist.record_exec_us(exec_us);

            let snap = build_snapshot(
                &shared,
                &vm,
                &hist,
                cycle_number,
                scan_cycle_ms,
                watchdog_ms,
                exec_us,
                jitter_us,
                program_sha256,
            );
            shared.telemetry_snap.write(snap);

            if realign_deadline {
                realign_deadline = false;
                deadline_ns = finish_ns.saturating_add(period_ns);
            } else {
                deadline_ns = hist.advance_deadline(finish_ns, deadline_ns, period_ns);
            }
        }

        gpio.force_safe_state(false);
    });

    (
        controller,
        ScanHandle {
            stop_flag,
            handle: Some(handle),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpio::MockGpioDriver;
    use crate::vm::verifier::verify_rbc;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde::Deserialize;
    use std::path::PathBuf;
    use std::time::Duration;

    #[derive(Deserialize)]
    struct GoldenVec {
        rbc_base64: String,
    }

    fn load_golden(name: &str) -> VerifiedProgram {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("golden_vectors")
            .join(name);
        let raw = std::fs::read_to_string(p).unwrap();
        let v: GoldenVec = serde_json::from_str(&raw).unwrap();
        let bytes = STANDARD.decode(v.rbc_base64.trim()).unwrap();
        verify_rbc(&bytes).unwrap()
    }

    #[tokio::test]
    async fn stop_and_deploy_keep_fault_led_off_and_stop_wait_run_does_not_trip_timer() {
        let shared = Arc::new(SharedRuntimeState::new());
        let gpio = Arc::new(MockGpioDriver::new());
        let gpio_dyn: Arc<dyn GpioDriver> = gpio.clone();

        let (ctrl, handle) = spawn_scan_thread(
            Arc::clone(&shared),
            gpio_dyn,
            None,
            ScanConfig {
                rt_enabled: false,
                priority: 80,
                cpu: None,
                default_period_ms: 10,
            },
        );

        // Cold startup -> STOP, fault LED must be false
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(!gpio.last_leds().fault);

        // Deploy 02_iec_timers.json (T1 = TON 100ms on %I0.0 -> %Q0.0)
        let prog = load_golden("02_iec_timers.json");
        let res = ctrl
            .send_command(ScanCommand::Deploy(PreparedProgram::from_verified(prog)))
            .await
            .unwrap();
        assert!(matches!(
            res,
            CommandOutcome::Ok {
                cpu_state: CpuState::Stop,
                ..
            }
        ));
        assert!(!gpio.last_leds().fault);

        // Drive %I0.0 = true via plant link, run for ~35ms (< 100ms)
        shared.plant_link_alive.store(true, Ordering::Release);
        shared.modbus_coils.store(0x01, Ordering::Release);
        let _ = ctrl.send_command(ScanCommand::Run).await.unwrap();
        tokio::time::sleep(Duration::from_millis(35)).await;
        assert_eq!(shared.read_di_or_zero() & 0x01, 0);

        // STOP for 130ms (> 100ms PT!), then resume RUN
        let _ = ctrl.send_command(ScanCommand::Stop).await.unwrap();
        assert!(!gpio.last_leds().fault);
        tokio::time::sleep(Duration::from_millis(130)).await;

        let _ = ctrl.send_command(ScanCommand::Run).await.unwrap();
        // Immediately after resume (15ms < remaining ~65ms), T1.Q must still be false!
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert_eq!(shared.read_di_or_zero() & 0x01, 0);

        handle.stop();
    }

    #[test]
    fn timer_rem_ns_eliminates_sub_ms_jitter_drift() {
        let mut prev: Option<u64> = None;
        let mut rem_ns: u64 = 0;

        // First cycle in RUN starts with dt_ms = 0 and clears remainder.
        let w0 = 20_000;
        assert_eq!(accumulate_dt_ms(prev, w0, &mut rem_ns), 0);
        assert_eq!(rem_ns, 0);
        prev = Some(w0);

        let mut total_ms = 0u64;
        for n in 1..=1000u64 {
            let jitter = if n % 2 == 0 { 20_000 } else { 10_000 };
            let wakeup = n * 10_000_000 + jitter;
            total_ms += accumulate_dt_ms(prev, wakeup, &mut rem_ns);
            prev = Some(wakeup);
        }

        // Without timer_rem_ns this would be ~9500 ms (5% drift). With it: ~10000 ms.
        assert!(
            (9_999..=10_000).contains(&total_ms),
            "expected ~10000 ms, got {} ms",
            total_ms
        );

        // Transition out of RUN clears remainder.
        rem_ns = 750_000;
        assert_eq!(accumulate_dt_ms(None, 5_000_000, &mut rem_ns), 0);
        assert_eq!(rem_ns, 0);
    }
}
