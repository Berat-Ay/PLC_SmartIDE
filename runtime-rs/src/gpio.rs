//! Physical GPIO driver (`gpiocdev` on Linux) and `--no-gpio` mock backend.
//!
//! Safety architecture:
//! - Linux `/dev/gpiochip*` rejects duplicate requests for the same line (`EBUSY`),
//!   so all output lines on each chip share one `gpiocdev::Request`.
//! - That shared output handle is wrapped in `RtPrioMutex` (`PTHREAD_PRIO_INHERIT`
//!   on Linux) and is ONLY touched by RT threads (`scan`, `watchdog`, `estop_edge`)
//!   plus startup/shutdown/panic hooks — Tokio network tasks never acquire it.
//! - Every normal output write goes through `write_outputs_guarded`, which re-checks
//!   `estop_latched || watchdog_fault` *inside* the lock so a preempted scan thread
//!   can never overwrite `safe_state` with stale active outputs.

#[cfg(target_os = "linux")]
use crate::rt_timing::{monotonic_now_ns, set_realtime_fifo};
#[cfg(target_os = "linux")]
use crate::shared_mem::{CpuState, SharedRuntimeState};
use serde::Deserialize;
#[cfg(target_os = "linux")]
use std::cell::UnsafeCell;
#[cfg(target_os = "linux")]
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::ops::{Deref, DerefMut};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
#[cfg(target_os = "linux")]
use std::sync::Arc;
#[cfg(not(target_os = "linux"))]
use std::sync::{Mutex, MutexGuard};
#[cfg(target_os = "linux")]
use std::thread::{self, JoinHandle};
#[cfg(target_os = "linux")]
use std::time::Duration;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StatusLeds {
    pub run: bool,
    pub fault: bool,
    pub plant_link: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum GpioBias {
    PullUp,
    PullDown,
    #[default]
    Disable,
}

fn default_consumer() -> String {
    "rungline-plc".to_string()
}

fn default_true() -> bool {
    true
}

fn default_estop_bias() -> GpioBias {
    GpioBias::PullDown
}

fn default_estop_debounce_ms() -> u64 {
    10
}

#[derive(Debug, Clone, Deserialize)]
pub struct EstopPinSpec {
    pub chip: Option<String>,
    pub line: u32,
    #[serde(default = "default_true")]
    pub nc_active_low: bool,
    #[serde(default = "default_estop_bias")]
    pub bias: GpioBias,
    #[serde(default = "default_estop_debounce_ms")]
    pub debounce_ms: u64,
}

impl EstopPinSpec {
    pub fn is_pressed_from_level(&self, line_high: bool) -> bool {
        if self.nc_active_low {
            !line_high
        } else {
            line_high
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct OutputPinSpec {
    pub chip: Option<String>,
    pub line: u32,
    #[serde(default)]
    pub active_low: bool,
    #[serde(default)]
    pub safe_value: bool,
}

impl OutputPinSpec {
    pub fn physical_high(&self, logical: bool) -> bool {
        logical ^ self.active_low
    }

    pub fn safe_physical_high(&self) -> bool {
        self.safe_value ^ self.active_low
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct BitOutputPinSpec {
    pub bit: u8,
    pub chip: Option<String>,
    pub line: u32,
    #[serde(default)]
    pub active_low: bool,
    #[serde(default)]
    pub safe_value: bool,
}

impl BitOutputPinSpec {
    pub fn physical_high(&self, logical: bool) -> bool {
        logical ^ self.active_low
    }

    pub fn safe_physical_high(&self) -> bool {
        self.safe_value ^ self.active_low
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct BitInputPinSpec {
    pub bit: u8,
    pub chip: Option<String>,
    pub line: u32,
    #[serde(default)]
    pub active_low: bool,
    #[serde(default = "default_estop_bias")]
    pub bias: GpioBias,
}

impl BitInputPinSpec {
    pub fn logical_from_level(&self, line_high: bool) -> bool {
        line_high ^ self.active_low
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct StatusLedPins {
    pub run: OutputPinSpec,
    pub fault: OutputPinSpec,
    pub plant_link: OutputPinSpec,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GpioConfig {
    pub default_chip: String,
    #[serde(default = "default_consumer")]
    pub consumer: String,
    pub estop: EstopPinSpec,
    pub leds: StatusLedPins,
    #[serde(default)]
    pub inputs: Vec<BitInputPinSpec>,
    #[serde(default)]
    pub outputs: Vec<BitOutputPinSpec>,
}

impl GpioConfig {
    pub fn from_toml_str(raw: &str) -> Result<Self, String> {
        let cfg: Self =
            toml::from_str(raw).map_err(|e| format!("Failed to parse gpio.toml: {}", e))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn from_file(path: &Path) -> Result<Self, String> {
        let raw = std::fs::read_to_string(path)
            .map_err(|e| format!("Failed to read GPIO config {}: {}", path.display(), e))?;
        Self::from_toml_str(&raw)
    }

    fn resolve_chip<'a>(&'a self, override_chip: Option<&'a str>) -> Result<&'a str, String> {
        let chip = override_chip.unwrap_or(&self.default_chip).trim();
        if chip.is_empty() {
            return Err("GPIO pin has empty chip path and empty default_chip".to_string());
        }
        Ok(chip)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.estop.debounce_ms > 500 {
            return Err(format!(
                "estop.debounce_ms={} exceeds 500 ms safety limit",
                self.estop.debounce_ms
            ));
        }

        let mut used_lines: HashSet<(String, u32)> = HashSet::new();
        let mut register_line = |chip: Option<&str>, line: u32, label: &str| -> Result<(), String> {
            let resolved = self.resolve_chip(chip)?.to_string();
            if !used_lines.insert((resolved.clone(), line)) {
                return Err(format!(
                    "Duplicate GPIO assignment on {}:{} ({})",
                    resolved, line, label
                ));
            }
            Ok(())
        };

        register_line(self.estop.chip.as_deref(), self.estop.line, "estop")?;
        register_line(self.leds.run.chip.as_deref(), self.leds.run.line, "leds.run")?;
        register_line(
            self.leds.fault.chip.as_deref(),
            self.leds.fault.line,
            "leds.fault",
        )?;
        register_line(
            self.leds.plant_link.chip.as_deref(),
            self.leds.plant_link.line,
            "leds.plant_link",
        )?;

        let mut input_bits = HashSet::new();
        for inp in &self.inputs {
            if inp.bit > 7 {
                return Err(format!(
                    "Invalid input bit {} (must be 0..7 for %I7.0..%I7.7)",
                    inp.bit
                ));
            }
            if !input_bits.insert(inp.bit) {
                return Err(format!("Duplicate GPIO input mapping for bit %I7.{}", inp.bit));
            }
            register_line(
                inp.chip.as_deref(),
                inp.line,
                &format!("inputs.%I7.{}", inp.bit),
            )?;
        }

        let mut output_bits = HashSet::new();
        for out in &self.outputs {
            if out.bit > 7 {
                return Err(format!(
                    "Invalid output bit {} (must be 0..7 for %Q7.0..%Q7.7)",
                    out.bit
                ));
            }
            if !output_bits.insert(out.bit) {
                return Err(format!(
                    "Duplicate GPIO output mapping for bit %Q7.{}",
                    out.bit
                ));
            }
            register_line(
                out.chip.as_deref(),
                out.line,
                &format!("outputs.%Q7.{}", out.bit),
            )?;
        }

        Ok(())
    }
}

/// Instant E-Stop press / wire-break detection (0 ms delay) with
/// configurable release debounce so contact chatter cannot drop ESTOP early.
#[derive(Debug)]
pub struct EstopDebounce {
    debounce_ns: u64,
    last_active_ns: AtomicU64,
}

impl EstopDebounce {
    pub fn new(debounce_ms: u64) -> Self {
        Self {
            debounce_ns: debounce_ms.saturating_mul(1_000_000),
            last_active_ns: AtomicU64::new(0),
        }
    }

    pub fn observe(&self, raw_pressed: bool, now_ns: u64) -> bool {
        if raw_pressed {
            self.last_active_ns.store(now_ns.max(1), Ordering::Release);
            true
        } else {
            let last = self.last_active_ns.load(Ordering::Acquire);
            if last == 0 || self.debounce_ns == 0 {
                false
            } else {
                now_ns.saturating_sub(last) < self.debounce_ns
            }
        }
    }
}

/// Priority-inheritance mutex (`PTHREAD_PRIO_INHERIT` on Linux) used exclusively
/// by RT threads to serialize `gpiocdev` output writes without priority inversion.
#[cfg(target_os = "linux")]
pub struct RtPrioMutex<T> {
    raw: Box<UnsafeCell<libc::pthread_mutex_t>>,
    data: UnsafeCell<T>,
}

#[cfg(target_os = "linux")]
unsafe impl<T: Send> Send for RtPrioMutex<T> {}
#[cfg(target_os = "linux")]
unsafe impl<T: Send> Sync for RtPrioMutex<T> {}

#[cfg(target_os = "linux")]
impl<T> std::fmt::Debug for RtPrioMutex<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RtPrioMutex").finish_non_exhaustive()
    }
}

#[cfg(target_os = "linux")]
pub struct RtPrioGuard<'a, T> {
    mutex: &'a RtPrioMutex<T>,
}

#[cfg(target_os = "linux")]
impl<T> RtPrioMutex<T> {
    pub fn new(value: T) -> Self {
        unsafe {
            let mut attr: libc::pthread_mutexattr_t = std::mem::zeroed();
            let rc_attr = libc::pthread_mutexattr_init(&mut attr);
            assert_eq!(rc_attr, 0, "pthread_mutexattr_init failed");
            let rc_proto = libc::pthread_mutexattr_setprotocol(&mut attr, libc::PTHREAD_PRIO_INHERIT);
            assert_eq!(rc_proto, 0, "pthread_mutexattr_setprotocol(PTHREAD_PRIO_INHERIT) failed");

            let raw: Box<UnsafeCell<libc::pthread_mutex_t>> =
                Box::new(UnsafeCell::new(std::mem::zeroed()));
            let rc_init = libc::pthread_mutex_init(raw.get(), &attr);
            let _ = libc::pthread_mutexattr_destroy(&mut attr);
            assert_eq!(rc_init, 0, "pthread_mutex_init failed");

            Self {
                raw,
                data: UnsafeCell::new(value),
            }
        }
    }

    pub fn lock(&self) -> RtPrioGuard<'_, T> {
        let rc = unsafe { libc::pthread_mutex_lock(self.raw.get()) };
        assert_eq!(rc, 0, "pthread_mutex_lock failed");
        RtPrioGuard { mutex: self }
    }
}

#[cfg(target_os = "linux")]
impl<T> Drop for RtPrioMutex<T> {
    fn drop(&mut self) {
        unsafe {
            let _ = libc::pthread_mutex_destroy(self.raw.get());
        }
    }
}

#[cfg(target_os = "linux")]
impl<T> Deref for RtPrioGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        unsafe { &*self.mutex.data.get() }
    }
}

#[cfg(target_os = "linux")]
impl<T> DerefMut for RtPrioGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        unsafe { &mut *self.mutex.data.get() }
    }
}

#[cfg(target_os = "linux")]
impl<T> Drop for RtPrioGuard<'_, T> {
    fn drop(&mut self) {
        unsafe {
            let _ = libc::pthread_mutex_unlock(self.mutex.raw.get());
        }
    }
}

#[cfg(not(target_os = "linux"))]
#[derive(Debug)]
pub struct RtPrioMutex<T> {
    inner: Mutex<T>,
}

#[cfg(not(target_os = "linux"))]
pub struct RtPrioGuard<'a, T> {
    guard: MutexGuard<'a, T>,
}

#[cfg(not(target_os = "linux"))]
impl<T> RtPrioMutex<T> {
    pub fn new(value: T) -> Self {
        Self {
            inner: Mutex::new(value),
        }
    }

    pub fn lock(&self) -> RtPrioGuard<'_, T> {
        RtPrioGuard {
            guard: self.inner.lock().unwrap(),
        }
    }
}

#[cfg(not(target_os = "linux"))]
impl<T> Deref for RtPrioGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.guard
    }
}

