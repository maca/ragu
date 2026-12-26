"""Find personal documents by what their pages show.

    ragu ingest              bring the index in line with the document folders:
                             locations, vectors and text per page, summaries
    ragu ask "QUESTION"      the documents most related to the question, with their
                             matching pages as images and text, as JSON
    ragu ask mail "Q"        the same, only mail and the attachments it carried
    ragu ask documents "Q"   the same, only documents filed under the roots
    ragu read PATH           one document's whole text as JSON, with its metadata
    ragu summarize PATH      print a fresh summary without storing it
    ragu find "TEXT"         pages whose text matches exactly (FTS5 syntax:
                             "quoted phrases", AND OR NOT, wor*; words with
                             punctuation are searched exactly as printed)
    ragu export PATH         a slim copy of the index for a server without the
                             documents: vectors quantized to int8

Questions may be in any language and as vague as you like. The folders to index
are listed one per line in roots, the Maildirs in mails, next to ragu.db in
$RAGU_HOME.

Set RAGU_ASK_BYTES to a UTF-8 output budget (at least 1024) for one-line JSON
that fits it, newline included. Documents are kept in rank order, with up to
four pages and 2000 bytes of text per page; omissions and truncation are
marked. Use ragu read PATH for a document's whole text.
"""
import fcntl
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path


from . import mail, models, source, store
from . import read as reading
from .progress import Progress, phase
from .read import read_page
from .render import page_count, page_images

HOME = Path(os.environ.get("RAGU_HOME", "."))
DATABASE = HOME / "ragu.db"
ROOTS = HOME / "roots"
MAILS = HOME / "mails"
RENDERS = Path(os.environ.get("XDG_CACHE_HOME", HOME / ".cache")) / "ragu"
DOCUMENTS_PER_QUESTION = 20
PAGES_SEARCHED = 80
COMPACT_PAGES_PER_DOCUMENT = 4
COMPACT_TEXT_BYTES = 2000
COMPACT_SUMMARY_BYTES = 1000
COMPACT_LIST_ENTRIES = 4
SUMMARY_INPUT_BYTES = 24000
SUMMARY_MAIL_BYTES = 1500
MIN_ASK_BYTES = 1024
FAILURES_SHOWN = 10
SCOPES = {"mail": "mail", "mails": "mail",
          "document": "document", "documents": "document"}
SOURCES = {"L": "text, exact from the file", "V": "text, read by OCR",
           "C": "text, copied from an earlier index", "M": "mail: the message as text",
           "D": "text, converted from the attachment",
           "B": "blank: nothing printed on the page",
           "X": "lost: the file renders blank but hides text; its visible content is missing"}


def roots():
    if not ROOTS.exists():
        raise SystemExit(f"list the document folders to index in {ROOTS}, one per line")
    return [line.strip() for line in ROOTS.read_text().splitlines() if line.strip()]


def maildirs():
    """The Maildirs to index, from the mails file; none when it is absent."""
    if not MAILS.exists():
        return []
    return [line.strip() for line in MAILS.read_text().splitlines() if line.strip()]


