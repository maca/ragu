# PocketPal Gradle dependency lock

Upstream source: PocketPal 1.25.1, commit `d09af07c93bd8af8fba44236ccb39ba0e63be79e` (the `.android/pocketpal` research checkout; tag `v1.25.1` is `f83a9095fc24`).

This directory owns:
- `init.gradle` — pins library subprojects to the Nix Android SDK versions from `android.nix` (NDK `27.3.13750724`, build-tools `37.0.0`, compileSdk `37`, CMake `4.1.2`) so AGP never attempts to download SDK components into the read-only Nix SDK.
- `deps.json` — compressed nixpkgs mitm-cache Gradle dependency lock (3,774 URLs, ~355 KiB). Recorded with Gradle 9.4.1 from the Nix Gradle wrapper, JDK 17, a fresh `GRADLE_USER_HOME`, the Nix Android SDK, and the pinned source + `node_modules`. It covers Gradle configuration, the included React Native Gradle plugin build, the Gradle Plugin Portal, Google Maven, Maven Central, Kotlin/KAPT/codegen, compile/dex tasks, `phonon-android-0.4.0-r2.zip`, library debug runtime/compile/annotation classpath resolution, the Prefab CLI (`com.google.prefab:cli:2.1.0`), and onnxruntime's `extractLibs` AAR (`com.microsoft.onnxruntime:onnxruntime-android:1.24.3`).

`nix/pocketpal-gradle.nix` feeds this lock through `gradle.fetchDeps` (not raw `mitm-cache.fetch`, since `deps.json` is in nixpkgs' compressed Gradle lock format) and exposes the result as `gradleDeps` / `mitmCache`.

## Validated clean offline replay

All of the following succeeded with a fresh `HOME`/`GRADLE_USER_HOME` and only `mitm-cache replay` serving the recorded cache (any unrecorded URL would have returned 404):

- Clean source tree extracted from `nix/pocketpal-js.nix`'s `src`, plus its `nodeModules` (copied writable), plus the dummy CI `android/app/google-services.json` and `.env`.
- `nix-build` of `pocketpalGradle.gradleDeps` succeeded; all 3,774 `fetchurl` hashes in the compressed lock matched upstream.
- Gradle replay:

  ```sh
  gradle \
    :app:compileProdDebugJavaWithJavac \
    :app:dexBuilderProdDebug \
    :app:mergeExtDexProdDebug \
    :app:mergeLibDexProdDebug \
    :pocketpalai_react-native-speech-phonon:fetchPhononBinaries \
    --no-daemon --console=plain \
    --init-script nix/pocketpal/gradle/init.gradle \
    -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=$PORT \
    -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=$PORT \
    -Djavax.net.ssl.trustStore="$MITM/keystore" \
    -Djavax.net.ssl.trustStorePassword=changeit \
    -Djavax.net.ssl.trustStoreType=PKCS12 \
    -Djava.io.tmpdir="$MITM/tmp" \
    -Dorg.gradle.project.android.aapt2FromMavenOverride="$ANDROID_HOME/build-tools/37.0.0/aapt2"
  ```

  Result: `BUILD SUCCESSFUL in 4m 19s` (703 tasks), including Kotlin compilation, Java/KAPT, Metro bundle, Hermes, dex merging, and Phonon download.

## Full Nix offline APK build

`nix-build` of `nix/pocketpal-apk.nix` with only the fixed-output `nodeModules` and this lock in the store completed offline:

- `gradle :app:assembleProdDebug` → `BUILD SUCCESSFUL in 23m 48s`, 938 tasks, including CMake/NDK builds for llama.rn (all declared variants, arm64-v8a + x86_64), whisper.rn, reanimated/worklets, Nitro modules, vision-camera, appmodules, PNG/JS/Hermes bundling, dexing, signing, and APK packaging.
- Produced `/nix/store/780fa9zfrxrb3jplk93li4z8n0ijrjpc-pocketpal-apk-1.25.1/app-prod-debug.apk` (390,636,282 bytes; `com.pocketpalai` version 1.25.1/163, debug signed).

The additional lock entries beyond the initial compile/dex recording were recorded by resolving every library project's non-test debug classpaths, configuring `react-native-nitro-modules` for arm64-v8a, and running `:onnxruntime-react-native:extractLibs`.

Disposable artifacts from these validation runs (under ignored `.android/`):
- Raw MITM records: `.android/tmp/pprec-mitm/out.json` (610 KiB, initial compile/dex recording), `.android/tmp/merged-out.json` (650 KiB, merged record used for this lock), and supplementary records under `.android/tmp/ppextend-out2.json`, `.android/tmp/ppextend-out3.json`, `.android/tmp/ppextend-mitm/out.json`.
- Clean replay tree: `.android/tmp/ppreplay`, replay log `.android/tmp/ppreplay.log`; full Nix build log `/tmp/pocketpal-apk-build.log`.

## Regenerating `deps.json`

1. Prepare a writable clean copy of the pinned source with the pinned `node_modules` and the dummy CI `google-services.json` / `.env` files (not from the Nix store for this recording step; `.android/tmp/pprec` is a disposable source copy used previously).
2. Generate a CA and Java truststore:

   ```sh
   openssl genrsa -out "$MITM/ca.key" 2048
   openssl req -x509 -new -nodes -key "$MITM/ca.key" -sha256 -days 3 \
     -out "$MITM/ca.cer" -subj "/C=AL/ST=a/L=a/O=a/OU=a/CN=example.org"
   keytool -importcert -noprompt -alias mitm -file "$MITM/ca.cer" \
     -keystore "$MITM/keystore" -storepass changeit -storetype PKCS12
   ```

3. Start the recorder. Important: the `mitm-cache` process itself must keep the ambient system/Nix CA in `SSL_CERT_FILE`; setting `SSL_CERT_FILE`/`NIX_SSL_CERT_FILE` to `ca.cer` before starting it makes its own upstream TLS verification fail and it silently answers 404. Export those only in the Gradle child environment after the proxy starts.

   ```sh
   mitm-cache -l127.0.0.1:$PORT -o "$MITM/out.json" record \
     --reject '\.(md5|sha(1|256|512:?):?)$' \
     --forget-redirects-from '.*' \
     --record-text '/maven-metadata\.xml$' &
   ```

   Wait for the port, then run the same Gradle command as above with a fresh `GRADLE_USER_HOME` and proxy/truststore flags. Wait for `BUILD SUCCESSFUL`, send `SIGINT` to the recorder, and wait for the process to exit so `out.json` is flushed.

4. Compress the raw record with the pinned nixpkgs script into this directory:

   ```sh
   python3 /tmp/nixpkgs-src/pkgs/development/tools/build-managers/gradle/compress-deps-json.py \
     "$MITM/out.json" nix/pocketpal/gradle/deps.json
   ```

   (On a normal nixpkgs checkout use `pkgs/development/tools/build-managers/gradle/compress-deps-json.py`.)

5. Build `pocketpalGradle.gradleDeps` and repeat the clean replay above before committing. `depsLocked` becomes true as soon as `deps.json` exists; it was set to true only after the clean replay succeeded.
