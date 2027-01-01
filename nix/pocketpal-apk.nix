# Baseline stock PocketPal 1.25.1 Android prodDebug APK, built offline from
# pinned Nix inputs.
#
# Import as:
#
#   pocketpalApk = import ./nix/pocketpal-apk.nix { inherit nixpkgs system; };
#
# The imported value is a derivation. Its output directory contains:
#
#   app-prod-debug.apk
#   nix-support/hydra-build-products
#
# The derivation pins the upstream source revision through
# nix/pocketpal-js.nix, consumes its prebuilt (read-only) node_modules, and
# consumes the Gradle dependency lock and Nix Gradle/JDK/SDK from
# nix/pocketpal-gradle.nix. It builds `:app:assembleProdDebug` with no
# network access: Gradle/Maven/Phonon downloads are served from the fixed
# mitm-cache store closure, and native compilation uses only the Nix Android
# SDK/NDK, CMake and Ninja. Node/Yarn/Gradle homes are created inside the
# build directory; neither `.android/` nor any mutable host cache is read.
{ nixpkgs, system }:

let
  pkgs = import nixpkgs {
    inherit system;
    config = {
      allowUnfree = true;
      android_sdk.accept_license = true;
    };
  };

  pocketpalJs = import ./pocketpal-js.nix { inherit pkgs; };
  pocketpalGradle = import ./pocketpal-gradle.nix { inherit nixpkgs system; };

  androidComposition = pkgs.androidenv.composeAndroidPackages {
    platformVersions = [ "37.0" ];
    buildToolsVersions = [ "37.0.0" ];
    includeNDK = true;
    ndkVersions = [ "27.3.13750724" ];
    includeCmake = true;
    cmakeVersions = [ "4.1.2" ];
    includeEmulator = false;
    includeSystemImages = false;
  };
  androidSdk = androidComposition.androidsdk;
  androidSdkRoot = "${androidSdk}/libexec/android-sdk";
  jdk = pkgs.jdk17;

  patchPackageVersion = "8.0.1";
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "pocketpal-apk";
  version = pocketpalJs.version;

  src = pocketpalJs.src;

  nativeBuildInputs = [
    pocketpalGradle.gradle
    jdk
    androidSdk
    pkgs.nodejs_22
    pkgs.yarn
    pkgs.python3
    pkgs.cacert
  ];

  mitmCache = pocketpalGradle.gradleDeps;
  gradleInitScript = pocketpalGradle.gradleInitScript;

  ANDROID_HOME = androidSdkRoot;
  ANDROID_SDK_ROOT = androidSdkRoot;
  ANDROID_NDK_ROOT = "${androidSdkRoot}/ndk-bundle";
  ANDROID_NDK_HOME = "${androidSdkRoot}/ndk-bundle";
  JAVA_HOME = jdk.home;
  GRADLE_OPTS = "${pocketpalGradle.env.GRADLE_OPTS} -Dorg.gradle.project.android.aapt2FromMavenOverride=${androidSdkRoot}/build-tools/37.0.0/aapt2";

  dontFixup = true;

  preConfigure = ''
    export HOME="$PWD/.nix-home"
    export ANDROID_USER_HOME="$PWD/.android-user-home"
    export GRADLE_USER_HOME="$PWD/.gradle-user-home"
    export XDG_CACHE_HOME="$PWD/.cache"
    mkdir -p "$HOME" "$ANDROID_USER_HOME" "$GRADLE_USER_HOME" "$XDG_CACHE_HOME"
    export PATH="${androidSdkRoot}/cmake/4.1.2/bin:${androidSdkRoot}/platform-tools:$PATH"
  '';

  buildPhase = ''
    runHook preBuild

    cp -a ${pocketpalJs.nodeModules} node_modules
    chmod -R u+w node_modules

    cp -a ${../pocketpal}/. .
    chmod -R u+w .

    test -f node_modules/patch-package/package.json
    node -e 'if (require("./node_modules/patch-package/package.json").version !== "${patchPackageVersion}") process.exit(1)'

    cat > android/app/google-services.json <<'EOF'
    {
      "project_info": {
        "project_number": "000000000000",
        "project_id": "dummy-project-for-ci",
        "storage_bucket": "dummy-project-for-ci.appspot.com"
      },
      "client": [{
        "client_info": {
          "mobilesdk_app_id": "1:000000000000:android:0000000000000000",
          "android_client_info": {
            "package_name": "com.pocketpalai"
          }
        },
        "api_key": [{
          "current_key": "dummy-api-key-for-ci-builds"
        }]
      }]
    }
    EOF

    cat > .env <<'EOF'
    FIREBASE_FUNCTIONS_URL=https://dummy-firebase-url.com

    # PalsHub/Supabase Configuration
    SUPABASE_URL=https://dummy-supabase-url.supabase.co
    SUPABASE_ANON_KEY=dummy-anon-key-for-ci-builds
    PALSHUB_API_BASE_URL=https://dummy-palshub-api.com

    # App Configuration
    APP_URL=pocketpal://app

    # Feature Flags (true/false)
    ENABLE_PALSHUB_INTEGRATION=true
    ENABLE_AUTHENTICATION=true
    ENABLE_OFFLINE_MODE=true

    # Google Sign-In Configuration
    GOOGLE_IOS_CLIENT_ID=dummy-ios-client-id.apps.googleusercontent.com
    GOOGLE_WEB_CLIENT_ID=dummy-web-client-id.apps.googleusercontent.com
    EOF

    VARIANTS=$(node scripts/verify-android-payload.js --print-variants)
    test -n "$VARIANTS"
    export ORG_GRADLE_PROJECT_rnllamaBuildFromSource=true
    export ORG_GRADLE_PROJECT_rnllamaVariants="$VARIANTS"

    pushd android
    gradle \
      :app:assembleProdDebug \
      -Dorg.gradle.project.android.aapt2FromMavenOverride="${androidSdkRoot}/build-tools/37.0.0/aapt2"
    popd

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    apk="android/app/build/outputs/apk/prod/debug/app-prod-debug.apk"
    test -f "$apk"

    mkdir -p "$out/nix-support"
    cp "$apk" "$out/app-prod-debug.apk"
    echo "file binary-dist \"$out/app-prod-debug.apk\"" > "$out/nix-support/hydra-build-products"

    runHook postInstall
  '';

  passthru = {
    inherit (pocketpalJs) version rev src nodeModules;
    inherit (pocketpalGradle) gradleDeps;
    androidSdk = androidSdkRoot;
    jdk = jdk.home;
    nodejs = pkgs.nodejs_22;
    apkName = "app-prod-debug.apk";
  };
}