def ingest():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with open(DATABASE.with_suffix(".lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("another ingest is running") from None
        run_ingest()


def run_ingest():
    conn = store.connect(DATABASE)
    phase(f"documents  scanning {len(roots())} folders, no model used")
    changes = store.sync(conn, roots())
    for old, new in changes["moved"]:
        print(f"moved   {old}\n     -> {new}")
    print(f"documents  {changes['added']:,} added, {len(changes['moved']):,} moved, "
          f"{changes['removed']:,} removed"
          + (f", {changes['excluded']:,} excluded" if changes["excluded"] else ""))

    folders = maildirs()
    if folders:
        phase(f"mail  reading {sum(1 for root in folders for _ in mail.messages(root)):,} "
              f"messages in {len(folders)} folders, no model used")
        stats = mail.sync(conn, folders)
        Progress.finish()
        notes = [("unchanged", "unchanged"), ("spam", "spam left out"),
                 ("old deleted", "deleted over a month ago, left out"),
                 ("expired", "forgotten a month after deletion"),
                 ("purged", "forgotten, removed from the server"),
                 ("held", "vanished, kept until the folder looks whole"),
                 ("unreadable", "unreadable")]
        print(f"mail  {stats['mail']:,} new"
              + "".join(f", {stats[key]:,} {label}" for key, label in notes if stats[key]))

    recheck(conn)

    counted = set()
    for digest, path, count, _kind in (store.pending(conn, "embed")
                                      + store.pending(conn, "read")):
        if count is None and digest not in counted:
            counted.add(digest)
            try:
                store.set_page_count(conn, digest, page_count(source.of(conn, digest)))
            except Exception as exc:  # one unreadable file is reported, not fatal
                if store.origin(conn, digest) == "mail":
                    store.set_page_count(conn, digest, 0)
                    print(f"kept, not indexed: {Path(path).name}: {exc}")
                else:
                    print(f"unreadable {path}: {exc}")
            conn.commit()

    waiting = prepare(conn, store.pending(conn, "embed"), store.embedded_pages)
    reading = prepare(conn, store.pending(conn, "read"), store.read_pages)
    work = [(title, run, rows) for title, run, rows in
            (("embed image", run_embed_image, [row for row in waiting if row[2] == "file"]),
             ("embed text", run_embed_text,
              mail.order(conn, [row for row in waiting if row[2] != "file"])),
             ("ocr", run_read, [row for row in reading if row[2] == "file"]))
            if rows]
    failures, crashed = [], []
    if not work:
        print("every page is embedded and read")
    else:
        if any(title.startswith("embed") for title, _run, _rows in work):
            models.require(models.EMBEDDER)
            store.require_embedder(conn, models.EMBEDDER)
        for title, _run, rows in work:
            phase(f"{title}  {len(rows):,} documents, "
                  f"{sum(len(missing) for _d, _p, _k, missing in rows):,} pages")
        bars = {title: Progress(title, sum(len(missing) for _d, _p, _k, missing in rows))
                for title, _run, rows in work}
        try:
            for title, run, rows in work:
                Progress.current = title
                guard(run, rows, bars[title], failures, crashed)
        finally:
            Progress.finish()

    summaries = prepare_summaries(conn)
    if summaries:
        models.require(models.SUMMARIZER)
        phase(f"summary  {len(summaries):,} documents")
        bar = Progress("summary", len(summaries))
        try:
            Progress.current = "summary"
            guard(run_summaries, summaries, bar, failures, crashed)
        finally:
            Progress.finish()
    for failure in failures[:FAILURES_SHOWN]:
        print(f"not done, retried next time: {failure}")
    if len(failures) > FAILURES_SHOWN:
        print(f"… and {len(failures) - FAILURES_SHOWN:,} more items, retried next time")
    if crashed:
        raise crashed[0]


def recheck(conn):
    """Once per change of the routing rules: stored layer text that the rules no
    longer accept is dropped, so the page is read again from its pixels."""
    row = conn.execute("SELECT value FROM meta WHERE key='rules'").fetchone()
    if row and int(row[0]) >= reading.RULES:
        return
    pages = conn.execute("""
        SELECT t.hash, t.page FROM texts t WHERE t.route = 'L'
          AND EXISTS (SELECT 1 FROM located l
                      WHERE l.hash = t.hash AND l.gone IS NULL)""").fetchall()
    phase(f"rules  checking {len(pages):,} pages of layer text against the current rules")
    dropped = 0
    for digest, number in pages:
        try:
            keep = reading.still_layer(source.of(conn, digest), number)
        except Exception:  # unreadable now: leave what was stored
            continue
        if not keep:
            conn.execute("DELETE FROM texts WHERE hash=? AND page=?", (digest, number))
            dropped += 1
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('rules', ?)", (str(reading.RULES),))
    conn.commit()
    if dropped:
        print(f"rules  {dropped:,} pages hide text in their layer; read again from the pixels")


def prepare(conn, todo, have):
    """(hash, path, kind, missing page numbers) per document with work left. A text
    document's empty pages have nothing to embed and are never missing."""
    work = []
    for digest, path, count, kind in todo:
        if not count:
            continue
        done = have(conn, digest)
        wanted = (store.text_pages(conn, digest)
                  if kind != "file" and have is store.embedded_pages
                  else range(1, count + 1))
        missing = [number for number in sorted(wanted) if number not in done]
        if missing:
            work.append((digest, path, kind, missing))
    return work


def cleaned_document(conn, digest):
    text = "\n\n".join(text for (text,) in conn.execute(
        "SELECT text FROM texts WHERE hash=? ORDER BY page", (digest,)))
    return cleaned(text)


def prepare_summaries(conn):
    work = []
    for digest, path, kind in store.pending_summaries(conn, models.SUMMARIZER):
        text = cleaned_document(conn, digest)
        if kind != "mail" or len(text.encode()) > SUMMARY_MAIL_BYTES:
            work.append((digest, path, clipped(text, SUMMARY_INPUT_BYTES)))
    return work


def guard(run, work, bar, failures, crashed):
    try:
        run(work, bar, failures)
    except Exception as exc:  # a model or endpoint failure ends its track only
        bar.error = f"{type(exc).__name__}: {exc}"[:70]
        crashed.append(exc)


def run_embed_text(work, bar, failures):
    conn = store.connect(DATABASE)
    for digest, path, _kind, missing in work:
        for number in missing:
            row = store.page_text(conn, digest, number)
            if row and row[1]:
                try:
                    vector = models.embed_text(row[1])
                except RuntimeError as exc:  # the server refused this page only
                    failures.append(f"page {number} of {path}: {exc}")
                else:
                    store.add_page(conn, digest, number, vector)
                    conn.commit()
            bar.step(Path(path).name)


def run_embed_image(work, bar, failures):
    conn = store.connect(DATABASE)
    for digest, path, _kind, missing in work:
        try:
            content = source.of(conn, digest)
        except Exception as exc:
            for number in missing:
                failures.append(f"page {number} of {path}: {exc}")
                bar.step(Path(path).name)
            continue
        for number in missing:
            try:
                png = next(page_images(content, [number]))[1]
                vector = models.embed_page(png)
            except Exception as exc:  # one unreadable file or refused page, not the lane
                failures.append(f"page {number} of {path}: {exc}")
            else:
                store.add_page(conn, digest, number, vector)
                conn.commit()
            bar.step(Path(path).name)


def run_read(work, bar, failures):
    conn = store.connect(DATABASE)
    for digest, path, _kind, missing in work:
        try:
            content = source.of(conn, digest)
        except Exception as exc:
            for number in missing:
                failures.append(f"page {number} of {path}: {exc}")
                bar.step(Path(path).name)
            continue
        for number in missing:
            try:
                store.add_text(conn, digest, number, *read_page(content, number))
                conn.commit()
            except Exception as exc:  # one unreadable page, not the lane
                failures.append(f"page {number} of {path}: {exc}")
            bar.step(Path(path).name)


def run_summaries(work, bar, failures):
    conn = store.connect(DATABASE)
    for digest, path, text in work:
        try:
            summary = models.summarize(text)
        except Exception as exc:  # one refused document is retried, not fatal
            failures.append(f"{path}: {exc}")
        else:
            if summary:
                store.add_summary(conn, digest, models.SUMMARIZER, summary)
                conn.commit()
        bar.step(Path(path).name)


def documents(hits):
    """Pages grouped by document, documents in the order of their best page; a
    document's pages are those among the closest PAGES_SEARCHED, and at least its
    best one."""
    grouped = {}
    for position, (path, digest, gone, number, distance, kind) in enumerate(hits):
        key = (path, digest, gone, kind)
        if key not in grouped:
            if len(grouped) == DOCUMENTS_PER_QUESTION:
                continue
            grouped[key] = []
        if position < PAGES_SEARCHED or not grouped[key]:
            grouped[key].append((number, 1 - distance))
    return list(grouped.items())


def rendered(conn, digest, number):
    """The page image, from the cache or the content; None for text or lost files."""
    row = conn.execute("SELECT kind FROM documents WHERE hash=?", (digest,)).fetchone()
    if not row or row[0] != "file":
        return None
    image = RENDERS / f"{digest[:16]}-{number}.png"
    if not image.exists():
        try:
            content = source.of(conn, digest)
        except (OSError, ValueError):
            return None
        if isinstance(content, Path) and not content.exists():
            return None
        RENDERS.mkdir(parents=True, exist_ok=True)
        image.write_bytes(next(page_images(content, [number]))[1])
    return image.resolve()


def moment(stamp):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(stamp))


def provenance(rows):
    found = []
    for where, subject, sender, sent, removed in rows:
        entry = {}
        if where:
            entry["path"] = where
        entry.update({"subject": subject, "from": sender, "date": sent})
        if removed:
            entry["removed"] = moment(removed)
        found.append(entry)
    return found


def clipped(text, size):
    return text.encode()[:size].decode(errors="ignore")


BORDER = re.compile(r"\+[-=: ]*\+(?:[-=: ]*\+)*")
TABLE_RULE = re.compile(r":?-+:?")


def cleaned(text):
    """Markdown without grid-table padding, for display and model input."""
    lines = []
    for raw in text.splitlines():
        line = re.sub(r"[ \t]+", " ", raw).strip()
        if len(line) > 2 and BORDER.fullmatch(line):
            continue
        if len(line) > 1 and line.startswith("|") and line.endswith("|"):
            cells = [cell.strip() for cell in re.split(r"(?<!\\)\|", line[1:-1])]
            filled = [cell for cell in cells if cell]
            if filled and all(TABLE_RULE.fullmatch(cell) for cell in filled):
                continue
            if not filled:
                continue
            line = "| " + " | ".join(filled) + " |"
        if line or (lines and lines[-1]):
            lines.append(line)
    return "\n".join(lines).strip()


def compact_json(answer):
    return (json.dumps(answer, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def compact(answer, budget):
    documents = answer["documents"]
    answer["documents_omitted"] = len(documents)  # reserve room while packing
    kept = []
    for document in documents:
        if len(document.get("summary", "").encode()) > COMPACT_SUMMARY_BYTES:
            document["summary"] = clipped(document["summary"], COMPACT_SUMMARY_BYTES)
            document["summary_truncated"] = True
        pages = document["pages"]
        document["pages"] = pages[:COMPACT_PAGES_PER_DOCUMENT]
        if len(pages) > COMPACT_PAGES_PER_DOCUMENT:
            document["pages_omitted"] = len(pages) - COMPACT_PAGES_PER_DOCUMENT
        for page in document["pages"]:
            if "text" in page:
                page["text"] = cleaned(page["text"])
            if len(page.get("text", "").encode()) > COMPACT_TEXT_BYTES:
                page["text"] = clipped(page["text"], COMPACT_TEXT_BYTES)
                page["text_truncated"] = True
        for key in ("attachments", "arrived_with"):
            entries = document.get(key, [])
            if len(entries) > COMPACT_LIST_ENTRIES:
                document[key] = entries[:COMPACT_LIST_ENTRIES]
                document[f"{key}_omitted"] = len(entries) - COMPACT_LIST_ENTRIES
        if len(compact_json({**answer, "documents": kept + [document]})) > budget:
            break
        kept.append(document)
    answer["documents"] = kept
    if not kept and documents:
        top = documents[0]
        answer["documents"] = [{key: top[key] for key in ("rank", "path", "kind")}
                               | {"details_omitted": True}]
    answer["documents_omitted"] = len(documents) - len(answer["documents"])
    if not answer["documents_omitted"]:
        del answer["documents_omitted"]
    if len(compact_json(answer)) > budget:
        return {"error": "ask output did not fit; raise RAGU_ASK_BYTES"}
    return answer


def ask(question, scope=None):
    budget = os.environ.get("RAGU_ASK_BYTES")
    if budget is not None:
        try:
            budget = int(budget)
        except ValueError:
            budget = 0
        if budget < MIN_ASK_BYTES:
            raise SystemExit(f"RAGU_ASK_BYTES must be at least {MIN_ASK_BYTES}")
    conn = store.connect(DATABASE)
    store.require_embedder(conn, models.EMBEDDER)
    hits = store.nearest_pages(conn, models.embed_question(question), PAGES_SEARCHED, scope)
    answers = []
    for rank, ((path, digest, gone, kind), pages) in enumerate(documents(hits), 1):
        answer = {"rank": rank, "score": round(pages[0][1], 3), "path": path, "kind": kind}
        summary = store.get_summary(conn, digest)
        if summary:
            answer["summary"] = summary
        if kind == "mail":
            row = conn.execute("SELECT subject, sender, sent, thread, mailboxes FROM mails "
                               "WHERE hash=?", (digest,)).fetchone()
            if row:
                answer["mail"] = {"subject": row[0], "from": row[1], "date": row[2],
                                  "thread": row[3], "mailboxes": sorted(mail.unpack_tags(row[4]))}
            parts = store.carried(conn, digest)
            if parts:
                answer["attachments"] = [{"name": name, "path": where}
                                         for name, where, _size in parts]
        if kind != "mail":
            carriers = store.arrived_with(conn, digest)
            if carriers:
                answer["arrived_with"] = provenance(carriers)
        if gone:
            answer["removed"] = moment(gone)
        answer["pages"] = []
        for number, score in pages:
            page = {"page": number, "score": round(score, 3)}
            image = rendered(conn, digest, number)
            if image:
                page["image"] = str(image)
            route, text = store.page_text(conn, digest, number) or ("", "")
            if text:
                page["source"], page["text"] = SOURCES[route], text
            answer["pages"].append(page)
        answers.append(answer)
    answer = {"question": question, "documents": answers}
    if budget is not None:
        answer = compact(answer, budget)
        print(json.dumps(answer, ensure_ascii=False, separators=(",", ":")))
    else:
        print(json.dumps(answer, indent=2, ensure_ascii=False))


def read(target):
    conn = store.connect(DATABASE)
    path = store.resolve(conn, target)
    found = store.document(conn, path)
    pages = []
    for number, route, text in found["pages"]:
        page = {"page": number, "source": SOURCES[route]}
        if text:
            page["text"] = text
        pages.append(page)
    answer = {
        "path": path,
        "kind": found["kind"],
        "paths": [{"path": other, **({"removed": moment(gone)} if gone else {})}
                  for other, gone in found["paths"]],
        "hash": found["hash"],
        "size": found["size"],
        "modified": moment(found["mtime_ns"] / 1e9),
        "page_count": found["page_count"],
        "text_pages": len(pages),
        "pages": pages,
    }
    summary = store.get_summary(conn, found["hash"])
    if summary:
        answer["summary"] = summary
    if found["mail"]:
        (message_id, thread, subject, sender, recipients, sent,
         mailboxes, removed) = found["mail"]
        answer["mail"] = {"message_id": message_id, "thread": thread, "subject": subject,
                          "from": sender, "to": recipients, "date": sent,
                          "mailboxes": sorted(mail.unpack_tags(mailboxes))}
        if removed:
            answer["mail"]["removed"] = moment(removed)
        answer["attachments"] = [{"name": name, "path": where, "size": size}
                                 for name, where, size in found["parts"]]
    if found["origins"]:
        answer["arrived_with"] = provenance(found["origins"])
    print(json.dumps(answer, indent=2, ensure_ascii=False))


def expression(query):
    """FTS5 syntax; a word holding punctuation is searched exactly as printed."""
    words, word, quoted = [], "", False
    for char in query + " ":
        if char == '"':
            quoted = not quoted
        if char.isspace() and not quoted and word:
            words.append(word)
            word = ""
        else:
            word += char
    out = []
    for word in words:
        plain = word.strip('"')
        quoted_whole = word.startswith('"') and word.endswith('"') and len(word) > 1
        if quoted_whole or all(char.isalnum() or char == "*" for char in plain):
            out.append(word)
        else:
            out.append('"' + word.replace('"', '""') + '"')
    return " ".join(out)


def summarize(target):
    conn = store.connect(DATABASE)
    path = store.resolve(conn, target)
    digest = store.document(conn, path)["hash"]
    text = clipped(cleaned_document(conn, digest), SUMMARY_INPUT_BYTES)
    if not text:
        raise SystemExit(f"no text to summarize: {path}")
    models.require(models.SUMMARIZER)
    summary = models.summarize(text)
    if summary:
        print(summary)


def export(path):
    store.export(DATABASE, path)


def find(query, limit=20):
    """Exact text lookup over the page texts; nothing vector, nothing ranked by meaning."""
    conn = store.connect(DATABASE)
    try:
        hits = store.find_texts(conn, expression(query), limit)
    except sqlite3.OperationalError as exc:
        raise SystemExit(f"bad search expression: {exc}") from exc
    if not hits:
        print("no page matches")
        return
    for rank, (path, gone, page, snippet, kind) in enumerate(hits, 1):
        print(f"{rank}. {path} page {page}" + (f" ({kind})" if kind != "document" else "")
              + (f" (removed {moment(gone)})" if gone else ""))
        if snippet:
            print("   " + snippet.replace("\n", " "))


def main(argv):
    if argv == ["ingest"]:
        ingest()
    elif argv and argv[0] == "export" and len(argv) == 2:
        export(argv[1])
    elif len(argv) == 2 and argv[0] == "read":
        read(argv[1])
    elif len(argv) == 2 and argv[0] == "summarize":
        summarize(argv[1])
    elif argv and argv[0] == "find" and len(argv) in (2, 3):
        find(argv[1], int(argv[2]) if len(argv) == 3 else 20)
    elif len(argv) in (2, 3) and argv[0] == "ask":
        if len(argv) == 3:
            if argv[1] not in SCOPES:
                raise SystemExit(__doc__)
            ask(argv[2], SCOPES[argv[1]])
        else:
            ask(argv[1])
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
