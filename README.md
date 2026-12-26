# ragu

One index over filed documents and mail: every page embedded as an image, every
mail as text, one question over both.

## Commands

| Command | Arguments | Output |
|---|---|---|
| `ragu ingest` | — | Line the index up with `roots` and `mails`: locations, page counts, one vector and one text per page, summaries, what is gone. Locked, so one at a time. |
| `ragu ask` | a question | JSON: 80 nearest pages, up to 20 documents, each with its matching pages |
| `ragu ask documents` | a question | the same, over filed documents only |
| `ragu ask mail` | a question | the same, over mail and the attachments it carried |
| `ragu read` | a path, or a fragment naming one | JSON: summary, every page's text in order, the paths it lives at, size, mtime, page count |
| `ragu summarize` | a path, or a fragment naming one | print a fresh summary without storing it, for prompt tuning |
| `ragu find` | FTS5 expression, optional limit (default 20) | numbered page hits, literal matches only |
| `ragu export` | a destination file | a slim copy of the index, vectors quantized to int8 |
| `agent` | — | pi with the local Inkling model preselected |
| `unit-tests` | — | the tests |

`nix develop` puts these on the PATH.

`RAGU_ASK_BYTES=40000` (at least 1024) makes `ask` emit one-line JSON no
larger than that many UTF-8 bytes, newline included. Documents are added in
rank order with up to four pages and 2000 bytes of text per page. Mail metadata
and image paths stay intact; attachment and provenance lists keep four entries.
Summaries count toward the budget and are clipped to 1000 bytes. Omission and
truncation fields mark reductions; use `ragu read PATH` for full documents. An
oversized top document is reduced to its rank, path and kind; absurdly large
fields produce a fixed error object instead. Without the
variable, `ask` is unchanged.

## Data, next to the flake

| File | Holds |
|---|---|
| `roots` | document folders, one per line; an empty `.indexignore` keeps a folder and everything below out |
| `mails` | Maildirs, one per line |
| `ragu.db` | everything else: paths, mail, texts, summaries, one vector per page |
| `omlx-key` | an oMLX sub-key, used when `OMLX_API_KEY` is unset |
| `.cache/ragu/` | page images handed out by `ask` |

## Environment

| Variable | Default |
|---|---|
| `RAGU_HOME` | `.` |
| `RAGU_ASK_BYTES` | unset: full, indented output; at least 1024 selects bounded, compact output |
| `RAGU_EMBEDDER` | `Qwen3-VL-Embedding-8B-8bit-mlx` |
| `RAGU_SUMMARIZER` | `Qwen4-35B-A3B-oQ8e-mtp` |
| `OPENAI_BASE_URL` | `http://127.0.0.1:60000/v1`; `unix:///path` for a Unix socket |
| `OMLX_API_KEY` | `omlx-key`, then `OPENAI_API_KEY` |
| `CHANDRA_MODEL` | `chandra-ocr-2-oQ8` |
| `XDG_CACHE_HOME` | `$RAGU_HOME/.cache` |

## Models

All served by oMLX at `OPENAI_BASE_URL`, one OpenAI-compatible endpoint.

| Model | Role |
|---|---|
| `Qwen3-VL-Embedding-8B-8bit-mlx` | embeds page images and questions, so they compare |
| `chandra-ocr-2-oQ8` | transcribes scan and photo pixels to Markdown; figures are dropped, not described |
| `Qwen4-35B-A3B-oQ8e-mtp` | summarizes documents for the index, without thinking |

An index holds one embedding model; changing `RAGU_EMBEDDER` means deleting
`ragu.db`. After upgrading, run `ragu ingest` once before opening the index
read-only: the new `summaries` table is created on open.

## Dependencies

All from nixpkgs, through the flake. Nothing else.

| Needs | For |
|---|---|
| Python 3.12, PyMuPDF | rendering pages, counting them, reading digital text |
| Beautiful Soup, markdownify | Markdown from OCR output and HTML mail |
| pandoc | HTML mail to Markdown, in its own sandbox: nothing it links to is fetched |
| notmuch | the mail index and its tags |
| sqlite-vec | vectors in `ragu.db` (`SQLITE_VEC_LIB`) |

## Rules

- A document is its SHA-256: moving or renaming never re-embeds it, and one
  attachment sent twice is one document.
- `ingest` is safe to interrupt and run again.
- Spam is never indexed. Mail deleted in the mailbox is kept a month, then
  forgotten with the attachments only it carried. Mail removed from the server
  is forgotten at once.
- Inline-hidden HTML and invisible characters are removed from newly ingested
  mail only; existing mail is not re-ingested for this cleanup.
- An attachment stays inside its message and is decoded when read;
  `MESSAGE#PART/NAME` is not a file to open.
- A filed attachment outlives its mail; the subject, sender and date remain as
  provenance, marked with the time the mail left.

`web/` is the docs server that serves the index over a tailnet and pushes it to
a VPS.
