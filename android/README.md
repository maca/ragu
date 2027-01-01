# Ragu Documents for PocketPal

PocketPal's Documents screen imports an Android Ragu index, embeds occasional
questions with the local 8B-Q4 model, retrieves page excerpts and asks a second
local chat model for a cited answer. Ingestion and OCR stay on the Mac.

## Build and check

```sh
nix build .#pocketpal-apk
nix run .#android-check-fast
nix run .#android-check-emulator
nix run .#android-check-model
nix run .#android-check-all
```

The APK is `$(nix eval --raw .#packages.aarch64-darwin.pocketpal-apk.outPath)/app-prod-debug.apk`.
The pinned baseline plus `pocketpal/` overlay is built offline from locked Nix
JavaScript and Gradle dependency closures.

## Phone setup

1. On the Mac, run `ragu export --android ragu-android.db` and copy the database
   to the phone.
2. Add `qwen3-vl-embedding-8b-q4_k_m.gguf` and an instruct/chat GGUF through
   PocketPal Models → **Add Local Model**.
3. In Documents, import the database and select the embedding and chat models.
4. Ask a question. The app unloads chat, embeds with last pooling and
   `no_extra_bufts`, releases the embedder, retrieves sources, reloads chat and
   answers with citations.

The validated embedding model is `Ganonook/Qwen3-VL-Embedding-8B-Q4_K_M-GGUF`,
SHA-256 `c7da0ece3616c62f0233f91d67429d95a2e87f2d19b3ff97c0f72f68ed002d40`.
Only text queries run on the phone; existing oMLX page vectors remain reusable.

## Evidence

- Offline full PocketPal APK build
- Eight host test suites / 50 tests plus 19 native retrieval tests
- On-device import/vector/FTS instrumentation
- Nine English/German/Spanish parity questions over the real 38,380-page index
- `no_extra_bufts` emulator PSS about 4.5 GiB and about 1.2 seconds per query
- Full Documents UI answer with exact amount and source citation
- `android-check-all: PASS`

Emulator results validate correctness, not Pixel speed or thermals. Physical
Pixel 8 Pro validation remains required before relying on concurrent models or
background loading.
