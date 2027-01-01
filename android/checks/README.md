# Android check tiers

Four Nix flake apps expose the implementation-check loop. Nix owns the
toolchain, the pinned PocketPal source and `node_modules`, and the
`pocketpal-apk` derivation; no mutable host Gradle/Yarn cache is a build input.

## Flake contract

`android/checks.nix` is standalone and returns attrsets ready to splice into
`flake.nix`:

```nix
androidChecks = import ./android/checks.nix {
  inherit nixpkgs system;
  pocketpalApk = pocketpalApk; # optional; defaults to nix/pocketpal-apk.nix
};

# in outputs:
apps = existingApps // androidChecks.apps;
packages = existingPackages // androidChecks.packages;
checks = existingChecks // androidChecks.checks;
```

`androidChecks.apps` contains `android-check-fast`, `android-check-emulator`,
`android-check-model` and `android-check-all`. `androidChecks.packages` maps
the same names to their `writeShellApplication` derivations.
`androidChecks.checks` contains `android-check-fast` (fixture + mocked-UI host
tests) and `android-check-fixture` (fixture contract only).

After wiring, the commands are:

```sh
nix run .#android-check-fast
nix run .#android-check-emulator
nix run .#android-check-model
nix run .#android-check-all
```

## Tiers

### fast

Runs inside Nix (`checks.android-check-fast`) and prints its report:

1. `fixture_check.py` validates the committed fixture manifests/databases:
   schema/layout/embedder, 4096-dimensional int8 vectors, ranked query paths,
   mail metadata, FTS queries and `foreign_key_check`.
2. Jest runs the deterministic mocked-UI (`DocumentsScreen`) and grounding
   host tests against a merged pinned upstream source + `pocketpal/` overlay
   using the read-only Nix `node_modules`. No emulator, model or network.

### emulator

Acquires the exclusive project-local AVD lock (`.android/checks/locks/avd.lock`)
with `with_avd_lock.py` (`fcntl.flock`, inherited across exec), then:

1. Creates `ragu-arm64` under `$RAGU_ANDROID_HOME/home/.android` if missing,
   starts a headless API 37 ARM64 emulator (`-no-snapshot -no-window`,
   `-camera-back none -camera-front none` for the upstream Android 17 CameraX
   issue) and waits for boot.
2. Installs the Nix-built `pocketpalApk` (`app-prod-debug.apk`) and the
   lightweight reflection instrumentation APK built by `checks.nix` from
   `instrumentation/` (signed with the pinned upstream debug keystore; no
   androidx.test/Gradle dependency).
3. Runs a deterministic model-free UI smoke (`ui_smoke.py`): clear onboarding
   -> skip -> chat home -> Models screen -> `Available to Download` -> known
   built-in model card; asserts the process stays alive and no
   `Process: com.pocketpalai` fatal exception is in logcat.
4. Runs the on-device instrumentation against the installed app's native
   `com.pocketpalai.ragu.*` classes: fixture import, metadata, 4096-d search,
   scopes, FTS, invalid import atomicity and delete idempotence.
5. Saves logs always and a screenshot + UI dump + logcat on failure under
   `.android/checks/artifacts/emulator-<timestamp>-<pid>/`.
6. Always stops the emulator on exit and releases the lock; the shared adb
   server is left alone so another device run is not interrupted.

### model

Explicit on-demand real-model check. It never puts a model in the Nix store
and never downloads one. It requires a private GGUF under
`$RAGU_MODEL_DIR` (default `.android/models`) or `RAGU_GGUF_MODEL`, holds the
same exclusive AVD lock, and delegates to task #7's harness at
`android/model-check/run.sh`, `run.py`, `run_android.sh`, `run-model-check.sh`,
`check.sh` or `check.py` (override with `RAGU_MODEL_CHECK_SCRIPT`). If an adb
device is attached it uses it (`ANDROID_SERIAL`); otherwise it starts the same
headless AVD under the lock and stops it afterwards. Arguments after `--` are
forwarded; the harness receives `RAGU_MODEL_CHECK_MODE` (default `all`),
`RAGU_GGUF_MODEL`, `MODEL`, `MODEL_DIR`, `POCKETPAL_APK`, `ANDROID_SERIAL`,
`RAGU_REPO_ROOT` and the Android toolchain environment. Results/logs go to
`.android/checks/artifacts/model-<timestamp>-<pid>/model.log` (plus failure
screenshot/logcat/emulator log). The wrapper has no exact-text assertions; #7
owns GGUF parity and real-chat smoke assertions.

### all

Runs `fast`, then `emulator`, then `model`, stopping on the first failing
tier. Use `android-check-model` separately to pass mode flags.

## Environment and mutable state

| Variable | Default |
|---|---|
| `RAGU_ANDROID_HOME` | `$PWD/.android` |
| `RAGU_CHECK_ARTIFACTS` | `$RAGU_ANDROID_HOME/checks/artifacts` |
| `RAGU_ANDROID_AVD_NAME` | `ragu-arm64` |
| `RAGU_EMULATOR_PORT` | `5554` |
| `RAGU_EMULATOR_BOOT_TIMEOUT` | `240` (seconds) |
| `RAGU_MODEL_DIR` | `$RAGU_ANDROID_HOME/models` |
| `RAGU_MODEL_CHECK_MODE` | `all` |
| `RAGU_MODEL_CHECK_SCRIPT` | first `android/model-check/run.{sh,py}`, `run_android.sh`, `run-model-check.sh` or `check.{sh,py}` |

Only AVDs (`.android/home/.android/avd`), private GGUF models
(`.android/models`), document indexes (`.android/*.db` or imported fixtures)
and test artifacts (`.android/checks/artifacts`) are mutable project-local
state. None of them are inputs to `nix build .#pocketpal-apk`, the fast check
or the instrumentation APK derivation.