#[cfg(not(target_os = "linux"))]
impl<T> DerefMut for RtPrioGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.guard
    }
}

pub trait GpioDriver: Send + Sync {
    fn read_inputs(&self) -> u8;
    fn read_estop_pressed(&self) -> bool;
    fn write_outputs(&self, q7: u8, leds: StatusLeds);
    fn write_outputs_guarded(
        &self,
        q7: u8,
        leds: StatusLeds,
        estop_latched: &AtomicBool,
        watchdog_fault: &AtomicBool,
    ) -> bool;
    fn force_safe_state(&self, fault_led: bool);
}

#[derive(Debug)]
pub struct MockGpioDriver {
    inputs: AtomicU8,
    estop_pressed: AtomicBool,
    last_q7: AtomicU8,
    last_led_bits: AtomicU8,
    safe_forced_count: AtomicU64,
    out_lock: RtPrioMutex<()>,
}

impl Default for MockGpioDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl MockGpioDriver {
    pub fn new() -> Self {
        Self {
            inputs: AtomicU8::new(0),
            estop_pressed: AtomicBool::new(false),
            last_q7: AtomicU8::new(0),
            last_led_bits: AtomicU8::new(0),
            safe_forced_count: AtomicU64::new(0),
            out_lock: RtPrioMutex::new(()),
        }
    }

