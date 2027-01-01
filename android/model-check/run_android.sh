#!/usr/bin/env bash
# Run the stock-PocketPal llama.rn embedding harness on the ARM64 emulator.
#
# Requires:
#   * an adb-visible device (ANDROID_SERIAL selects one when several are attached)
#   * POCKETPAL_APK, or a built .#pocketpal-apk in /nix/store
#   * the Q4_K_M GGUF cached in .android/models/
#
# Environment:
#   MODEL, PROMPTS, OUTPUT, ANDROID_HOME, ANDROID_NDK_ROOT, POCKETPAL_APK,
#   ADB, THREADS (8), N_CTX (512), N_BATCH (512)
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
MODEL_DIR=${MODEL_DIR:-$ROOT/.android/models}
MODEL=${MODEL:-$MODEL_DIR/qwen3-vl-embedding-8b-q4_k_m.gguf}
QUESTIONS=${QUESTIONS:-$HERE/questions.json}
PROMPTS=${PROMPTS:-$MODEL_DIR/prompts.txt}
OUTPUT=${OUTPUT:-$MODEL_DIR/android-embeddings.json}
THREADS=${THREADS:-8}
N_CTX=${N_CTX:-512}
N_BATCH=${N_BATCH:-512}
NO_EXTRA_BUFTS=${NO_EXTRA_BUFTS:-0}
REMOTE_DIR=/data/local/tmp/ragu-model-check

