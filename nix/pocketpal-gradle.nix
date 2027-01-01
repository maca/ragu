# Nix-only Gradle/Maven dependency provisioning for the pinned PocketPal Android build.
#
# Upstream source is pinned to PocketPal 1.25.1 at commit
# d09af07c93bd8af8fba44236ccb39ba0e63be79e (tag v1.25.1 is f83a9095fc24;
# the research checkout .android/pocketpal was at d09af07c...).
#
# Returned attrsets (call as `import ./pocketpal-gradle.nix { inherit nixpkgs system; }`):
#
#   pocketpalRev       Upstream commit this Gradle dependency lock targets.
#   gradle             Gradle 9.4.1 built by nixpkgs `gradle-packages.mkGradle`
#                      with the distribution SHA-256 from gradle-wrapper.properties
#                      (2ab2958f...). This replaces ./gradlew's wrapper download.
#   gradleInitScript   Path to `nix/pocketpal/gradle/init.gradle`, which pins
#                      library subprojects to the root project's Nix-provided
#                      NDK/build-tools/compileSdk/CMake versions.
#   gradleDeps         Nix dependency cache produced by gradle.fetchDeps from
#                      the compressed mitm-cache lock
#                      `nix/pocketpal/gradle/deps.json`. This is the replayable
#                      HTTP cache for Gradle/Maven (including the Gradle plugin
#                      portal and the Phonon GitHub release asset).
#   mitmCache          Alias for gradleDeps, to pass directly as the `mitmCache`
#                      attribute of the consuming mkDerivation.
#   depsLocked         Whether `nix/pocketpal/gradle/deps.json` is present. If
#                      false, gradleDeps and mitmCache throw an explicit error.
#   env                Attrs to merge into the consuming derivation/env:
#                      GRADLE_OPTS. The caller must supply the writable
#                      GRADLE_USER_HOME used by the Gradle setup hook.
#
# Integration contract for nix/pocketpal-apk.nix:
#   - Use `gradle` (not ./gradlew, whose wrapper would download Gradle).
#   - Put `gradle` in nativeBuildInputs and set `mitmCache = gradleDeps;`.
#   - Set `gradleInitScript = "${pocketpalGradle.gradleInitScript}";` or add
#     `--init-script` to Gradle args. The nixpkgs Gradle setup hook provides
#     --offline when no mitmCache is present, and the mitm-cache replay proxy
#     otherwise; both keep the build network-free.
#   - Provide upstream's required config files without touching source:
#     android/app/google-services.json (dummy from .github/workflows/ci.yml)
#     and .env (dummy from .github/workflows/ci.yml).
#   - Gradle 9.4.1 requires JDK 17+ (android.nix supplies JDK 17). The Nix
#     Android SDK supplies platform android-37.0, build-tools 37.0.0, NDK
#     27.3.13750724 and CMake 4.1.2; init.gradle pins subprojects to these.
#   - The final build target validated online is `:app:assembleProdDebug`
#     (also `:app:dexBuilderProdDebug`, `:app:mergeExtDexProdDebug`,
#     `:app:mergeLibDexProdDebug`, `:app:compileProdDebugJavaWithJavac`, and
#     `:pocketpalai_react-native-speech-phonon:fetchPhononBinaries`).
#
# Dependency lock:
#   `nix/pocketpal/gradle/deps.json` is a compressed nixpkgs mitm-cache Gradle
#   dependency lock recorded for the pinned source with a fresh
#   GRADLE_USER_HOME. It covers configuration, codegen, compile, dex merging
#   and Phonon asset download; see `nix/pocketpal/gradle/README.md` for the
#   recording and clean offline replay commands.
{ nixpkgs, system, pocketpalRev ? "d09af07c93bd8af8fba44236ccb39ba0e63be79e" }:

let
  pkgs = import nixpkgs {
    inherit system;
    config = {
      allowUnfree = true;
      android_sdk.accept_license = true;
    };
  };

  depsFile = ./pocketpal/gradle/deps.json;
  depsLocked = builtins.pathExists depsFile;

  gradle = (pkgs.gradle-packages.mkGradle {
    version = "9.4.1";
    hash = "sha256-KrKVjyoeURIMMmytbzhRU7sR7pOzwhbF/M6/37t+xss=";
    defaultJava = pkgs.jdk17;
  }).wrapped;

  gradleDeps = if depsLocked then
    gradle.fetchDeps {
      pkg = { pname = "pocketpal"; };
      data = builtins.fromJSON (builtins.readFile depsFile);
    }
  else
    throw "nix/pocketpal-gradle.nix: nix/pocketpal/gradle/deps.json is missing; run the lock generation in nix/pocketpal/gradle/README.md on a machine with network access.";

  initScript = ./pocketpal/gradle/init.gradle;
in {
  inherit pocketpalRev gradle initScript depsLocked gradleDeps;
  gradleInitScript = initScript;
  mitmCache = gradleDeps;
  env = {
    GRADLE_OPTS = "-Dorg.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m";
  };
}