    pub fn set_inputs(&self, val: u8) {
        self.inputs.store(val, Ordering::Release);
    }

    pub fn set_estop_pressed(&self, pressed: bool) {
        self.estop_pressed.store(pressed, Ordering::Release);
    }

    pub fn last_q7(&self) -> u8 {
        self.last_q7.load(Ordering::Acquire)
    }

    pub fn last_leds(&self) -> StatusLeds {
        let bits = self.last_led_bits.load(Ordering::Acquire);
        StatusLeds {
            run: (bits & 0x01) != 0,
            fault: (bits & 0x02) != 0,
            plant_link: (bits & 0x04) != 0,
        }
    }

    pub fn safe_forced_count(&self) -> u64 {
        self.safe_forced_count.load(Ordering::Acquire)
    }

    fn store_outputs(&self, q7: u8, leds: StatusLeds) {
        self.last_q7.store(q7, Ordering::Release);
        let bits = u8::from(leds.run)
            | (u8::from(leds.fault) << 1)
            | (u8::from(leds.plant_link) << 2);
        self.last_led_bits.store(bits, Ordering::Release);
    }
}

impl GpioDriver for MockGpioDriver {
    fn read_inputs(&self) -> u8 {
        self.inputs.load(Ordering::Acquire)
    }

    fn read_estop_pressed(&self) -> bool {
        self.estop_pressed.load(Ordering::Acquire)
    }

