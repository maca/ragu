{
  description = "Find personal documents by what their pages show";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          python = pkgs.python312.withPackages (p: [ p.pymupdf p.beautifulsoup4 p.markdownify ]);
          sqliteVec = "${pkgs.sqlite-vec}/lib/vec0${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
          piMonorepo = "${pkgs.pi-coding-agent}/lib/node_modules/pi-monorepo";
          ragu = pkgs.writeShellApplication {
            name = "ragu";
            runtimeInputs = [ python pkgs.pandoc pkgs.notmuch ];
            text = ''
              export PYTHONPATH="${./src}"
              export SQLITE_VEC_LIB="${sqliteVec}"
              exec python -m ragu "$@"
            '';
          };
          agent = pkgs.writeShellApplication {
            name = "agent";
            runtimeInputs = [ pkgs.pi-coding-agent ];
            text = ''
              if [[ -z "''${OMLX_API_KEY:-}" && -r "''${RAGU_HOME:-$PWD}/omlx-key" ]]; then
                OMLX_API_KEY="$(cat "''${RAGU_HOME:-$PWD}/omlx-key")"
                export OMLX_API_KEY
              fi
              exec pi --extension ${./agent/inkling.ts} \
                --append-system-prompt "Current date: $(date +%Y-%m-%d)" \
                --append-system-prompt 'Use ragu ask once when retrieval is needed, then answer directly from the results. Avoid repeated searches and unnecessary tool calls. Cite the file and page. Say when the evidence is insufficient.' \
                --append-system-prompt 'ragu ask performs vector semantic search over document and mail pages, so formulate queries for meaning rather than exact keyword matching. Before calling it, rewrite the request into a concise, self-contained semantic search query. Preserve exact names, dates and identifiers; include the likely document type and terminology the document itself would use, with useful synonyms in the relevant language. Remove conversational framing, do not invent details, and do not forward the original wording verbatim unless it is already a strong query. For literal identifiers or exact wording, use ragu find instead.' \
                --provider omlx-inkling --model Inkling-2-Mini
            '';
          };
          unit-tests = pkgs.writeShellApplication {
            name = "unit-tests";
            runtimeInputs = [ python pkgs.pandoc pkgs.notmuch ];
            text = ''
              export PYTHONPATH="${./src}"
              export SQLITE_VEC_LIB="${sqliteVec}"
              python -m unittest discover -s ${./tests} -p 'test_*.py'
            '';
          };
          pi-signal = pkgs.writeShellApplication {
            name = "pi-signal";
            runtimeInputs = [ pkgs.nodejs pkgs.signal-cli ];
            text = ''
              exec node ${./src/pi-signal/daemon.ts} "$@"
            '';
          };
          pi-signal-link = pkgs.writeShellApplication {
            name = "pi-signal-link";
            runtimeInputs = [ pkgs.nodejs pkgs.signal-cli pkgs.qrencode ];
            text = ''
              exec node ${./src/pi-signal/link.ts} "$@"
            '';
          };
          androidShell = import ./android.nix { inherit nixpkgs system; };
          pocketpalApk = import ./nix/pocketpal-apk.nix { inherit nixpkgs system; };
          androidChecks = import ./android/checks.nix { inherit nixpkgs system pocketpalApk; };
          androidFixture = pkgs.writeShellApplication {
            name = "ragu-android-fixture";
            runtimeInputs = [ python ];
            text = ''
              export PYTHONPATH="${./src}"
              export SQLITE_VEC_LIB="${sqliteVec}"
              export RAGU_FIXTURE_OUT="$PWD/android/fixtures/ragu-fixture.db"
              exec python ${./android/fixtures/build_fixture.py}
            '';
          };
          signal-check = pkgs.runCommand "pi-signal-check" {
            nativeBuildInputs = [ pkgs.nodejs pkgs.typescript ];
          } ''
            set -e
            mkdir -p harness/src/pi-signal/tests harness/node_modules/@earendil-works
            cp ${./src/pi-signal}/*.ts harness/src/pi-signal/
            cp ${./src/pi-signal}/tests/*.mjs harness/src/pi-signal/tests/

            # The extension imports pi's own types and typebox; both come from the
            # pi monorepo in the store rather than from a lockfile of our own.
            for entry in ${piMonorepo}/node_modules/*; do
              name=$(basename "$entry")
              [ "$name" = "@earendil-works" ] && continue
              ln -s "$entry" "harness/node_modules/$name"
            done
            ln -s ${piMonorepo}/node_modules/@earendil-works/pi-ai harness/node_modules/@earendil-works/pi-ai
            ln -s ${piMonorepo}/node_modules/@earendil-works/pi-tui harness/node_modules/@earendil-works/pi-tui
            ln -s ${piMonorepo} harness/node_modules/@earendil-works/pi-coding-agent

            cat > harness/tsconfig.json <<'EOF'
            {
              "compilerOptions": {
                "target": "ES2022",
                "lib": ["ES2023"],
                "module": "ESNext",
                "moduleResolution": "bundler",
                "strict": true,
                "noUnusedLocals": true,
                "noEmit": true,
                "skipLibCheck": true,
                "allowImportingTsExtensions": true,
                "typeRoots": ["${piMonorepo}/node_modules/@types"],
                "types": ["node"],
                "paths": {
                  "@earendil-works/pi-coding-agent": ["${piMonorepo}/dist/index.d.ts"],
                  "typebox": ["${piMonorepo}/node_modules/typebox/build/esm/index.d.mts"]
                }
              },
              "include": ["src/pi-signal/*.ts"]
            }
            EOF
            cd harness
            tsc -p tsconfig.json
            node --test src/pi-signal/tests/*.test.mjs
            touch $out
          '';
        in
        f { inherit pkgs ragu agent unit-tests pi-signal pi-signal-link signal-check androidShell androidFixture pocketpalApk androidChecks; });
    in
    {
      packages = forAllSystems ({ ragu, agent, unit-tests, pi-signal, pi-signal-link, signal-check, pocketpalApk, androidChecks, ... }: {
        default = ragu;
        inherit ragu agent unit-tests pi-signal pi-signal-link signal-check;
        pocketpal-apk = pocketpalApk;
      } // androidChecks.packages);

      apps = forAllSystems ({ ragu, agent, unit-tests, pi-signal, pi-signal-link, signal-check, androidFixture, androidChecks, ... }: {
        default = { type = "app"; program = "${ragu}/bin/ragu"; };
        android-fixture = { type = "app"; program = "${androidFixture}/bin/ragu-android-fixture"; };
        agent = { type = "app"; program = "${agent}/bin/agent"; };
        unit-tests = { type = "app"; program = "${unit-tests}/bin/unit-tests"; };
        pi-signal = { type = "app"; program = "${pi-signal}/bin/pi-signal"; };
        pi-signal-link = { type = "app"; program = "${pi-signal-link}/bin/pi-signal-link"; };
        signal-check = { type = "app"; program = "${signal-check}"; };
      } // androidChecks.apps);

      checks = forAllSystems ({ androidChecks, ... }: androidChecks.checks);

      devShells = forAllSystems ({ pkgs, ragu, agent, unit-tests, pi-signal, pi-signal-link, androidShell, ... }: {
        android = androidShell;
        default = pkgs.mkShell {
          packages = [ ragu agent unit-tests pi-signal pi-signal-link pkgs.nodejs pkgs.signal-cli pkgs.qrencode pkgs.zsh pkgs.sqlite ];
          shellHook = ''
            export XDG_CACHE_HOME="$PWD/.cache"
            export RAGU_HOME="$PWD"
            export PI_SIGNAL_REPO="$PWD"
            [[ $- == *i* ]] && exec ${pkgs.zsh}/bin/zsh
          '';
        };
      });
    };
}
