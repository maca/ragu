# Android implementation-check tier contracts.
#
# Import as:
#
#   androidChecks = import ./android/checks.nix {
#     inherit nixpkgs system;
#     pocketpalApk = pocketpalApk; # optional; defaults to nix/pocketpal-apk.nix
#   };
#
# Exposed attrsets for flake.nix:
#
#   androidChecks.apps
#     android-check-fast      { type = "app"; program = ".../bin/android-check-fast"; }
#     android-check-emulator  { type = "app"; program = ".../bin/android-check-emulator"; }
#     android-check-model     { type = "app"; program = ".../bin/android-check-model"; }
#     android-check-all       { type = "app"; program = ".../bin/android-check-all"; }
#   androidChecks.packages
#     the same four writeShellApplication derivations, keyed identically
#   androidChecks.checks
#     android-check-fast      deterministic fixture + mocked-UI host check
#     android-check-fixture   fixture contract check only
#
# Splice with:
#
#   apps = existingApps // androidChecks.apps;
#   packages = existingPackages // androidChecks.packages;
#   checks = existingChecks // androidChecks.checks;
#
# Only AVDs, private GGUF models, document indexes and artifacts are mutable
# project-local state under $RAGU_ANDROID_HOME (default $PWD/.android). None
# are build inputs in this file: the APK, merged test source and host
# node_modules all come from pinned Nix derivations.
{ nixpkgs
, system
, pocketpalApk ? (import ../nix/pocketpal-apk.nix { inherit nixpkgs system; })
}:

