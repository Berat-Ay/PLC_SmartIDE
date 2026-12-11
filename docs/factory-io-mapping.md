# Factory I/O & Generic Modbus TCP Client Mapping Guide

This document defines the **Modbus TCP Server** register map exposed by `rungline-plc` (port `502` by default) and shows how to connect either the standalone 2D simulator (`tools/plant-sim-2d/`) or **Factory I/O** (Modbus TCP/IP Client driver) with **zero PLC program changes**.

---

## 1. Unified S7 PII/PIQ ↔ Modbus TCP Address Map

`rungline-plc` exposes a single contiguous S7 process image (`PII[96]`, `PIQ[96]`, big-endian multi-byte words). Both the Rungline IDE `.rbc` compiler (`CPU_TINKER_SOFTPLC_PROFILE`) and the Rust runtime use these exact offsets:

| Modbus Table | Function Codes | Modbus Address Range | S7 PLC Address | Direction | Owner / Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Coils** | `FC01`, `FC05`, `FC15` | `0..55` (`56` bits) | `%I0.0 .. %I6.7` | Client → PLC (`PII[0..6]`) | Plant digital inputs (`StartBtn`..`TankHighSwitch`, etc.) |
| **Coils (Reserved)** | `FC01`, *(writes ignored)* | `56..63` (`8` bits) | `%I7.0 .. %I7.7` | Read-only via Modbus | Physical 3.3V GPIO inputs; `FC15` spanning `0..63` applies `0..55` and silently ignores `56..63` with a rate-limited server warning |
| **Discrete Inputs** | `FC02` | `0..55` (`56` bits) | `%Q0.0 .. %Q6.7` | PLC → Client (`PIQ[0..6]`) | Plant digital outputs (`ConveyorMotor`, `DiverterPusher`, etc.) |
| **Discrete Inputs (GPIO)** | `FC02` | `56..63` (`8` bits) | `%Q7.0 .. %Q7.7` | PLC → Client (`PIQ[7]`) | Mirrors physical GPIO relay outputs (e.g. `%Q7.0` status relay) |
| **Holding Registers** | `FC03`, `FC06`, `FC16` | `0..15` (`16` words) | `%IW64 .. %IW94` | Client → PLC (`PII[64..95]`) | Big-endian 16-bit analog inputs (`HR n ↔ %IW(64 + 2n)`) |
| **Input Registers** | `FC04` | `0..15` (`16` words) | `%QW64 .. %QW94` | PLC → Client (`PIQ[64..95]`) | Big-endian 16-bit analog outputs (`IR n ↔ %QW(64 + 2n)`) |

### Reference Demo Signal Assignment (`examples/hil_sorting_filling_demo`)

| Signal | Modbus Register | S7 Address | Type | Description |
| :--- | :--- | :--- | :--- | :--- |
| `StartBtn` | Coil `0` | `%I0.0` | `BOOL` | Start push button (latch line RUN) |
| `StopBtn` | Coil `1` | `%I0.1` | `BOOL` | Stop push button (active-HIGH unlatch) |
| `EntrySensor` | Coil `2` | `%I0.2` | `BOOL` | Entry conveyor optical sensor |
| `HeightSensor` | Coil `3` | `%I0.3` | `BOOL` | Tall box optical sensor |
| `ExitSensor` | Coil `4` | `%I0.4` | `BOOL` | End-of-line exit sensor |
| `TankHighSwitch` | Coil `5` | `%I0.5` | `BOOL` | Tank >= 85% high-level switch |
| `TankLevel` | Holding Register `0` | `%IW64` | `INT` | Analog tank level transmitter |
| `ConveyorMotor` | Discrete Input `0` | `%Q0.0` | `BOOL` | Belt drive contactor |
| `DiverterPusher` | Discrete Input `1` | `%Q0.1` | `BOOL` | Pneumatic diverter solenoid |
| `DrainValve` | Discrete Input `2` | `%Q0.2` | `BOOL` | Emergency/high-level drain valve |
| `AlarmBeacon` | Discrete Input `3` | `%Q0.3` | `BOOL` | Over-level alarm beacon (500 ms TON) |
| `PhysicalRelay` | Discrete Input `56` | `%Q7.0` | `BOOL` | Tinker Board physical 3.3V relay output |
| `FillValveCmd` | Input Register `0` | `%QW64` | `INT` | Proportional fill valve command |

---

## 2. Factory I/O Modbus TCP/IP Client Configuration

In Factory I/O (**File → Drivers → Modbus TCP/IP Client → Configuration**):

