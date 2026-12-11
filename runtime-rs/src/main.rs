use clap::Parser;
use rungline_plc::api::{start_api_server, ApiConfig};
#[cfg(target_os = "linux")]
use rungline_plc::gpio::{EstopMonitorHandle, GpioConfig, LinuxGpioDriver};
use rungline_plc::gpio::{GpioDriver, MockGpioDriver};
use rungline_plc::modbus::{start_modbus_server, ModbusConfig};
use rungline_plc::scan::{spawn_scan_thread, ScanConfig};
use rungline_plc::shared_mem::SharedRuntimeState;
use rungline_plc::storage;
use rungline_plc::watchdog::{spawn_watchdog_monitor, WatchdogConfig};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;

#[derive(Parser, Debug)]
#[command(name = "rungline-plc", about = "Rungline Soft-PLC Runtime Daemon")]
struct Cli {
    #[arg(long)]
    config: Option<PathBuf>,

    #[arg(long)]
    gpio_config: Option<PathBuf>,

    #[arg(long)]
    modbus_bind: Option<String>,

    #[arg(long)]
    api_bind: Option<String>,

    #[arg(long)]
    data_dir: Option<PathBuf>,

    #[arg(long)]
    api_key_file: Option<PathBuf>,

    #[arg(long)]
    plant_link_timeout_ms: Option<u64>,

    #[arg(long)]
    cpu: Option<usize>,

    #[arg(long)]
    priority: Option<i32>,

    #[arg(long, default_value_t = false)]
    no_rt: bool,

    #[arg(long, default_value_t = false)]
    no_gpio: bool,
}

#[derive(Debug, Default, Deserialize)]
struct FileConfig {
    modbus_bind: Option<String>,
    api_bind: Option<String>,
    data_dir: Option<PathBuf>,
    api_key_file: Option<PathBuf>,
    api_key: Option<String>,
    plant_link_timeout_ms: Option<u64>,
    cpu_pin: Option<usize>,
    rt_priority: Option<i32>,
    telemetry_interval_ms: Option<u64>,
    gpio_config: Option<PathBuf>,
}

fn read_trimmed_file(path: &PathBuf) -> Result<String, String> {
    std::fs::read_to_string(path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("Failed to read API key from {}: {}", path.display(), e))
}

