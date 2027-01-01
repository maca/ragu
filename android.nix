{ nixpkgs, system }:

let
  pkgs = import nixpkgs {
    inherit system;
    config = {
      allowUnfree = true;
      android_sdk.accept_license = true;
    };
  };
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
  jdk = pkgs.jdk17;
in
pkgs.mkShell rec {
  name = "ragu-android";
  packages = [
    androidSdk
    jdk
    pkgs.nodejs_22
    pkgs.yarn
  ];

  ANDROID_HOME = "${androidSdk}/libexec/android-sdk";
  ANDROID_SDK_ROOT = ANDROID_HOME;
  ANDROID_NDK_ROOT = "${ANDROID_HOME}/ndk-bundle";
  JAVA_HOME = jdk.home;
  GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${ANDROID_HOME}/build-tools/37.0.0/aapt2";

  shellHook = ''
    export RAGU_ANDROID_HOME="''${RAGU_ANDROID_HOME:-$PWD/.android}"
    export HOME="$RAGU_ANDROID_HOME/home"
    export ANDROID_USER_HOME="$HOME/.android"
    export GRADLE_USER_HOME="$HOME/.gradle"
    export YARN_CACHE_FOLDER="$HOME/.cache/yarn"
    export npm_config_cache="$HOME/.cache/npm"
    export PATH="$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
    export PATH="$(echo "$ANDROID_HOME/cmake/"*/bin):$PATH"
    mkdir -p "$ANDROID_USER_HOME" "$GRADLE_USER_HOME" "$YARN_CACHE_FOLDER" "$npm_config_cache"
  '';
}
