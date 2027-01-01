# ragu

One index over filed documents and mail: every page embedded as an image, every
mail as text, a concise summary of each document, one question over both.

## Commands

| Command | Arguments | Output |
|---|---|---|
| `ragu ingest` | — | Line the index up with `roots` and `mails`: locations, page counts, one vector and one text per page, document summaries, what is gone. Locked, so one at a time. |
| `ragu ask` | a question | JSON: 80 nearest pages, up to 20 documents, each with its matching pages |
| `ragu ask documents` | a question | the same, over filed documents only |
| `ragu ask mail` | a question | the same, over mail and the attachments it carried |
| `ragu read` | a path, or a fragment naming one | JSON: summary, every page's text in order, the paths it lives at, size, mtime, page count |
| `ragu find` | FTS5 expression, optional limit (default 20) | numbered page hits, literal matches only |
| `ragu export` | a destination file | a slim copy of the index, vectors quantized to int8 |
| `ragu export --android` | a destination file | the Android copy: int8 vectors in a plain SQLite table, no `sqlite-vec` needed |
| `agent` | — | pi with the local Inkling model preselected |
| `unit-tests` | — | the tests |

`nix develop` puts these on the PATH.

## Data, next to the flake

| File | Holds |
|---|---|
| `roots` | document folders, one per line; an empty `.indexignore` keeps a folder and everything below out |
| `mails` | Maildirs, one per line |
| `ragu.db` | everything else: paths, mail, texts, document summaries, one vector per page |
| `omlx-key` | an oMLX sub-key, used when `OMLX_API_KEY` is unset |
| `.cache/ragu/` | page images handed out by `ask` |

## Environment

| Variable | Default |
|---|---|
| `RAGU_HOME` | `.` |
| `RAGU_EMBEDDER` | `Qwen3-VL-Embedding-8B-8bit-mlx` |
| `OPENAI_BASE_URL` | `http://127.0.0.1:60000/v1` |
| `OMLX_API_KEY` | `omlx-key`, then `OPENAI_API_KEY` |
| `CHANDRA_MODEL` | `chandra-ocr-2-oQ8` |
| `RAGU_SUMMARY_MODEL` | `Qwen4-35B-A3B-oQ8e-mtp` |
| `XDG_CACHE_HOME` | `$RAGU_HOME/.cache` |

## Models

Both served by oMLX at `OPENAI_BASE_URL`, one OpenAI-compatible endpoint.

| Model | Role |
|---|---|
| `Qwen3-VL-Embedding-8B-8bit-mlx` | embeds page images and questions, so they compare |
| `chandra-ocr-2-oQ8` | transcribes scan and photo pixels to Markdown; figures are dropped, not described |
| `Qwen4-35B-A3B-oQ8e-mtp` | summarizes the completed document text in one to three short paragraphs (250 words maximum), consolidating long documents in sections first |

Summaries use the document's language and only its extracted text. The prompt asks
for material parties, dates, identifiers, amounts, deadlines and obligations, and
forbids advice or unsupported additions. Overlong, fragmented or repetitive
answers are sent back once for revision; a still-invalid answer is not stored and
is retried on the next ingest. Changing any page text invalidates its summary.

An index holds one embedding model; changing `RAGU_EMBEDDER` means deleting
`ragu.db`.

## Dependencies

All from nixpkgs, through the flake. Nothing else.

| Needs | For |
|---|---|
| Python 3.12, PyMuPDF | rendering pages, counting them, reading digital text |
| Beautiful Soup, markdownify | Markdown from OCR output and HTML mail |
| pandoc | HTML mail to Markdown, in its own sandbox: nothing it links to is fetched |
| notmuch | the mail index and its tags |
| sqlite-vec | vectors in `ragu.db` (`SQLITE_VEC_LIB`) |

## Android development

`nix develop .#android` provides JDK 17, Node 22, Yarn 1.22, Android SDK/build
tools 37, NDK 27.3.13750724, the emulator and an ARM64 API 37 image. Its home,
AVDs and package caches live under `.android/`; set `RAGU_ANDROID_HOME` to move
them. Create the test device with:

```sh
avdmanager create avd --force --name ragu-arm64 \
  --package 'system-images;android-37.0;google_apis;arm64-v8a' \
  --device pixel_8_pro
emulator -avd ragu-arm64 -memory 12288 -cores 8
```

`nix build .#pocketpal-apk` builds PocketPal with the Ragu Documents overlay
offline. The JavaScript closure and pinned upstream source are in
`nix/pocketpal-js.nix`;
`nix/pocketpal-gradle.nix` and `nix/pocketpal/gradle/deps.json` provide the
locked Gradle/Maven cache. `nix/pocketpal-apk.nix` combines them with the Nix
SDK/NDK and writes `app-prod-debug.apk` into the result. Ragu changes are an
overlay under `pocketpal/`, separate from the pinned baseline.

The emulator validates correctness and integration, not Pixel performance.

## Rules

- A document is its SHA-256: moving or renaming never re-embeds it, and one
  attachment sent twice is one document.
- `ingest` is safe to interrupt and run again.
- Spam is never indexed. Mail deleted in the mailbox is kept a month, then
  forgotten with the attachments only it carried. Mail removed from the server
  is forgotten at once.
- An attachment stays inside its message and is decoded when read;
  `MESSAGE#PART/NAME` is not a file to open.
- A filed attachment outlives its mail; the subject, sender and date remain as
  provenance, marked with the time the mail left.

`web/` is the docs server that serves the index over a tailnet and pushes it to
a VPS.
