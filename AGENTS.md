# Personal documents

Answer questions about the user's personal documents (contracts, invoices,
receipts, tax and court notices, letters, IDs; in German, Spanish and English)
with:

    ragu ask "QUESTION"
    ragu ask documents "QUESTION"
    ragu ask mail "QUESTION"
    ragu read PATH
    ragu summarize PATH
    ragu find "TEXT"

- `ask` is the main entry and searches documents and mail together;
  `ask documents` searches filed documents, `ask mail` mail and the documents
  it carried. A filed attachment appears in both scopes. Use `find`
  when an exact identifier or wording must match (IBAN, case number, amount,
  date): it looks up page texts literally, quoting phrases, with no meaning
  search behind it.
- Use `read` with a path that `ask` or `find` printed when the whole document
  matters rather than a few pages: every page's text in order, plus its other
  paths, size, modification time and page count. A path fragment is enough when
  it names exactly one document.
- Ask in any language and in your own words; the question need not share the
  document's wording or language.
- It prints JSON:
  `{"question": …, "documents": [{"rank", "score", "path", "kind",
  "summary", "pages": [{"page", "score", "image", "source", "text"}]}]}`
  — `kind` is `document`, `mail` or `attachment`; `summary` is present once
  ingest has summarized the document. A mail carries `mail` (its
  subject, sender, date, thread and mailboxes) and `attachments`, each with a
  path; its pages have text but no image. A document or attachment that came
  by mail carries `arrived_with`: the path, subject, sender and date of each
  mail it came with, readable with `read`. When that mail has left the index,
  the entry has `removed` and no live path. An unfiled attachment's path is
  `MESSAGE#PART/NAME`: it points into a message file, so read it with `ragu
  read`; never open the message as if it were the attachment
  — twenty documents, best first, each with its matching pages. `score` is cosine
  closeness of the page image to the question, for ordering only, not a
  probability. `text` is the page as Markdown: on a digitally made PDF, the
  visible text exactly as the file holds it; on a scan or photo, read from the
  pixels by OCR, never from a text layer the scanner embedded. Pages with no
  text omit `source` and `text`. A document whose file was deleted is still
  returned, with `removed` giving when it went and no `image` unless one was
  rendered before; say it is no longer on disk and where it was. In `read`, each
  of `paths` carries `removed` once it is gone.
- A `summary` is model-written and can be wrong: use it only to choose what to
  read, never answer or quote from it.
- Read the text: it is the page's content. Open the page image only when a page
  has no text.
- Answer only from what the pages show, citing file and page. Quote amounts,
  dates and reference numbers exactly as printed.
- When no listed document answers, ask again with other words or a narrower
  question. For several facts (different years, people, documents), ask once per
  fact.
- Notices amend one another: when a document says it replaces an earlier one,
  answer from the latest and say so.

Never modify, move or rename the documents unless the user asks.

## Original mail and attachments

Use notmuch when the user needs the original message or attachment file rather
than indexed page text: opening a message, checking its MIME parts, or saving an
attachment into `Documents/`. It reads the local Maildir only; it cannot fetch
mail. `ragu` remains the entry for searching by meaning and reading page text.

In the agent sandbox, run it as `nixbin notmuch` (inside `nix develop`, just
`notmuch`); it reads the user's normal notmuch configuration.

    nixbin notmuch search --output=messages 'from:linode subject:invoice'
    nixbin notmuch show --format=json --body=true --include-html=false id:MESSAGE_ID
    nixbin notmuch show --part=PART_ID id:MESSAGE_ID > /tmp/attachment.pdf

`search --output=messages` prints `id:…` message identifiers. `show --format=json`
includes each MIME part's numeric `id`, content type and filename; choose the
part by filename, then `show --part` writes its decoded bytes to standard output.
Redirect binary parts to a file rather than printing them into the conversation.

Change tags only when the user asks. notmuch searches its own last index, so very
recent mail may be visible to `ragu` before notmuch knows it.