find_adb() {
  if [[ -n "${ADB:-}" ]]; then echo "$ADB"; return; fi
  if command -v adb >/dev/null 2>&1; then command -v adb; return; fi
  if [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/platform-tools/adb" ]]; then
    echo "$ANDROID_HOME/platform-tools/adb"; return
  fi
  for path in /nix/store/*-android-sdk-platform-tools-*/libexec/android-sdk/platform-tools/adb; do
    [[ -x "$path" ]] && { echo "$path"; return; }
  done
  return 1
}
ADB_BIN=$(find_adb) || { echo "adb not found; enter nix develop .#android or set ANDROID_HOME/ADB" >&2; exit 2; }

if [[ -z "${ANDROID_SERIAL:-}" ]]; then
  DEVICES=$("$ADB_BIN" devices | awk 'NR > 1 && $2 == "device" { print $1 }')
  COUNT=$(printf '%s\n' "$DEVICES" | grep -c . || true)
  if [[ "$COUNT" -eq 0 ]]; then
    echo "no Android device is attached; boot the ragu-arm64 emulator first" >&2
    exit 2
  fi
  if [[ "$COUNT" -gt 1 ]]; then
    echo "more than one Android device attached; set ANDROID_SERIAL" >&2
    exit 2
  fi
  export ANDROID_SERIAL="$DEVICES"
fi

if ! "$ADB_BIN" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
  echo "device $ANDROID_SERIAL is not ready" >&2
  exit 2
fi

if [[ -z "${POCKETPAL_APK:-}" ]]; then
  if command -v nix >/dev/null 2>&1; then
    POCKETPAL_APK=$(cd "$ROOT" && nix --extra-experimental-features 'nix-command flakes' \
      build --no-link --print-out-paths .#pocketpal-apk 2>/dev/null || true)/app-prod-debug.apk
  fi
fi
if [[ -z "${POCKETPAL_APK:-}" || ! -f "$POCKETPAL_APK" ]]; then
  for path in /nix/store/*-pocketpal-apk-*/app-prod-debug.apk; do
    [[ -f "$path" ]] && { POCKETPAL_APK=$path; break; }
  done
fi
[[ -f "${POCKETPAL_APK:-}" ]] || { echo "PocketPal APK not found; set POCKETPAL_APK" >&2; exit 2; }

[[ -f "$MODEL" ]] || { echo "model not found: $MODEL" >&2; exit 2; }

# Build the test-only native harness against the same llama.cpp headers that
# the stock APK's llama.rn was built from.
LLAMA_RN=${LLAMA_RN:-$ROOT/.android/pocketpal/node_modules/llama.rn}
if [[ ! -d "$LLAMA_RN/vendor/llama.cpp/include" ]]; then
  LLAMA_RN=$(find "$ROOT" -path '*/node_modules/llama.rn' -type d | head -1)
fi
[[ -n "${LLAMA_RN:-}" && -d "$LLAMA_RN/vendor/llama.cpp/include" ]] || {
  echo "llama.rn vendor source not found; extract node_modules from the Nix closure or set LLAMA_RN" >&2; exit 2;
}
HARNESS=$MODEL_DIR/llama-embed-arm64
if [[ ! -x "$HARNESS" || "$HERE/harness/llama_embed.cpp" -nt "$HARNESS" ]]; then
  NDK=${ANDROID_NDK_ROOT:-${ANDROID_HOME:-}/ndk-bundle}
  if [[ ! -d "$NDK" ]]; then
    NDK=$(ls -d /nix/store/*-android-sdk-ndk-*/libexec/android-sdk/ndk/* "$ROOT"/.android/home/ndk/* 2>/dev/null | head -1 || true)
  fi
  CXX=$(find -L "$NDK" -path '*/bin/aarch64-linux-android24-clang++' 2>/dev/null | head -1 || true)
  if [[ -z "$CXX" ]]; then
    NDK=$(find /nix/store -maxdepth 1 \( -name '*android-ndk-r27*' -o -name '*android-sdk-ndk-*' \) 2>/dev/null | head -1)
    CXX=$(find -L "$NDK" -path '*/bin/aarch64-linux-android24-clang++' 2>/dev/null | head -1 || true)
  fi
  [[ -x "$CXX" ]] || { echo "Android NDK clang++ not found; set ANDROID_NDK_ROOT" >&2; exit 2; }
  "$CXX" -std=c++17 -O2 -fPIE -pie \
    -I"$LLAMA_RN/vendor/llama.cpp/include" -I"$LLAMA_RN/vendor/llama.cpp/ggml/include" \
    -o "$HARNESS" "$HERE/harness/llama_embed.cpp" -ldl -llog
fi

# Extract the llama.rn native libraries from the exact APK under test.
LIBS_DIR=$MODEL_DIR/stock-apk-libs
mkdir -p "$LIBS_DIR"
(cd "$LIBS_DIR" && unzip -o "$POCKETPAL_APK" 'lib/arm64-v8a/librnllama*.so' 'lib/arm64-v8a/libc++_shared.so' >/dev/null)

"$ADB_BIN" -s "$ANDROID_SERIAL" shell 'mkdir -p /data/local/tmp/ragu-model-check' >/dev/null
"$ADB_BIN" -s "$ANDROID_SERIAL" shell 'cat /proc/cpuinfo; echo ---PROPS---; getprop ro.hardware; getprop ro.board.platform; getprop ro.soc.model; getprop ro.product.manufacturer; getprop ro.product.model' > "$MODEL_DIR/device-info.txt"
FEATURES=$(tr 'A-Z' 'a-z' < "$MODEL_DIR/device-info.txt" | awk -F: '/^(features|flags)/ {print tolower($2)}' | tr '\n' ' ')
HARDWARE=$(sed -n '/^---PROPS---$/,$p' "$MODEL_DIR/device-info.txt" | tr '\n' ' ' | tr 'A-Z' 'a-z')
has() { [[ " $FEATURES " == *" $1 "* ]]; }
# Same CPU-feature ladder RNLlama.java uses on arm64 (the emulator has no
# Qualcomm/Adreno hints, so the Hexagon/OpenCL branch is not selected).
if has dotprod && has i8mm; then VARIANT=v8_2_dotprod_i8mm
elif has dotprod || has asimddp; then VARIANT=v8_2_dotprod
elif has i8mm; then VARIANT=v8_2_i8mm
elif has fp16 || has fphp; then VARIANT=v8_2
else VARIANT=v8
fi
LIB_NAME="librnllama_${VARIANT}.so"
[[ -f "$LIBS_DIR/lib/arm64-v8a/$LIB_NAME" ]] || { echo "missing variant library $LIB_NAME in APK" >&2; exit 3; }
echo "stock PocketPal CPU ladder selected: $LIB_NAME"
shasum -a 256 "$LIBS_DIR/lib/arm64-v8a/$LIB_NAME" "$LIBS_DIR/lib/arm64-v8a/libc++_shared.so" > "$MODEL_DIR/stock-apk-libs/SHA256SUMS"

python3 - "$HERE" "$QUESTIONS" "$PROMPTS" <<'PY'
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from query_format import query_prompt
questions = json.loads(Path(sys.argv[2]).read_text())
Path(sys.argv[3]).write_bytes(b"\0".join(query_prompt(q["text"]).encode() for q in questions) + b"\0")
PY

"$ADB_BIN" push "$HARNESS" "$REMOTE_DIR/llama-embed" >/dev/null
"$ADB_BIN" push "$LIBS_DIR/lib/arm64-v8a/$LIB_NAME" "$REMOTE_DIR/$LIB_NAME" >/dev/null
"$ADB_BIN" push "$LIBS_DIR/lib/arm64-v8a/libc++_shared.so" "$REMOTE_DIR/libc++_shared.so" >/dev/null
"$ADB_BIN" push "$PROMPTS" "$REMOTE_DIR/prompts.txt" >/dev/null

LOCAL_SIZE=$(wc -c < "$MODEL" | tr -d ' ')
REMOTE_SIZE=$("$ADB_BIN" shell "stat -c %s $REMOTE_DIR/model.gguf 2>/dev/null || echo 0" | tr -d '\r')
if [[ "$LOCAL_SIZE" != "$REMOTE_SIZE" ]]; then
  echo "pushing model ($LOCAL_SIZE bytes) to $REMOTE_DIR/model.gguf ..."
  "$ADB_BIN" push "$MODEL" "$REMOTE_DIR/model.gguf" >/dev/null
fi

EXTRA_ENV=""
[[ "$NO_EXTRA_BUFTS" == "1" ]] && EXTRA_ENV="NO_EXTRA_BUFTS=1 "
"$ADB_BIN" shell "cd $REMOTE_DIR && chmod 755 llama-embed && LD_LIBRARY_PATH=. ${EXTRA_ENV}./llama-embed ./$(basename "$LIB_NAME") ./model.gguf ./prompts.txt ./output.json $THREADS $N_CTX $N_BATCH > stdout.log 2> stderr.log; echo \$? > exit-code.txt"
STATUS=$("$ADB_BIN" shell "cat $REMOTE_DIR/exit-code.txt" | tr -d '\r')
"$ADB_BIN" pull "$REMOTE_DIR/stderr.log" "${OUTPUT%.json}.log" >/dev/null 2>&1 || true
if [[ "$STATUS" != "0" ]]; then
  echo "harness failed on device (exit $STATUS)" >&2
  "$ADB_BIN" shell "tail -80 $REMOTE_DIR/stderr.log" >&2 || true
  exit 1
fi
"$ADB_BIN" pull "$REMOTE_DIR/output.json" "$OUTPUT" >/dev/null
echo "wrote $OUTPUT"
