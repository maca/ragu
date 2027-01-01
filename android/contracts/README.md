# PocketPal–Ragu contracts

The phone consumes only `ragu export --android` databases with `layout=android-1`,
4096-dimensional int8 vectors and the embedder identity recorded in `meta`.
`ragu.ts` and `RaguIndex.kt` mirror the native boundary. Sources carry citations
and text; generated answers never invent their own source objects.

## Sequential question lifecycle

1. Wait for PocketPal generation to finish and unload the chat model.
2. Report `loading-embedder`, load the selected 8B-Q4 model with last pooling.
3. Report `embedding`, apply the oMLX-compatible query formatting and embed.
4. Release the embedding context before loading chat.
5. Report `retrieving`, quantize to int8 and search locally.
6. Build a bounded prompt from structured sources.
7. Report `loading-chat`, restore the selected chat model, then report `answering`.
8. Return the answer and the exact retrieval sources. Any failure releases the
   embedding context and leaves PocketPal able to reload its previous chat model.

## Parallel file ownership

Production changes mirror upstream PocketPal below `pocketpal/`; the Nix APK
build applies that overlay to pinned upstream source.

- Task #8: `pocketpal/android/app/src/main/java/com/pocketpalai/ragu/**` and
  corresponding Android tests. Native search returns `RaguSource` fields.
- Task #9: `pocketpal/src/services/ragu/grounding/**`. Pure TypeScript only.
- Task #10: `pocketpal/src/screens/DocumentsScreen/**` and its tests. It consumes
  `RaguDocumentsService` through a mock; no native/model imports.
- Task #11: remaining `pocketpal/src/services/ragu/**`, model lifecycle and
  navigation/store integration. It alone connects the lanes.
- Task #12: `android/checks/**` and Nix check apps; it does not edit production
  service implementations.

`android/fixtures/build_fixture.py` creates the small index shared by host and
instrumentation tests. Mock retrieval uses sparse vectors from `fixture.json`;
real-model parity tests use the real exported index separately.