- **Host:** `<TINKER_BOARD_IP>` (or `127.0.0.1` for local `--no-gpio` HIL)
- **Port:** `502`
- **Slave ID:** `1`
- **Digital Inputs (Discrete Inputs):** Offset `0`, Count `64`
- **Digital Outputs (Coils):** Offset `0`, Count **`56`** *(keeps all Factory I/O writes within `Coils 0..55`; `56..63` are reserved for physical GPIO)*
- **Analog Inputs (Input Registers):** Offset `0`, Count `16`
- **Analog Outputs (Holding Registers):** Offset `0`, Count `16`

> [!NOTE]
> Even if another Modbus client issues `FC15` across `Coils 0..63`, `rungline-plc` applies `0..55`, ignores `56..63` without rejecting the frame, and increments `reserved_coil_write_warnings` visible in `TargetPlcPanel`.

---

## 3. Analog Scaling Modes (`27648` vs `1000`)

| Mode | Full-Scale Raw Value | Factory I/O Driver `Scale` | 2D Simulator Setting | PLC `NORM_X` / `SCALE_X` |
| :--- | :--- | :--- | :--- | :--- |
| **S7 Nominal (Default)** | `0 .. 27648` | Set Factory I/O `Numerical` scale = **`2764.8`** (so `0..10 V` maps to `0..27648`) | `--scale-max 27648` | `NORM_X(0 .. 27648)` |
| **Factory I/O Default** | `0 .. 1000` | Default `Scale = 100` (`0..10 V` maps to `0..1000`) | `--scale-max 1000` | `NORM_X(0 .. 1000)` |

Use the UI dropdown in `tools/plant-sim-2d` (`Analog Scale`) to switch between `27648` and `1000` without restarting the simulator.

---

## 4. Connection Rules, Single-Writer Lock & Link Timeout

1. **Max 4 Concurrent TCP Clients:** Excess connections are cleanly refused.
2. **TCP Keepalive:** Enabled on server sockets (`idle=2s`, `interval=1s`, `count=2`).
3. **Single Active Writer Lock:**
   - The first client to send a write (`FC05`, `FC06`, `FC15`, `FC16`) acquires the active writer lock.
   - Any other client attempting to write while the lock is held receives Modbus Exception **`0x06` (`Server Device Busy`)**, while read requests (`FC01..FC04`) remain allowed.
4. **Plant Link Timeout (`plant_link_timeout_ms = 1000 ms`):**
   - Any valid Modbus request (**read or write**) from the active writer resets `last_writer_activity_ns` (`plant_link_alive = true`).
   - Read-only secondary clients do **not** refresh `plant_link_alive`.
   - If the active writer goes silent (or drops TCP) for `> 1000 ms`, the lock releases, `plant_link_alive` transitions to `false` (`"plant link lost"`), `%I0..%I6` and `%IW64..%IW94` are zeroed in `PII`, and the PLC **stays in `RUN`**. On writer takeover, previous writer coils/holding registers are cleared to prevent stale sensor latching.

---

## 5. Zero-Code-Change Validation Without Factory I/O

If Factory I/O is not installed, validate identical Modbus TCP interoperability with `examples/hil_sorting_filling_demo` active on `rungline-plc`:

1. Run automated Phase 22 HIL verification (spawns `rungline-plc --no-rt --no-gpio`, deploys `.rbc`, drives via `tools/plant-sim-2d`'s Modbus client, then swaps to an independent generic Modbus client simulating Factory I/O's `FC15`/`FC16`/`FC02`/`FC04` loop with zero PLC changes):
   ```bash
   npx tsx src/tests/phase22_plant_sim_and_hil.test.ts
   ```
2. Interactive manual testing with the standalone 2D Canvas UI:
   ```bash
   npm run sim:2d -- --plc-host 127.0.0.1 --plc-port 502 --http-port 3090 --scale-max 27648
   ```
   Open `http://127.0.0.1:3090` in a browser and test all 4 fault injectors (sensor `Stuck HIGH/LOW`, `Conveyor/Diverter Jam`, analog `%IW64` `Drift/Noise/Spike`, and `Silent/Drop Plant Link`).
3. Command-line sanity check with `modpoll` (from a second terminal while simulator or PLC is idle):
   ```bash
   modpoll -m tcp -p 502 -t 0 -r 1 -c 8 127.0.0.1    # Read Coils 0..7
   modpoll -m tcp -p 502 -t 1 -r 1 -c 8 127.0.0.1    # Read DI 0..7 (%Q0.0..7)
   modpoll -m tcp -p 502 -t 4 -r 1 -c 4 127.0.0.1    # Read HR 0..3 (%IW64..70)
   ```