fn resolve_api_key(cli: &Cli, file_cfg: &FileConfig) -> Result<String, String> {
    if let Ok(cred_dir) = std::env::var("CREDENTIALS_DIRECTORY") {
        let p = PathBuf::from(cred_dir).join("api_key");
        if p.exists() {
            let k = read_trimmed_file(&p)?;
            if !k.is_empty() {
                return Ok(k);
            }
        }
    }
    if let Some(ref p) = cli.api_key_file {
        let k = read_trimmed_file(p)?;
        if !k.is_empty() {
            return Ok(k);
        }
    }
    if let Some(ref p) = file_cfg.api_key_file {
        let k = read_trimmed_file(p)?;
        if !k.is_empty() {
            return Ok(k);
        }
    }
    if let Some(ref k) = file_cfg.api_key {
        let trimmed = k.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    if let Ok(k) = std::env::var("RUNGLINE_API_KEY") {
        let trimmed = k.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    Err("No API key configured (provide CREDENTIALS_DIRECTORY/api_key, --api-key-file, config.toml, or RUNGLINE_API_KEY)".to_string())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("register SIGTERM");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();

    let file_cfg: FileConfig = if let Some(ref cfg_path) = cli.config {
        let raw = std::fs::read_to_string(cfg_path).unwrap_or_else(|e| {
            eprintln!("[rungline-plc] ERROR reading {}: {}", cfg_path.display(), e);
            std::process::exit(1);
        });
        toml::from_str(&raw).unwrap_or_else(|e| {
            eprintln!("[rungline-plc] ERROR parsing {}: {}", cfg_path.display(), e);
            std::process::exit(1);
        })
    } else {
        FileConfig::default()
    };

    let api_key = resolve_api_key(&cli, &file_cfg).unwrap_or_else(|e| {
        eprintln!("[rungline-plc] ERROR: {}", e);
        std::process::exit(1);
    });

    let modbus_bind = cli
        .modbus_bind
        .or(file_cfg.modbus_bind)
        .unwrap_or_else(|| "0.0.0.0:502".to_string());
    let api_bind = cli
        .api_bind
        .or(file_cfg.api_bind)
        .unwrap_or_else(|| "0.0.0.0:8080".to_string());
    let data_dir = cli
        .data_dir
        .or(file_cfg.data_dir)
        .unwrap_or_else(|| PathBuf::from("/var/lib/rungline-plc"));
    let link_timeout_ms = cli
        .plant_link_timeout_ms
        .or(file_cfg.plant_link_timeout_ms)
        .unwrap_or(1000);
    let cpu_pin = cli.cpu.or(file_cfg.cpu_pin);
    let rt_priority = cli.priority.or(file_cfg.rt_priority).unwrap_or(80);
    let telemetry_interval_ms = file_cfg.telemetry_interval_ms.unwrap_or(100);

    let initial_program = match storage::load_active_rbc(&data_dir) {
        Ok(Some(prog)) => {
            eprintln!(
                "[rungline-plc] Loaded persisted active.rbc (scan={}ms, wd={}ms) in STOP mode",
                prog.header.scan_cycle_ms, prog.header.watchdog_ms
            );
            Some(prog)
        }
        Ok(None) => {
            eprintln!("[rungline-plc] No persisted active.rbc found; waiting for deploy in STOP mode");
            None
        }
        Err(e) => {
            eprintln!("[rungline-plc] WARN ignoring invalid persisted program: {}", e);
            None
        }
    };

    let gpio_config_path = cli
        .gpio_config
        .or(file_cfg.gpio_config)
        .unwrap_or_else(|| PathBuf::from("/etc/rungline-plc/gpio.toml"));

    let shared = Arc::new(SharedRuntimeState::new());
    shared
        .plant_link_timeout_ms
        .store(link_timeout_ms, Ordering::Release);

    #[cfg(target_os = "linux")]
    let (gpio, estop_handle): (Arc<dyn GpioDriver>, Option<EstopMonitorHandle>) = if cli.no_gpio {
        eprintln!("[rungline-plc] Running with MockGpioDriver (--no-gpio)");
        (Arc::new(MockGpioDriver::new()), None)
    } else {
        let g_cfg = GpioConfig::from_file(&gpio_config_path).unwrap_or_else(|e| {
            eprintln!("[rungline-plc] ERROR loading GPIO config: {}", e);
            std::process::exit(1);
        });
        let linux_drv = Arc::new(LinuxGpioDriver::open(g_cfg).unwrap_or_else(|e| {
            eprintln!("[rungline-plc] ERROR opening Linux GPIO: {}", e);
            std::process::exit(1);
        }));
        let dyn_drv: Arc<dyn GpioDriver> = linux_drv.clone();
        let estop_prio = if cli.no_rt {
            None
        } else {
            Some((rt_priority + 5).min(99))
        };
        let mon = linux_drv.spawn_estop_edge_thread(Arc::clone(&shared), dyn_drv.clone(), estop_prio);
        eprintln!(
            "[rungline-plc] Physical Linux GPIO active ({})",
            gpio_config_path.display()
        );
        (dyn_drv, Some(mon))
    };

    #[cfg(not(target_os = "linux"))]
    let gpio: Arc<dyn GpioDriver> = {
        let _ = &gpio_config_path;
        if !cli.no_gpio {
            eprintln!(
                "[rungline-plc] WARN: Linux gpiocdev requires Linux; using MockGpioDriver"
            );
        }
        Arc::new(MockGpioDriver::new())
    };

    let panic_gpio = Arc::clone(&gpio);
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        panic_gpio.force_safe_state(true);
        prev_hook(info);
    }));

    let (controller, scan_handle) = spawn_scan_thread(
        Arc::clone(&shared),
        Arc::clone(&gpio),
        initial_program,
        ScanConfig {
            rt_enabled: !cli.no_rt,
            priority: rt_priority,
            cpu: cpu_pin,
            default_period_ms: 10,
        },
    );

    let wd_gpio = Arc::clone(&gpio);
    let watchdog_handle = spawn_watchdog_monitor(
        Arc::clone(&shared),
        WatchdogConfig {
            poll_interval_ms: 5,
            rt_priority: if cli.no_rt { None } else { Some((rt_priority + 5).min(99)) },
        },
        Arc::new(move || {
            wd_gpio.force_safe_state(true);
        }),
    );

    let modbus_handle = start_modbus_server(
        Arc::clone(&shared),
        ModbusConfig {
            bind_addr: modbus_bind.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap_or_else(|e| {
        eprintln!("[rungline-plc] ERROR: {}", e);
        std::process::exit(1);
    });
    eprintln!("[rungline-plc] Modbus TCP listening on {}", modbus_handle.local_addr);

    let api_handle = start_api_server(
        Arc::clone(&shared),
        controller,
        ApiConfig {
            bind_addr: api_bind.clone(),
            api_key,
            data_dir,
            telemetry_interval_ms,
        },
    )
    .await
    .unwrap_or_else(|e| {
        eprintln!("[rungline-plc] ERROR: {}", e);
        std::process::exit(1);
    });
    eprintln!("[rungline-plc] Control/Telemetry API listening on {}", api_handle.local_addr);

    wait_for_shutdown_signal().await;
    eprintln!("[rungline-plc] Shutting down safely...");

    api_handle.stop().await;
    modbus_handle.stop().await;
    #[cfg(target_os = "linux")]
    if let Some(eh) = estop_handle {
        eh.stop();
    }
    watchdog_handle.stop();
    scan_handle.stop();
    gpio.force_safe_state(false);
}
