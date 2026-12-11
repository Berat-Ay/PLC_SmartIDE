#!/usr/bin/env bash
set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Please run as root: sudo ./m0-run-bench.sh"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_PATH="${1:-${SCRIPT_DIR}/m0_jitter_bench}"
JSON_OUT="${SCRIPT_DIR}/m0_result.json"

if [ ! -x "$BIN_PATH" ]; then
  echo "[ERROR] Executable not found at: $BIN_PATH"
  echo "Usage: sudo ./m0-run-bench.sh [/path/to/m0_jitter_bench]"
  exit 1
fi

echo "=== Tinker Board M0 Environment Check ==="
uname -a

GOV_PATH="/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"
if [ -r "$GOV_PATH" ]; then
  GOV="$(cat "$GOV_PATH")"
  echo "CPU governor: $GOV"
  if [ "$GOV" != "performance" ]; then
    echo "[WARN] CPU governor is '$GOV' (expected 'performance'). Switching temporarily..."
    for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
      echo performance > "$f" 2>/dev/null || true
    done
  fi
fi

TEMP_PATH="/sys/class/thermal/thermal_zone0/temp"
if [ -r "$TEMP_PATH" ]; then
  MILLI_C="$(cat "$TEMP_PATH")"
  echo "SoC temperature: $((MILLI_C / 1000)) C"
fi

if command -v cyclictest >/dev/null 2>&1; then
  echo ""
  echo "=== Step 1: Running 60s cyclictest baseline ==="
  cyclictest -m -Sp90 -i1000 -D60s -q || true
else
  echo "[INFO] cyclictest not installed (optional: sudo apt install -y rt-tests)"
fi

echo ""
echo "=== Step 2: Running m0_jitter_bench (10ms, 60s, port 502, SCHED_FIFO p80, CPU 3) ==="
echo "Start load generator from PC now:"
echo "  node runtime-rs/deploy/m0-modbus-load.mjs --host <TINKER_IP> --port 502 --duration-sec 65"
echo ""

"$BIN_PATH" \
  --period-ms 10 \
  --duration-sec 60 \
  --modbus-bind 0.0.0.0:502 \
  --priority 80 \
  --cpu 3 \
  --json-out "$JSON_OUT"

echo "[m0-run-bench] Saved report to: $JSON_OUT"
