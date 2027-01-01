#!/usr/bin/env bash
# On-demand real-model check tier. Models and indexes stay mutable,
# project-local state under .android; none are build inputs. The actual GGUF
# parity and real-chat smoke logic lives in #7's android/model-check harness.
set -Eeuo pipefail

RAGU_REPO_ROOT=${RAGU_REPO_ROOT:-$PWD}
ANDROID_HOME=${ANDROID_HOME:?ANDROID_HOME is required}
ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-$ANDROID_HOME}
RAGU_ANDROID_HOME=${RAGU_ANDROID_HOME:-$RAGU_REPO_ROOT/.android}
ANDROID_USER_HOME=${ANDROID_USER_HOME:-$RAGU_ANDROID_HOME/home/.android}
AVD_NAME=${RAGU_ANDROID_AVD_NAME:-ragu-arm64}
PORT=${RAGU_EMULATOR_PORT:-5554}
SERIAL="emulator-$PORT"
MODEL_DIR=${MODEL_DIR:-${RAGU_MODEL_DIR:-$RAGU_ANDROID_HOME/models}}
MODE=${RAGU_MODEL_CHECK_MODE:-all}
ARTIFACTS_ROOT=${RAGU_CHECK_ARTIFACTS:-$RAGU_ANDROID_HOME/checks/artifacts}
RUN_ID="model-$(date -u +%Y%m%dT%H%M%SZ)-$$"
ARTIFACT_DIR="$ARTIFACTS_ROOT/$RUN_ID"
EMULATOR_LOG="$ARTIFACT_DIR/emulator.log"
EMU_PID=""
STARTED_EMULATOR=0
BOOT_TIMEOUT=${RAGU_EMULATOR_BOOT_TIMEOUT:-240}

mkdir -p "$ARTIFACT_DIR" "$ANDROID_USER_HOME" "$RAGU_ANDROID_HOME/checks/locks"
export ANDROID_USER_HOME ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
export RAGU_REPO_ROOT RAGU_ANDROID_HOME MODEL_DIR
export RAGU_MODEL_DIR="$MODEL_DIR"
export RAGU_MODEL_CHECK_MODE="$MODE"
export RAGU_CHECK_ARTIFACTS="$ARTIFACTS_ROOT"
export POCKETPAL_APK="${POCKETPAL_APK:-${RAGU_POCKETPAL_APK:-}}"

capture_failure() {
  echo "model-check: capturing failure artifacts in $ARTIFACT_DIR" >&2
  if [ -n "${ANDROID_SERIAL:-}" ] && command -v adb >/dev/null 2>&1 \
    && adb -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
    adb -s "$ANDROID_SERIAL" exec-out screencap -p > "$ARTIFACT_DIR/screenshot.png" 2>/dev/null || true
    adb -s "$ANDROID_SERIAL" logcat -d -v threadtime > "$ARTIFACT_DIR/logcat.txt" 2>/dev/null || true
  fi
  cp "$EMULATOR_LOG" "$ARTIFACT_DIR/emulator.log" 2>/dev/null || true
}

stop_emulator() {
  if [ "$STARTED_EMULATOR" = 1 ]; then
    adb -s "$SERIAL" emu kill >/dev/null 2>&1 || true
    if [ -n "$EMU_PID" ]; then
      for _ in $(seq 1 30); do
        kill -0 "$EMU_PID" 2>/dev/null || break
        sleep 1
      done
      kill "$EMU_PID" 2>/dev/null || true
      wait "$EMU_PID" 2>/dev/null || true
    fi
  fi
}

cleanup() {
  status=$?
  set +e
  if [ "$status" -ne 0 ]; then
    capture_failure
  fi
  stop_emulator
  echo "artifacts: $ARTIFACT_DIR"
  exit "$status"
}
trap cleanup EXIT