    fn write_outputs(&self, q7: u8, leds: StatusLeds) {
        let _guard = self.out_lock.lock();
        self.store_outputs(q7, leds);
    }

    fn write_outputs_guarded(
        &self,
        q7: u8,
        leds: StatusLeds,
        estop_latched: &AtomicBool,
        watchdog_fault: &AtomicBool,
    ) -> bool {
        let _guard = self.out_lock.lock();
        if estop_latched.load(Ordering::Acquire) || watchdog_fault.load(Ordering::Acquire) {
            return false;
        }
        self.store_outputs(q7, leds);
        true
    }

    fn force_safe_state(&self, fault_led: bool) {
        let _guard = self.out_lock.lock();
        self.last_q7.store(0, Ordering::Release);
        self.last_led_bits
            .store(if fault_led { 0x02 } else { 0x00 }, Ordering::Release);
        self.safe_forced_count.fetch_add(1, Ordering::Release);
    }
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use gpiocdev::line::{Bias, EdgeDetection, Value, Values};
    use gpiocdev::Request;

    fn map_bias(bias: GpioBias) -> Bias {
        match bias {
            GpioBias::PullUp => Bias::PullUp,
            GpioBias::PullDown => Bias::PullDown,
            GpioBias::Disable => Bias::Disabled,
        }
    }

    fn bool_to_value(high: bool) -> Value {
        if high {
            Value::Active
        } else {
            Value::Inactive
        }
    }

