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
        in
        f { inherit pkgs ragu agent unit-tests; });
    in
    {
      packages = forAllSystems ({ ragu, agent, unit-tests, ... }: {
        default = ragu;
        inherit ragu agent unit-tests;
      });

      apps = forAllSystems ({ ragu, agent, unit-tests, ... }: {
        default = { type = "app"; program = "${ragu}/bin/ragu"; };
        agent = { type = "app"; program = "${agent}/bin/agent"; };
        unit-tests = { type = "app"; program = "${unit-tests}/bin/unit-tests"; };
      });

      devShells = forAllSystems ({ pkgs, ragu, agent, unit-tests, ... }: {
        default = pkgs.mkShell {
          packages = [ ragu agent unit-tests pkgs.zsh pkgs.sqlite ];
          shellHook = ''
            export XDG_CACHE_HOME="$PWD/.cache"
            export RAGU_HOME="$PWD"
            [[ $- == *i* ]] && exec ${pkgs.zsh}/bin/zsh
          '';
        };
      });
    };
}