let
  pkgs = import nixpkgs {
    inherit system;
    config = {
      allowUnfree = true;
      android_sdk.accept_license = true;
    };
  };

  # Keep this composition in sync with android.nix so the already-realised
  # emulator/system image/build-tools store paths are reused.
  androidComposition = pkgs.androidenv.composeAndroidPackages {
    platformVersions = [ "37.0" ];
    buildToolsVersions = [ "37.0.0" ];
    includeEmulator = "if-supported";
    includeSystemImages = true;
    systemImageTypes = [ "google_apis" ];
    abiVersions = [ "arm64-v8a" ];
    includeNDK = true;
    ndkVersions = [ "27.3.13750724" ];
  };
  androidSdk = androidComposition.androidsdk;
  androidSdkRoot = "${androidSdk}/libexec/android-sdk";
  jdk = pkgs.jdk17;

  fixtureCheck = pkgs.runCommand "android-check-fixture" {
    nativeBuildInputs = [ pkgs.python312 ];
  } ''
    set -euo pipefail
    mkdir -p "$out"
    python3 ${./checks/fixture_check.py} \
      ${./fixtures/ragu-fixture.db} ${./fixtures/fixture.json} \
      ${../pocketpal/android/app/src/androidTest/assets/ragu-fixture.db} \
      ${../pocketpal/android/app/src/androidTest/assets/fixture.json} \
      ${../pocketpal/android/app/src/test/resources/ragu-fixture-host.db} \
      ${../pocketpal/android/app/src/test/resources/fixture.json} \
      > "$out/report.txt"
  '';

  pocketpalMergedSrc = pkgs.runCommand "pocketpal-check-source" { } ''
    mkdir -p "$out"
    cp -a ${pocketpalApk.src}/. "$out"/
    chmod -R u+w "$out"
    cp -a ${../pocketpal}/. "$out"/
    chmod -R u+w "$out"
  '';

  fastCheck = pkgs.stdenvNoCC.mkDerivation {
    pname = "android-check-fast";
    version = pocketpalApk.version;
    dontUnpack = true;
    nativeBuildInputs = [ pkgs.nodejs_22 pkgs.python312 pkgs.coreutils ];
    buildPhase = ''
      runHook preBuild
      set -euo pipefail
      export HOME="$TMPDIR/home"
      export XDG_CACHE_HOME="$TMPDIR/cache"
      mkdir -p "$HOME" "$XDG_CACHE_HOME" "$out"
      cp "${fixtureCheck}/report.txt" "$out/fixture-check.txt"

      cp -a ${pocketpalMergedSrc} source
      chmod -R u+w source
      ln -s ${pocketpalApk.nodeModules} source/node_modules
      cd source

      tests=$(find src/services/ragu src/screens/DocumentsScreen \
        -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) | sort)
      test -n "$tests"
      export NODE_PATH="$PWD/node_modules"
      CI=true node node_modules/jest/bin/jest.js \
        --ci --runInBand --no-cache --coverage=false \
        --runTestsByPath $tests 2>&1 | tee "$out/jest.txt"

      {
        echo '== fixture contract =='
        cat "$out/fixture-check.txt"
        echo '== mocked UI / grounding host tests =='
        cat "$out/jest.txt"
      } > "$out/report.txt"
      runHook postBuild
    '';
    installPhase = "runHook preInstall; runHook postInstall";
  };

  instrumentationApk = pkgs.stdenvNoCC.mkDerivation {
    pname = "ragu-android-check-instrumentation";
    version = "1";
    dontUnpack = true;
    nativeBuildInputs = [
      jdk
      pkgs.zip
      pkgs.findutils
      pkgs.coreutils
      pkgs.bash
    ];
    buildPhase = ''
      runHook preBuild
      set -euo pipefail
      export HOME="$TMPDIR/home"
      export JAVA_HOME="${jdk}"
      export PATH="${jdk}/bin:$PATH"
      mkdir -p "$HOME" "$out"
      build="$TMPDIR/instrumentation-build"
      mkdir -p "$build/src/com/pocketpalai/ragu/check" \
        "$build/gen" "$build/classes" "$build/dexout" "$build/assets"
      cp ${./checks/instrumentation/AndroidManifest.xml} "$build/AndroidManifest.xml"
      cp ${./checks/instrumentation/java/com/pocketpalai/ragu/check/RaguDeviceInstrumentation.java} \
        "$build/src/com/pocketpalai/ragu/check/RaguDeviceInstrumentation.java"
      cp ${./fixtures/ragu-fixture.db} "$build/assets/ragu-fixture.db"
      cp ${./fixtures/fixture.json} "$build/assets/fixture.json"

      pushd "$build"
      bt="${androidSdkRoot}/build-tools/37.0.0"
      jar="${androidSdkRoot}/platforms/android-37.0/android.jar"
      test -x "$bt/aapt2"
      test -f "$jar"
      "$bt/aapt2" link \
        -o "$build/base.apk" \
        -I "$jar" \
        --manifest "$build/AndroidManifest.xml" \
        --java "$build/gen" \
        --min-sdk-version 24 \
        --target-sdk-version 36 \
        -A "$build/assets"
      "${jdk}/bin/javac" -source 8 -target 8 -cp "$jar" -d "$build/classes" \
        $(find "$build/src" -name '*.java' | sort)
      "$bt/d8" --min-api 24 --lib "$jar" --output "$build/dexout" \
        $(find "$build/classes" -name '*.class' | sort)
      cp "$build/base.apk" "$build/unsigned.apk"
      (cd "$build/dexout" && zip -q "$build/unsigned.apk" classes.dex)
      "$bt/zipalign" -f 4 "$build/unsigned.apk" "$build/aligned.apk"
      "$bt/apksigner" sign \
        --ks ${pocketpalApk.src}/android/app/debug.keystore \
        --ks-pass pass:android \
        --key-pass pass:android \
        --ks-key-alias androiddebugkey \
        --out "$out/ragu-check-instrumentation.apk" \
        "$build/aligned.apk"
      "$bt/apksigner" verify "$out/ragu-check-instrumentation.apk"
      popd
      runHook postBuild
    '';
    installPhase = "runHook postInstall";
  };

  androidEnv = ''
    export ANDROID_HOME="${androidSdkRoot}"
    export ANDROID_SDK_ROOT="${androidSdkRoot}"
    export ANDROID_NDK_ROOT="${androidSdkRoot}/ndk-bundle"
    export JAVA_HOME="${jdk}"
    export PATH="${androidSdk}/bin:${androidSdkRoot}/emulator:${androidSdkRoot}/platform-tools:${androidSdkRoot}/cmdline-tools/23.0/bin:${androidSdkRoot}/build-tools/37.0.0:${jdk}/bin:$PATH"
    export RAGU_CHECKS_DIR="${./checks}"
    export RAGU_INSTRUMENTATION_APK="${instrumentationApk}/ragu-check-instrumentation.apk"
    export RAGU_POCKETPAL_APK="${pocketpalApk}/app-prod-debug.apk"
    export RAGU_REPO_ROOT="''${RAGU_REPO_ROOT:-$PWD}"
    export RAGU_ANDROID_HOME="''${RAGU_ANDROID_HOME:-$RAGU_REPO_ROOT/.android}"
    export HOME="$RAGU_ANDROID_HOME/home"
    export ANDROID_USER_HOME="$HOME/.android"
    export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
    mkdir -p "$HOME" "$ANDROID_USER_HOME" "$RAGU_ANDROID_HOME/checks/locks"
  '';

  fastApp = pkgs.writeShellApplication {
    name = "android-check-fast";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      cat "${fastCheck}/report.txt"
    '';
  };

  emulatorApp = pkgs.writeShellApplication {
    name = "android-check-emulator";
    runtimeInputs = [
      pkgs.bash
      pkgs.coreutils
      pkgs.findutils
      pkgs.gnugrep
      pkgs.gnused
      pkgs.jdk17
      pkgs.python312
      androidSdk
    ];
    text = ''
      ${androidEnv}
      exec python3 "${./checks/with_avd_lock.py}" \
        "$RAGU_ANDROID_HOME/checks/locks/avd.lock" \
        bash "${./checks/scripts/emulator-check.sh}" "$@"
    '';
  };

  modelApp = pkgs.writeShellApplication {
    name = "android-check-model";
    runtimeInputs = [
      pkgs.bash
      pkgs.coreutils
      pkgs.findutils
      pkgs.gnugrep
      pkgs.gnused
      pkgs.jdk17
      pkgs.python312
      androidSdk
    ];
    text = ''
      ${androidEnv}
      exec python3 "${./checks/with_avd_lock.py}" \
        "$RAGU_ANDROID_HOME/checks/locks/avd.lock" \
        bash "${./checks/scripts/model-check.sh}" "$@"
    '';
  };

  allApp = pkgs.writeShellApplication {
    name = "android-check-all";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      echo "==> android-check-fast"
      "${fastApp}/bin/android-check-fast"
      echo "==> android-check-emulator"
      "${emulatorApp}/bin/android-check-emulator"
      echo "==> android-check-model"
      "${modelApp}/bin/android-check-model"
      echo "android-check-all: PASS"
    '';
  };

in {
  apps = {
    android-check-fast = {
      type = "app";
      program = "${fastApp}/bin/android-check-fast";
    };
    android-check-emulator = {
      type = "app";
      program = "${emulatorApp}/bin/android-check-emulator";
    };
    android-check-model = {
      type = "app";
      program = "${modelApp}/bin/android-check-model";
    };
    android-check-all = {
      type = "app";
      program = "${allApp}/bin/android-check-all";
    };
  };

  packages = {
    android-check-fast = fastApp;
    android-check-emulator = emulatorApp;
    android-check-model = modelApp;
    android-check-all = allApp;
  };

  checks = {
    android-check-fast = fastCheck;
    android-check-fixture = fixtureCheck;
  };
}