    #[derive(Clone, Copy)]
    enum OutputRole {
        LedRun,
        LedFault,
        LedPlantLink,
        DigitalQ7Bit(u8),
    }

    struct OutputPinBinding {
        line: u32,
        active_low: bool,
        safe_value: bool,
        role: OutputRole,
    }

    struct ChipOutputGroup {
        chip: String,
        req: Request,
        pins: Vec<OutputPinBinding>,
        values_buf: Values,
    }

    struct InputPinBinding {
        bit: u8,
        line: u32,
        active_low: bool,
    }

    struct ChipInputGroup {
        chip: String,
        req: Request,
        pins: Vec<InputPinBinding>,
        values_buf: Values,
    }

    pub struct EstopMonitorHandle {
        stop_flag: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl EstopMonitorHandle {
        pub fn stop(mut self) {
            self.stop_flag.store(true, Ordering::Release);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for EstopMonitorHandle {
        fn drop(&mut self) {
            self.stop_flag.store(true, Ordering::Release);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    pub struct LinuxGpioDriver {
        cfg: GpioConfig,
        estop_req: Arc<Request>,
        estop_debounce: Arc<EstopDebounce>,
        input_groups: Vec<ChipInputGroup>,
        output_groups: RtPrioMutex<Vec<ChipOutputGroup>>,
    }

    impl LinuxGpioDriver {
        pub fn open(cfg: GpioConfig) -> Result<Self, String> {
            cfg.validate()?;

            // 1. Open single edge-detecting E-Stop Request on its chip.
            let estop_chip = cfg.resolve_chip(cfg.estop.chip.as_deref())?;
            let estop_req = Request::builder()
                .on_chip(estop_chip)
                .with_consumer(&cfg.consumer)
                .with_line(cfg.estop.line)
                .as_input()
                .with_bias(map_bias(cfg.estop.bias))
                .with_edge_detection(EdgeDetection::BothEdges)
                .request()
                .map_err(|e| {
                    format!(
                        "Failed to request E-Stop GPIO {}:{} ({})",
                        estop_chip, cfg.estop.line, e
                    )
                })?;

            // 2. Group physical %I7.x inputs per gpiochip.
            let mut inputs_by_chip: BTreeMap<String, Vec<InputPinBinding>> = BTreeMap::new();
            for inp in &cfg.inputs {
                let chip = cfg.resolve_chip(inp.chip.as_deref())?.to_string();
                inputs_by_chip.entry(chip).or_default().push(InputPinBinding {
                    bit: inp.bit,
                    line: inp.line,
                    active_low: inp.active_low,
                });
            }

            let mut input_groups = Vec::with_capacity(inputs_by_chip.len());
            for (chip, pins) in inputs_by_chip {
                let mut builder = Request::builder();
                builder.on_chip(&chip).with_consumer(&cfg.consumer);
                let mut offsets = Vec::with_capacity(pins.len());
                for (idx, p) in pins.iter().enumerate() {
                    let orig = &cfg.inputs[idx];
                    // Look up exact bias matching this pin's bit.
                    let bias = cfg
                        .inputs
                        .iter()
                        .find(|x| x.bit == p.bit)
                        .map(|x| x.bias)
                        .unwrap_or(orig.bias);
                    builder
                        .with_line(p.line)
                        .as_input()
                        .with_bias(map_bias(bias));
                    offsets.push(p.line);
                }
                let req = builder.request().map_err(|e| {
                    format!("Failed to request GPIO inputs on {}: {}", chip, e)
                })?;
                let values_buf = Values::from_offsets(&offsets);
                input_groups.push(ChipInputGroup {
                    chip,
                    req,
                    pins,
                    values_buf,
                });
            }

            // 3. Group all LEDs + %Q7.x outputs per chip into ONE shared Request initialized to safe_value.
            let mut outputs_by_chip: BTreeMap<String, Vec<OutputPinBinding>> = BTreeMap::new();
            let mut push_out = |chip: &str, binding: OutputPinBinding| {
                outputs_by_chip
                    .entry(chip.to_string())
                    .or_default()
                    .push(binding);
            };

            push_out(
                cfg.resolve_chip(cfg.leds.run.chip.as_deref())?,
                OutputPinBinding {
                    line: cfg.leds.run.line,
                    active_low: cfg.leds.run.active_low,
                    safe_value: cfg.leds.run.safe_value,
                    role: OutputRole::LedRun,
                },
            );
            push_out(
                cfg.resolve_chip(cfg.leds.fault.chip.as_deref())?,
                OutputPinBinding {
                    line: cfg.leds.fault.line,
                    active_low: cfg.leds.fault.active_low,
                    safe_value: cfg.leds.fault.safe_value,
                    role: OutputRole::LedFault,
                },
            );
            push_out(
                cfg.resolve_chip(cfg.leds.plant_link.chip.as_deref())?,
                OutputPinBinding {
                    line: cfg.leds.plant_link.line,
                    active_low: cfg.leds.plant_link.active_low,
                    safe_value: cfg.leds.plant_link.safe_value,
                    role: OutputRole::LedPlantLink,
                },
            );
            for out in &cfg.outputs {
                push_out(
                    cfg.resolve_chip(out.chip.as_deref())?,
                    OutputPinBinding {
                        line: out.line,
                        active_low: out.active_low,
                        safe_value: out.safe_value,
                        role: OutputRole::DigitalQ7Bit(out.bit),
                    },
                );
            }

            let mut output_groups = Vec::with_capacity(outputs_by_chip.len());
            for (chip, pins) in outputs_by_chip {
                let mut builder = Request::builder();
                builder.on_chip(&chip).with_consumer(&cfg.consumer);
                let mut offsets = Vec::with_capacity(pins.len());
                for p in &pins {
                    let safe_high = p.safe_value ^ p.active_low;
                    builder.with_line(p.line).as_output(bool_to_value(safe_high));
                    offsets.push(p.line);
                }
                let req = builder.request().map_err(|e| {
                    format!("Failed to request GPIO outputs on {}: {}", chip, e)
                })?;
                let values_buf = Values::from_offsets(&offsets);
                output_groups.push(ChipOutputGroup {
                    chip,
                    req,
                    pins,
                    values_buf,
                });
            }

            Ok(Self {
                estop_debounce: Arc::new(EstopDebounce::new(cfg.estop.debounce_ms)),
                cfg,
                estop_req: Arc::new(estop_req),
                input_groups,
                output_groups: RtPrioMutex::new(output_groups),
            })
        }

        fn apply_outputs_locked(groups: &mut [ChipOutputGroup], q7: u8, leds: StatusLeds) {
            for grp in groups.iter_mut() {
                for p in &grp.pins {
                    let logical = match p.role {
                        OutputRole::LedRun => leds.run,
                        OutputRole::LedFault => leds.fault,
                        OutputRole::LedPlantLink => leds.plant_link,
                        OutputRole::DigitalQ7Bit(bit) => ((q7 >> bit) & 1) != 0,
                    };
                    let high = logical ^ p.active_low;
                    grp.values_buf.set(p.line, bool_to_value(high));
                }
                if let Err(e) = grp.req.set_values(&grp.values_buf) {
                    eprintln!("[gpio] WARN set_values failed on {}: {}", grp.chip, e);
                }
            }
        }

        fn apply_safe_locked(groups: &mut [ChipOutputGroup], fault_led: bool) {
            for grp in groups.iter_mut() {
                for p in &grp.pins {
                    let high = match p.role {
                        OutputRole::LedFault => fault_led ^ p.active_low,
                        OutputRole::LedRun | OutputRole::LedPlantLink | OutputRole::DigitalQ7Bit(_) => {
                            p.safe_value ^ p.active_low
                        }
                    };
                    grp.values_buf.set(p.line, bool_to_value(high));
                }
                if let Err(e) = grp.req.set_values(&grp.values_buf) {
                    eprintln!("[gpio] WARN safe set_values failed on {}: {}", grp.chip, e);
                }
            }
        }

        pub fn spawn_estop_edge_thread(
            &self,
            shared: Arc<SharedRuntimeState>,
            gpio: Arc<dyn GpioDriver>,
            rt_priority: Option<i32>,
        ) -> EstopMonitorHandle {
            let stop_flag = Arc::new(AtomicBool::new(false));
            let thread_stop = Arc::clone(&stop_flag);
            let estop_req = Arc::clone(&self.estop_req);
            let debounce = Arc::clone(&self.estop_debounce);
            let estop_spec = self.cfg.estop.clone();

            let handle = thread::spawn(move || {
                if let Some(prio) = rt_priority {
                    if let Err(e) = set_realtime_fifo(prio) {
                        eprintln!("[estop] WARN SCHED_FIFO failed: {}", e);
                    }
                }

                let check_level = || -> bool {
                    let raw_pressed = match estop_req.value(estop_spec.line) {
                        Ok(val) => estop_spec.is_pressed_from_level(val == Value::Active),
                        Err(e) => {
                            // Fail-safe on read error: treat E-Stop as engaged.
                            eprintln!("[estop] ERROR reading E-Stop line: {}", e);
                            true
                        }
                    };
                    debounce.observe(raw_pressed, monotonic_now_ns())
                };

                // Initial startup check (wire disconnected or button already pressed).
                if check_level() {
                    shared.estop_latched.store(true, Ordering::Release);
                    shared.set_cpu_state(CpuState::Estop);
                    gpio.force_safe_state(true);
                }

                while !thread_stop.load(Ordering::Acquire) {
                    match estop_req.wait_edge_event(Duration::from_millis(50)) {
                        Ok(true) => {
                            let _ = estop_req.read_edge_event();
                            if check_level() {
                                shared.estop_latched.store(true, Ordering::Release);
                                shared.set_cpu_state(CpuState::Estop);
                                gpio.force_safe_state(true);
                            }
                        }
                        Ok(false) => {}
                        Err(e) => {
                            eprintln!("[estop] WARN wait_edge_event error: {}", e);
                            if check_level() {
                                shared.estop_latched.store(true, Ordering::Release);
                                shared.set_cpu_state(CpuState::Estop);
                                gpio.force_safe_state(true);
                            }
                        }
                    }
                }
            });

            EstopMonitorHandle {
                stop_flag,
                handle: Some(handle),
            }
        }
    }

    impl GpioDriver for LinuxGpioDriver {
        fn read_inputs(&self) -> u8 {
            let mut byte_val = 0u8;
            for grp in &self.input_groups {
                // `input_groups` is only read by the single scan thread, so we query per line cleanly.
                let _ = &grp.values_buf;
                for p in &grp.pins {
                    match grp.req.value(p.line) {
                        Ok(v) => {
                            let high = v == Value::Active;
                            if high ^ p.active_low {
                                byte_val |= 1 << p.bit;
                            }
                        }
                        Err(e) => {
                            eprintln!("[gpio] WARN read input bit %I7.{} on {} failed: {}", p.bit, grp.chip, e);
                        }
                    }
                }
            }
            byte_val
        }

        fn read_estop_pressed(&self) -> bool {
            let raw_pressed = match self.estop_req.value(self.cfg.estop.line) {
                Ok(val) => self.cfg.estop.is_pressed_from_level(val == Value::Active),
                Err(_) => true,
            };
            self.estop_debounce.observe(raw_pressed, monotonic_now_ns())
        }

        fn write_outputs(&self, q7: u8, leds: StatusLeds) {
            let mut guard = self.output_groups.lock();
            Self::apply_outputs_locked(&mut guard, q7, leds);
        }

        fn write_outputs_guarded(
            &self,
            q7: u8,
            leds: StatusLeds,
            estop_latched: &AtomicBool,
            watchdog_fault: &AtomicBool,
        ) -> bool {
            let mut guard = self.output_groups.lock();
            if estop_latched.load(Ordering::Acquire) || watchdog_fault.load(Ordering::Acquire) {
                return false;
            }
            Self::apply_outputs_locked(&mut guard, q7, leds);
            true
        }

        fn force_safe_state(&self, fault_led: bool) {
            let mut guard = self.output_groups.lock();
            Self::apply_safe_locked(&mut guard, fault_led);
        }
    }

    impl Drop for LinuxGpioDriver {
        fn drop(&mut self) {
            self.force_safe_state(false);
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux_impl::{EstopMonitorHandle, LinuxGpioDriver};
