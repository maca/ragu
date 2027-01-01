# Android test fixture

`ragu-fixture.db` is a 128 KiB Android-export database with five pages across
four synthetic documents. It contains Spanish tax, German lease and English
mail-invoice examples plus one unrelated page. No personal data or model is
included.

Regenerate both the database and `fixture.json` from the repository root:

```sh
nix run .#android-fixture
```

The JSON file defines sparse 4096-dimensional query vectors and expected source
paths. Tests use these vectors to verify retrieval deterministically; they do
not claim that the synthetic vectors are real Qwen embeddings.