start_emulator() {
  if [ ! -f "$ANDROID_USER_HOME/avd/$AVD_NAME.ini" ]; then
    echo "model-check: creating AVD $AVD_NAME"
    printf 'no\n' | avdmanager create avd --force --name "$AVD_NAME" \
      --package 'system-images;android-37.0;google_apis;arm64-v8a' \
      --device pixel_8_pro >> "$ARTIFACT_DIR/avdmanager.log" 2>&1
  fi
  adb start-server >/dev/null 2>&1 || true
  if adb devices | awk '{print $1}' | grep -qx "$SERIAL"; then
    echo "model-check: $SERIAL exists but is not ready" >&2
    exit 2
  fi
  "$ANDROID_HOME/emulator/emulator" \
    -avd "$AVD_NAME" \
    -port "$PORT" \
    -memory 12288 \
    -cores 8 \
    -no-window \
    -no-audio \
    -no-boot-anim \
    -no-snapshot \
    -no-snapshot-save \
    -no-metrics \
    -gpu swiftshader_indirect \
    -camera-back none \
    -camera-front none \
    > "$EMULATOR_LOG" 2>&1 &
  EMU_PID=$!
  STARTED_EMULATOR=1
  local deadline=$(( $(date +%s) + BOOT_TIMEOUT ))
  local booted=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if ! kill -0 "$EMU_PID" 2>/dev/null; then
      echo "model-check: emulator exited before boot" >&2
      tail -80 "$EMULATOR_LOG" >&2 || true
      exit 1
    fi
    if adb -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null \
      | tr -d '\r' | grep -qx 1; then
      booted=1
      break
    fi
    sleep 2
  done
  if [ "$booted" != 1 ]; then
    echo "model-check: timed out waiting for $SERIAL to boot" >&2
    tail -80 "$EMULATOR_LOG" >&2 || true
    exit 1
  fi
  export ANDROID_SERIAL="$SERIAL"
  echo "model-check: started $SERIAL"
}

echo "model-check: artifacts $ARTIFACT_DIR"
echo "model-check: mode=$MODE model_dir=$MODEL_DIR"

model_path=${RAGU_GGUF_MODEL:-${MODEL:-}}
if [ -n "$model_path" ]; then
  if [ ! -r "$model_path" ]; then
    echo "model-check: model file is not readable: $model_path" >&2
    exit 2
  fi
  export MODEL="$model_path"
else
  model_found=""
  if [ -d "$MODEL_DIR" ]; then
    model_found=$(find "$MODEL_DIR" -maxdepth 3 -type f -name '*.gguf' -print -quit 2>/dev/null || true)
  fi
  if [ -z "$model_found" ]; then
    echo "model-check: no GGUF model found under $MODEL_DIR" >&2
    echo "model-check: set RAGU_GGUF_MODEL or place the private model under .android/models" >&2
    echo "model-check: real-model checks are on-demand and never download models" >&2
    exit 2
  fi
  export MODEL="$model_found"
  export RAGU_GGUF_MODEL="$model_found"
  echo "model-check: using private model $MODEL"
fi

harness=${RAGU_MODEL_CHECK_SCRIPT:-}
if [ -z "$harness" ]; then
  for candidate in \
    "$RAGU_REPO_ROOT/android/model-check/run.sh" \
    "$RAGU_REPO_ROOT/android/model-check/run.py" \
    "$RAGU_REPO_ROOT/android/model-check/run_android.sh" \
    "$RAGU_REPO_ROOT/android/model-check/run-model-check.sh" \
    "$RAGU_REPO_ROOT/android/model-check/check.sh" \
    "$RAGU_REPO_ROOT/android/model-check/check.py"; do
    if [ -f "$candidate" ]; then
      harness=$candidate
      break
    fi
  done
fi
if [ -z "$harness" ] || [ ! -f "$harness" ]; then
  echo "model-check: no real-model harness found under $RAGU_REPO_ROOT/android/model-check" >&2
  echo "model-check: expected run.sh/run.py from task #7, or set RAGU_MODEL_CHECK_SCRIPT" >&2
  exit 2
fi

if [ -z "${ANDROID_SERIAL:-}" ]; then
  attached=$(adb devices 2>/dev/null | awk 'NR > 1 && $2 == "device" {print $1; exit}' || true)
  if [ -n "$attached" ]; then
    export ANDROID_SERIAL="$attached"
    echo "model-check: using attached device $ANDROID_SERIAL"
  else
    start_emulator
  fi
else
  echo "model-check: using ANDROID_SERIAL=$ANDROID_SERIAL"
fi

case "$harness" in
  *.py) runner=(python3 "$harness") ;;
  *.sh) runner=(bash "$harness") ;;
  *) runner=("$harness") ;;
esac

echo "model-check: invoking $harness on $ANDROID_SERIAL"
set +e
"${runner[@]}" "$@" 2>&1 | tee "$ARTIFACT_DIR/model.log"
status=${PIPESTATUS[0]}
set -e
cp "$ARTIFACT_DIR/model.log" "$ARTIFACT_DIR/harness.log" 2>/dev/null || true
if [ "$status" -ne 0 ]; then
  echo "model-check: FAIL (exit $status); see $ARTIFACT_DIR/model.log" >&2
  exit "$status"
fi
echo "model-check: PASS"
