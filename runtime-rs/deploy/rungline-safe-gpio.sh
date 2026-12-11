#!/usr/bin/env bash
set -euo pipefail

# Post-stop fallback script invoked by systemd ExecStopPost= to assert safe GPIO output levels.
# External hardware pull-up/pull-down resistors remain mandatory for SIGKILL/panic safety.

GPIO_CFG="${1:-/etc/rungline-plc/gpio.toml}"

if [ ! -f "$GPIO_CFG" ]; then
  exit 0
fi

if ! command -v gpioset >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  exit 0
fi

IS_V2=0
if gpioset --help 2>&1 | grep -q -- "--chip"; then
  IS_V2=1
fi

python3 - "$GPIO_CFG" "$IS_V2" <<'PYEOF'
import os
import subprocess
import sys

cfg_path = sys.argv[1]
is_v2 = sys.argv[2] == "1"

try:
    import tomllib
except ImportError:
    sys.exit(0)

with open(cfg_path, "rb") as f:
    cfg = tomllib.load(f)

default_chip = cfg.get("default_chip", "")
by_chip = {}

def add_out(spec):
    if not spec:
        return
    chip = spec.get("chip") or default_chip
    line = spec.get("line")
    if not chip or line is None:
        return
    safe_val = bool(spec.get("safe_value", False))
    active_low = bool(spec.get("active_low", False))
    phys = 1 if (safe_val ^ active_low) else 0
    by_chip.setdefault(chip, []).append((int(line), phys))

leds = cfg.get("leds", {})
for k in ("run", "fault", "plant_link"):
    add_out(leds.get(k))

for out in cfg.get("outputs", []):
    add_out(out)

for chip, pairs in by_chip.items():
    if not os.path.exists(chip):
        continue
    assignments = [f"{line}={val}" for line, val in pairs]
    if is_v2:
        cmd = ["gpioset", "-t0", "-c", chip, *assignments]
    else:
        cmd = ["gpioset", chip, *assignments]
    subprocess.run(cmd, check=False)
PYEOF
exit 0
