#!/usr/bin/env bash
# Emulator check tier. Runs under the exclusive AVD lock from the Nix app
# wrapper; all mutable state (AVD, artifacts, adb server) is project-local.
set -Eeuo pipefail

RAGU_REPO_ROOT=${RAGU_REPO_ROOT:-$PWD}
ANDROID_HOME=${ANDROID_HOME:?ANDROID_HOME is required}
ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-$ANDROID_HOME}
RAGU_ANDROID_HOME=${RAGU_ANDROID_HOME:-$RAGU_REPO_ROOT/.android}
ANDROID_USER_HOME=${ANDROID_USER_HOME:-$RAGU_ANDROID_HOME/home/.android}
AVD_NAME=${RAGU_ANDROID_AVD_NAME:-ragu-arm64}
PORT=${RAGU_EMULATOR_PORT:-5554}
SERIAL="emulator-$PORT"
APK=${RAGU_POCKETPAL_APK:?RAGU_POCKETPAL_APK is required}
TEST_APK=${RAGU_INSTRUMENTATION_APK:?RAGU_INSTRUMENTATION_APK is required}
CHECKS_DIR=${RAGU_CHECKS_DIR:?RAGU_CHECKS_DIR is required}
ARTIFACTS_ROOT=${RAGU_CHECK_ARTIFACTS:-$RAGU_ANDROID_HOME/checks/artifacts}
RUN_ID="emulator-$(date -u +%Y%m%dT%H%M%SZ)-$$"
ARTIFACT_DIR="$ARTIFACTS_ROOT/$RUN_ID"
EMULATOR_LOG="$ARTIFACT_DIR/emulator.log"
EMU_PID=""
STARTED_EMULATOR=0
BOOT_TIMEOUT=${RAGU_EMULATOR_BOOT_TIMEOUT:-240}

mkdir -p "$ARTIFACT_DIR" "$ANDROID_USER_HOME" "$RAGU_ANDROID_HOME/checks/locks"
export ANDROID_USER_HOME ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd" RAGU_ANDROID_HOME

adb_cmd() {
  adb -s "$SERIAL" "$@"
}

capture_failure() {
  echo "emulator-check: capturing failure artifacts in $ARTIFACT_DIR" >&2
  if command -v adb >/dev/null 2>&1 && adb -s "$SERIAL" get-state >/dev/null 2>&1; then
    adb -s "$SERIAL" exec-out screencap -p > "$ARTIFACT_DIR/screenshot.png" 2>/dev/null || true
    adb -s "$SERIAL" shell uiautomator dump /sdcard/ragu-failure.xml >/dev/null 2>&1 || true
    adb -s "$SERIAL" exec-out cat /sdcard/ragu-failure.xml > "$ARTIFACT_DIR/window.xml" 2>/dev/null || true
    adb -s "$SERIAL" logcat -d -v threadtime > "$ARTIFACT_DIR/logcat.txt" 2>/dev/null || true
    adb -s "$SERIAL" shell dumpsys activity activities > "$ARTIFACT_DIR/activity.txt" 2>/dev/null || true
  fi
  cp "$EMULATOR_LOG" "$ARTIFACT_DIR/emulator.log" 2>/dev/null || true
}

stop_emulator() {
  if [ "$STARTED_EMULATOR" = 1 ]; then
    adb_cmd emu kill >/dev/null 2>&1 || true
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
    echo "emulator-check: creating AVD $AVD_NAME"
    printf 'no\n' | avdmanager create avd --force --name "$AVD_NAME" \
      --package 'system-images;android-37.0;google_apis;arm64-v8a' \
      --device pixel_8_pro >> "$ARTIFACT_DIR/avdmanager.log" 2>&1
    config="$ANDROID_USER_HOME/avd/$AVD_NAME.avd/config.ini"
    sed -i -E \
      -e 's/^disk\.dataPartition\.size=.*/disk.dataPartition.size=32G/' \
      -e 's/^hw\.cpu\.ncore=.*/hw.cpu.ncore=8/' \
      -e 's/^hw\.ramSize=.*/hw.ramSize=12288/' "$config"
  fi

  adb start-server >/dev/null 2>&1 || true
  if adb devices | awk '{print $1}' | grep -qx "$SERIAL"; then
    echo "emulator-check: $SERIAL is already running; stop it before running the locked check" >&2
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
      echo "emulator-check: emulator exited before boot" >&2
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
    echo "emulator-check: timed out waiting for $SERIAL to boot" >&2
    tail -80 "$EMULATOR_LOG" >&2 || true
    exit 1
  fi
  echo "emulator-check: $SERIAL booted"
}

