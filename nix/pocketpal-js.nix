# JavaScript dependency closure for PocketPal 1.25.1, pinned to upstream commit
# d09af07c93bd8af8fba44236ccb39ba0e63be79e (a-ghorbani/pocketpal-ai).
#
# Integration contract
# --------------------
# Import as:
#
#   pocketpalJs = import ./nix/pocketpal-js.nix { inherit pkgs; };
#
# Returned attrsets:
#
#   version                  "1.25.1"
#   rev                      pinned upstream git commit
#   src                      fetched PocketPal source tree at `rev`
#   openclHeadersRev         pinned KhronosGroup/OpenCL-Headers commit
#   openclHeaders            fetched OpenCL-Headers source tree
#   enrichedMarkdownVendor   fixed-output store tree containing the vendored
#                            tree-sitter runtime and grammars required by
#                            react-native-enriched-markdown's gradle build
#   yarnOfflineCache         `fetchYarnDeps` cache for package.json/yarn.lock
#   nodeModules              derivation whose $out is the complete
#                            `node_modules` directory. It is installed offline
#                            from `yarnOfflineCache`, with patch-package patches
#                            applied, the pinned OpenCL headers placed at
#                            llama.rn/third_party/OpenCL-Headers, and the
#                            enriched-markdown vendor tree installed.
#
# `nodeModules` is a store path and therefore read-only and mode 0444/0555.
# An Android/Gradle derivation must copy it into a writable build tree and
# restore write bits before running Gradle, e.g.:
#
#   cp -a ${pocketpalJs.nodeModules} "$sourceRoot/node_modules"
#   chmod -R u+w "$sourceRoot/node_modules"
#
# Gradle writes build output inside several node_modules packages. The
# `yarnOfflineCache` and `enrichedMarkdownVendor` attrsets are fixed-output
# fetches; once present in the store the `nodeModules` build itself runs
# entirely offline and never reads `.android/pocketpal/node_modules`.
#
# Project postinstall behavior is reproduced without the network:
#   * all `patches/*.patch` are applied with the locked patch-package 8.0.1;
#   * llama.rn/third_party/OpenCL-Headers is installed from the pinned fetch
#     instead of `git clone`;
#   * react-native-enriched-markdown's tree-sitter runtime and grammars are
#     installed from `enrichedMarkdownVendor`, including the `.stamp` files its
#     Gradle build checks.
# llama.rn's own postinstall download of prebuilt iOS/Android artifacts is
# deliberately not run: PocketPal builds llama.rn from source and its Android
# build excludes those prebuilt jniLibs/xcframework.
{ pkgs }:

let
  inherit (pkgs) fetchFromGitHub fetchurl fetchYarnDeps;
  inherit (pkgs) nodejs_22 yarnConfigHook;

  version = "1.25.1";
  rev = "d09af07c93bd8af8fba44236ccb39ba0e63be79e";

  src = fetchFromGitHub {
    owner = "a-ghorbani";
    repo = "pocketpal-ai";
    inherit rev;
    hash = "sha256-nT6gbvaAiQS+USkmDiKMR7mbEMHrroEpDuIrnqqmkoU=";
  };

  openclHeadersRev = "7bb4d0f409b4f8087e1a978f67f508d6fe9f2e7f";
  openclHeaders = fetchFromGitHub {
    owner = "KhronosGroup";
    repo = "OpenCL-Headers";
    rev = openclHeadersRev;
    hash = "sha256-tcN4xo/Es69uVBuGh0mDslPHJ/RpTzQBubK5cY87/og=";
  };

  enrichedMarkdownPkg = fetchurl {
    url = "https://registry.yarnpkg.com/react-native-enriched-markdown/-/react-native-enriched-markdown-1.1.1.tgz";
    hash = "sha256-LRW7nzQ34nsXHeMKx+KrLJ7rGujqqWQTgVH/vEOe8aI=";
  };

  enrichedMarkdownVendor = pkgs.stdenvNoCC.mkDerivation {
    pname = "pocketpal-enriched-markdown-vendor";
    version = "1.1.1";
    src = enrichedMarkdownPkg;

    nativeBuildInputs = [ nodejs_22 pkgs.gnutar pkgs.cacert ];

    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-yU+sb86752pISi35QBe30CPqgspobJdoTM2CaHHuAfk=";
    dontFixup = true;

    env = {
      NODE_EXTRA_CA_CERTS = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
      GIT_SSL_CAINFO = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
    };

    buildPhase = ''
      runHook preBuild
      mkdir -p app
      cp ${src}/package.json app/package.json
      INIT_CWD="$PWD/app" node postinstall.mjs
      test -f cpp/highlight/vendor/grammars/.stamp
      test -f cpp/highlight/vendor/tree-sitter/.stamp
      test -f cpp/highlight/vendor/tree-sitter/src/lib.c
      mkdir -p "$out"
      cp -a cpp/highlight/vendor/. "$out"/
      runHook postBuild
    '';
  };

  yarnOfflineCache = fetchYarnDeps {
    inherit src;
    hash = "sha256-FQDVmTDUt4IaSUsSsdyTxIPeLPOnqb5iS5KD0WJYFBI=";
  };

  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "pocketpal-node-modules";
    inherit version src;

    nativeBuildInputs = [ nodejs_22 yarnConfigHook ];

    yarnOfflineCache = yarnOfflineCache;
    dontFixup = true;

    buildPhase = ''
      runHook preBuild

      node node_modules/patch-package/index.js --error-on-fail

      mkdir -p node_modules/llama.rn/third_party
      cp -a ${openclHeaders} node_modules/llama.rn/third_party/OpenCL-Headers
      chmod -R u+w node_modules/llama.rn/third_party/OpenCL-Headers

      cp -a ${enrichedMarkdownVendor}/. node_modules/react-native-enriched-markdown/cpp/highlight/vendor/
      chmod -R u+w node_modules/react-native-enriched-markdown/cpp/highlight/vendor

      test -f node_modules/llama.rn/third_party/OpenCL-Headers/CL/cl.h
      test -f node_modules/react-native-enriched-markdown/cpp/highlight/vendor/grammars/.stamp
      test -f node_modules/react-native-enriched-markdown/cpp/highlight/vendor/tree-sitter/.stamp

      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -a node_modules/. "$out"/
      runHook postInstall
    '';
  };
in
{
  inherit
    version
    rev
    src
    openclHeadersRev
    openclHeaders
    enrichedMarkdownVendor
    yarnOfflineCache
    nodeModules
    ;
}
