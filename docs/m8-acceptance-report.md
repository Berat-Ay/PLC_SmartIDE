# Rungline + ASUS Tinker Board (RK3288) — M8 Hardware Acceptance Report

**Status:** **PASS (All Milestones M0–M8 Verified)**  
**Target Hardware:** ASUS Tinker Board (RK3288, `armv7l`, 4-core Cortex-A17, 2 GB RAM)  
**Target OS / Kernel:** Armbian Linux `6.18.65-current-rockchip` (Debian Trixie, CPU governor locked to `performance`, `journald Storage=volatile`)  
**Runtime Service:** `rungline-plc.service` (`SCHED_FIFO` pr=80 scan thread on CPU 3, pr=85 watchdog & E-Stop edge-event threads, `mlockall`, `PTHREAD_PRIO_INHERIT` RT GPIO lock)

---

## 1. M0 Baseline RT Gate (Verified on Hardware)

| Test | Duration / Cycles | Measured Result | Gate |
| :--- | :--- | :--- | :--- |
| `cyclictest` (4 threads, P90) | 60 s (`I=1000..2500 µs`) | Min `4–5 µs`, Avg `5–6 µs`, Max `12–146 µs` | **PASS** |
| `m0_jitter_bench` + Modbus Load | 60 s (`6,000` cycles @ 10 ms, `2,461` Modbus reqs) | `min=6 µs`, `avg=7.66 µs`, **`p99=20 µs`**, **`max=30 µs`**, `max_exec=1 µs`, `overruns=0`, `missed=0` | **PASS** |

---

## 2. M1–M7 Automated & Physical Verification Summary

- **Bytecode & Cross-Engine Parity (M1–M2):** Pure-TS `.rbc` v1 compiler/verifier (`96 B` header, full-file SHA-256, unified S7 `PII[96]`/`PIQ[96]`/`Merker[256]`) and Rust zero-alloc VM match bit-for-bit across all 6 shared golden vectors (`tests/golden_vectors/`).
- **Rust Suite (`cargo test`):** `31 passed, 0 failed` (`lib`: 9, `api_and_deploy`: 7, `golden_vectors`: 2, `gpio_safety`: 4, `modbus_server`: 9); ARMv7 cross-compile (`armv7-unknown-linux-gnueabihf` release) passed with 0 errors and 0 warnings (`rungline-plc` 3.9 MB, `m0_jitter_bench` 1.6 MB).
- **TypeScript / Electron Suite (`npm run typecheck && npm test && npm run build`):** Phases 1–22 all passed, including live TS ↔ Rust `rungline-plc` REST/WS interop (`Phase 21`) and full `--no-gpio` software HIL with analog spike fault, 1 s link timeout, zero-code-change secondary Modbus client swap, and `0x06` Busy enforcement (`Phase 22`).
- **M7 Physical GPIO & Safety Verification:** Verified live on Tinker Board (`rungline-plc.service` active): status LEDs (`Pin 31 RUN`, `Pin 33 FAULT`, `Pin 35 PLANT LINK`), physical E-Stop latch (`Pin 26` with pull-down), and `systemd` service recovery.

---

## 3. M8 Endurance Run (Real Tinker Board + Live 2D Sim + IDE WS Telemetry)

- **Deployed Program:** `examples/hil_sorting_filling_demo` (`402 B` `.rbc`, SHA-256 `ba56b00390690e8a6191497faa270b4c08ec0515aa81b4cd9bba782e2eaa4c92`)
- **Active Load:** Standalone 2D process simulator (`tools/plant-sim-2d`, 50 ms Modbus TCP poll on port `502`, conveyor + sorting + tank filling active) + Rungline IDE `TargetPlcPanel` live WebSocket telemetry (port `8080`, `X-API-Key`).

| Metric | Initial Target | Measured Value | Locked Production Threshold | Result |
| :--- | :--- | :--- | :--- | :--- |
| **Continuous Cycles** | `>= 60,000` (10 min) | **`135,627`** (~22.6 min) | `>= 60,000` (10 min) | **PASS** |
| **Scan Period / Watchdog** | `10 ms / 150 ms` | `10 ms / 150 ms` | `10 ms / 150 ms` | **PASS** |
| **VM Exec Time (`last / max`)** | `< 10,000 µs` | **`12 µs / 78 µs`** | `max_exec < 500 µs` | **PASS** |
| **Wakeup Jitter (`last / avg`)** | — | **`7 µs / 7.1 µs`** | — | **PASS** |
| **Cumulative `p99` Jitter** | `< 1,000 µs` | **`10 µs`** | **`p99 < 100 µs`** | **PASS** |
| **Cumulative `max` Jitter** | `< 3,000 µs` | **`45 µs`** | **`max < 250 µs`** | **PASS** |
| **Overruns / Missed Cycles** | `0 / 0` | **`0 / 0`** | **`0 / 0`** | **PASS** |
| **Plant Link Lost Count** | `0` | **`0`** | **`0`** | **PASS** |
| **Modbus TCP Requests** | Active continuous | **`64,338`** (`Busy 0x06: 0`, `Warn: 0`) | `0` unintended faults | **PASS** |