configure_device() {
  for key in window_animation_scale transition_animation_scale animator_duration_scale; do
    adb_cmd shell settings put global "$key" 0 >/dev/null 2>&1 || true
  done
  adb_cmd shell svc power stayon true >/dev/null 2>&1 || true
  adb_cmd shell input keyevent 82 >/dev/null 2>&1 || true
}

install_apks() {
  echo "emulator-check: installing Nix-built APK $APK"
  sha256sum "$APK" > "$ARTIFACT_DIR/apk.sha256"
  adb_cmd uninstall com.pocketpalai >/dev/null 2>&1 || true
  adb_cmd uninstall com.pocketpalai.ragu.check >/dev/null 2>&1 || true
  adb_cmd install -r -t "$APK" > "$ARTIFACT_DIR/install-app.log" 2>&1
  cat "$ARTIFACT_DIR/install-app.log"
  adb_cmd install -r -t "$TEST_APK" > "$ARTIFACT_DIR/install-test.log" 2>&1
  cat "$ARTIFACT_DIR/install-test.log"
  if ! grep -q '^Success' "$ARTIFACT_DIR/install-app.log" \
    || ! grep -q '^Success' "$ARTIFACT_DIR/install-test.log"; then
    echo "emulator-check: APK installation failed" >&2
    exit 1
  fi
  for permission in ACCESS_LOCAL_NETWORK POST_NOTIFICATIONS CAMERA RECORD_AUDIO; do
    adb_cmd shell pm grant com.pocketpalai "android.permission.$permission" \
      >/dev/null 2>&1 || true
  done
}

run_instrumentation() {
  echo "emulator-check: running on-device Ragu instrumentation"
  set +e
  adb_cmd shell am instrument -w -r \
    com.pocketpalai.ragu.check/com.pocketpalai.ragu.check.RaguDeviceInstrumentation \
    > "$ARTIFACT_DIR/instrumentation.log" 2>&1
  local status=$?
  set -e
  cat "$ARTIFACT_DIR/instrumentation.log"
  if [ "$status" -ne 0 ] \
    || ! grep -q 'INSTRUMENTATION_RESULT: status=passed' "$ARTIFACT_DIR/instrumentation.log"; then
    echo "emulator-check: instrumentation failed" >&2
    exit 1
  fi
}

main() {
  echo "emulator-check: artifacts $ARTIFACT_DIR"
  start_emulator
  configure_device
  install_apks

  echo "emulator-check: running deterministic model-free UI smoke"
  python3 "$CHECKS_DIR/ui_smoke.py" "$SERIAL" --artifacts "$ARTIFACT_DIR" \
    2>&1 | tee "$ARTIFACT_DIR/ui-smoke.log"

  run_instrumentation

  adb_cmd logcat -d -v threadtime > "$ARTIFACT_DIR/logcat.txt" 2>/dev/null || true
  if grep -q 'Process: com.pocketpalai' "$ARTIFACT_DIR/logcat.txt"; then
    echo "emulator-check: fatal exception from com.pocketpalai in logcat" >&2
    exit 1
  fi
  cp "$EMULATOR_LOG" "$ARTIFACT_DIR/emulator.log" 2>/dev/null || true
  echo "emulator-check: PASS"
}

main "$@"
