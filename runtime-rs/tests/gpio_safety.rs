use rungline_plc::gpio::{EstopDebounce, EstopPinSpec, GpioBias, GpioConfig, GpioDriver, MockGpioDriver, StatusLeds};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;

#[test]
fn gpio_toml_example_parses_and_validates() {
    let example_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("deploy")
        .join("gpio.toml.example");
    let cfg = GpioConfig::from_file(&example_path).expect("gpio.toml.example must parse cleanly");

    assert_eq!(cfg.default_chip, "/dev/gpiochip5");
    assert_eq!(cfg.estop.line, 12);
    assert!(cfg.estop.nc_active_low);
    assert_eq!(cfg.estop.bias, GpioBias::PullDown);
    assert_eq!(cfg.estop.debounce_ms, 10);

    // Active-high status LEDs are electrically LOW in safe_state
    assert!(!cfg.leds.run.safe_physical_high());
    assert!(!cfg.leds.fault.safe_physical_high());
    assert!(!cfg.leds.plant_link.safe_physical_high());
    assert!(cfg.leds.fault.physical_high(true));

    // Active-low opto-isolated relay %Q7.0 with safe_value=false must rest physically HIGH (3.3V)
    assert_eq!(cfg.outputs.len(), 1);
    assert_eq!(cfg.outputs[0].bit, 0);
    assert!(cfg.outputs[0].active_low);
    assert!(!cfg.outputs[0].safe_value);
    assert!(cfg.outputs[0].safe_physical_high());
    assert!(!cfg.outputs[0].physical_high(true));

    assert_eq!(cfg.inputs.len(), 1);
    assert_eq!(cfg.inputs[0].bit, 0);
}

#[test]
fn gpio_config_rejects_duplicate_lines_invalid_bits_and_excessive_debounce() {
    let base = r#"
default_chip = "/dev/gpiochip5"
[estop]
line = 12
debounce_ms = 10
[leds.run]
line = 13
[leds.fault]
line = 14
[leds.plant_link]
line = 15
"#;

    // 1. Duplicate chip:line (LED shares E-Stop line 12)
    let dup_line = base.replace("line = 13", "line = 12");
    assert!(GpioConfig::from_toml_str(&dup_line).is_err());

    // 2. Invalid bit >= 8
    let bad_bit = format!(
        "{}\n[[inputs]]\nbit = 8\nline = 20\n",
        base
    );
    assert!(GpioConfig::from_toml_str(&bad_bit).is_err());

    // 3. Duplicate output bit
    let dup_out_bit = format!(
        "{}\n[[outputs]]\nbit = 0\nline = 20\n[[outputs]]\nbit = 0\nline = 21\n",
        base
    );
    assert!(GpioConfig::from_toml_str(&dup_out_bit).is_err());

    // 4. Excessive debounce > 500 ms
    let bad_debounce = base.replace("debounce_ms = 10", "debounce_ms = 600");
    assert!(GpioConfig::from_toml_str(&bad_debounce).is_err());
}

#[test]
fn estop_nc_wire_break_is_instant_and_release_is_debounced() {
    let spec = EstopPinSpec {
        chip: None,
        line: 12,
        nc_active_low: true,
        bias: GpioBias::PullDown,
        debounce_ms: 10,
    };
    // NC contact closed (3.3V HIGH) -> not pressed; wire pulled / pressed (LOW) -> pressed
    assert!(!spec.is_pressed_from_level(true));
    assert!(spec.is_pressed_from_level(false));

    let db = EstopDebounce::new(10);
    // Not active initially
    assert!(!db.observe(false, 1_000_000));

    // Press / wire break triggers immediately at t = 10 ms (0 ms delay)
    assert!(db.observe(true, 10_000_000));

    // Release observed 5 ms later (< 10 ms debounce) -> stays latched
    assert!(db.observe(false, 15_000_000));

    // Contact bounce at t = 18 ms resets debounce timer
    assert!(db.observe(true, 18_000_000));
    assert!(db.observe(false, 27_999_999));

    // At t = 28 ms (10 ms clean release after last active edge at 18 ms) -> released
    assert!(!db.observe(false, 28_000_000));
}

#[test]
fn write_outputs_guarded_never_overwrites_force_safe_state_under_race() {
    let gpio = Arc::new(MockGpioDriver::new());
    let estop_latched = Arc::new(AtomicBool::new(false));
    let watchdog_fault = Arc::new(AtomicBool::new(false));

    for _round in 0..50 {
        estop_latched.store(false, Ordering::Release);
        gpio.write_outputs(
            0xFF,
            StatusLeds {
                run: true,
                fault: false,
                plant_link: true,
            },
        );

        let barrier = Arc::new(Barrier::new(2));

        let g1 = Arc::clone(&gpio);
        let e1 = Arc::clone(&estop_latched);
        let w1 = Arc::clone(&watchdog_fault);
        let b1 = Arc::clone(&barrier);
        let scan_thread = thread::spawn(move || {
            b1.wait();
            for _ in 0..1_000 {
                let _ = g1.write_outputs_guarded(
                    0xFF,
                    StatusLeds {
                        run: true,
                        fault: false,
                        plant_link: true,
                    },
                    &e1,
                    &w1,
                );
            }
        });

        let g2 = Arc::clone(&gpio);
        let e2 = Arc::clone(&estop_latched);
        let b2 = Arc::clone(&barrier);
        let fault_thread = thread::spawn(move || {
            b2.wait();
            e2.store(true, Ordering::Release);
            g2.force_safe_state(true);
        });

        scan_thread.join().unwrap();
        fault_thread.join().unwrap();

        // After fault thread set estop_latched + force_safe_state(true),
        // scan_thread must NEVER overwrite q7 != 0 or clear fault LED!
        assert_eq!(gpio.last_q7(), 0);
        let leds = gpio.last_leds();
        assert!(!leds.run);
        assert!(leds.fault);
        assert!(!leds.plant_link);
    }
}
