#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET="armv7-unknown-linux-gnueabihf"

missing=0

if ! command -v rustup >/dev/null 2>&1; then
  echo "[ERROR] rustup not found in WSL."
  missing=1
fi

if ! command -v arm-linux-gnueabihf-gcc >/dev/null 2>&1; then
  echo "[ERROR] arm-linux-gnueabihf-gcc not found in WSL."
  missing=1
fi

if [ "$missing" -eq 0 ]; then
  if ! rustup target list --installed | grep -q "^${TARGET}$"; then
    echo "[ERROR] Rust target ${TARGET} is not installed."
    missing=1
  fi
fi

if [ "$missing" -ne 0 ]; then
  echo ""
  echo "Run these one-time setup commands in WSL (Ubuntu-22.04) first:"
  echo "  sudo apt update && sudo apt install -y build-essential gcc-arm-linux-gnueabihf curl"
  echo "  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y"
  echo "  source \"\$HOME/.cargo/env\""
  echo "  rustup target add ${TARGET}"
  exit 1
fi

echo "[build-armhf] Building rungline-plc and m0_jitter_bench for ${TARGET}..."
cd "$CRATE_DIR"
cargo build --release --target "${TARGET}" --bin rungline-plc --bin m0_jitter_bench

OUT_PLC="${CRATE_DIR}/target/${TARGET}/release/rungline-plc"
OUT_M0="${CRATE_DIR}/target/${TARGET}/release/m0_jitter_bench"
echo "[build-armhf] Built binaries:"
ls -lh "$OUT_PLC" "$OUT_M0"
