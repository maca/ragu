"""Mail as documents: the text of a message, and the parts it carries.

A message is parsed once and written in one transaction. Its headers become
metadata, its body becomes chunks of plain text, and every usable part becomes
a document under the hash of its decoded bytes. The message remains the only
copy of those bytes: rendering and OCR decode the part in memory when needed.

Which mailbox a message is in comes from notmuch's tags (mujmap keeps them
there). Spam is never indexed. Deleted mail stays a month, counted from when it
was first seen deleted, then is forgotten with the parts only it carried; mail
whose file is gone from the server is forgotten at once.

HTML bodies go through pandoc, which only parses markup: the remote images and
tracking pixels mail carries are never fetched.
"""
import base64
import email
import email.header
import email.utils
import hashlib
import json
import mimetypes
import os
import re
import struct
import subprocess
import sys
import time
import urllib.parse
from collections import Counter
from email import policy
from pathlib import Path

from bs4 import BeautifulSoup

from . import plain, store
from .progress import Progress

HOME = Path(os.environ.get("RAGU_HOME", "."))
CACHE = Path(os.environ.get("XDG_CACHE_HOME", HOME / ".cache")) / "ragu"
CHUNK = 2000
KEPT_DELETED = 30 * 86400
MASS_VANISH = 0.5  # a share of mail gone at once is an unmounted folder, not deletions
READERS = {".docx": "docx", ".odt": "odt", ".rtf": "rtf", ".html": "html", ".htm": "html",
           ".epub": "epub", ".txt": "markdown", ".md": "markdown", ".csv": "csv"}
UNSAFE = {"spam", "phishing"}
SIGNATURES = ((b"%PDF", ".pdf"), (b"\x89PNG", ".png"), (b"\xff\xd8\xff", ".jpg"),
              (b"GIF8", ".gif"), (b"II*\x00", ".tiff"), (b"MM\x00*", ".tiff"))
BMP_HEADERS = {12, 40, 52, 56, 64, 108, 124}
HIDDEN_STYLE = re.compile(
    r"(?:display\s*:\s*none|visibility\s*:\s*hidden|"
    r"opacity\s*:\s*(?:0+(?:\.0*)?|\.0+))"
    r"\s*(?:!important\s*)?(?:;|$)", re.IGNORECASE)


def messages(root):
    """Every message file of a Maildir tree: the files of each cur and new folder."""
    for folder, folders, names in os.walk(root):
        folders.sort()
        if Path(folder).name == "tmp":
            folders.clear()
            continue
        if Path(folder).name in ("cur", "new"):
            folders.clear()
            for name in sorted(names):
                if not name.startswith("."):
                    yield Path(folder, name)


def message(path):
    with open(path, "rb") as source:
        return email.message_from_binary_file(source, policy=policy.default)


def parse(path):
    """Headers, plain-text body and parts of one message."""
    envelope = message(path)
    bodies = []
    for part in envelope.walk():
        if part.is_multipart():
            continue
        kind = part.get_content_type()
        attached = part.get_content_disposition() == "attachment" or bool(part.get_filename())
        if kind.startswith("text/") and not attached:
            if kind in ("text/plain", "text/html"):
                content = decode(part)
                if isinstance(content, str) and content.strip():
                    bodies.append((kind, content))
    parts = list(parts_of(envelope))
    body = next((text for kind, text in bodies if kind == "text/plain"), None)
    if body is None:
        body = next((html_body(text) for kind, text in bodies if kind == "text/html"), "")
    return dict(subject=header(envelope, "subject"), sender=header(envelope, "from"),
                recipients=header(envelope, "to"), sent=header(envelope, "date"),
                message_id=strip(header(envelope, "message-id")),
                thread=thread_root(envelope), body=plain.visible(body), parts=parts)


def html_body(html):
    soup = BeautifulSoup(html, "html.parser")
    for element in soup.find_all(hidden=True):
        element.decompose()
    for element in soup.find_all(style=True):
        if HIDDEN_STYLE.search(element["style"]):
            element.decompose()
    return plain.html(str(soup))


def parts_of(message):
    """Non-body parts in their stable stored order, whether indexable or not."""
    number = 0
    for part in message.walk():
        if part.is_multipart():
            continue
        kind = part.get_content_type()
        attached = part.get_content_disposition() == "attachment" or bool(part.get_filename())
        if kind.startswith("text/") and not attached:
            continue
        payload = part.get_payload(decode=True) or b""
        if payload:
            yield dict(number=number, name=part.get_filename() or "",
                       suffix=suffix(part), payload=payload)
            number += 1


def decode(part):
    """A text part, also when its charset is one Python does not know (mail in the
    wild carries ansi_x3.110 and friends)."""
    try:
        return part.get_content()
    except (LookupError, ValueError):
        return (part.get_payload(decode=True) or b"").decode("latin-1", "replace")


def header(message, name):
    """One header as a single line; mail in the wild holds broken addresses, and
    str() of a parsed address would raise on them."""
    try:
        value = message.get(name)
        text = "" if value is None else str(value)
    except (ValueError, TypeError, IndexError, AttributeError):
        raw = next((value for key, value in message.raw_items() if key.lower() == name), "")
        try:
            text = str(email.header.make_header(email.header.decode_header(raw)))
        except (ValueError, LookupError, UnicodeError):
            text = raw
    return " ".join(plain.visible(text).split())


def thread_root(message):
    """The first message of the conversation: the oldest in References, else the
    one answered, else the message itself. Taken from the headers alone, so a
    reply read before its parent lands in the same thread."""
    for name in ("references", "in-reply-to"):
        found = re.findall(r"<[^<>\s]+>", header(message, name))
        if found:
            return strip(found[0])
    return strip(header(message, "message-id"))


def strip(message_id):
    return (message_id or "").strip().strip("<>").strip()


def suffix(part):
    printed = Path(part.get_filename() or "").suffix.lower()
    if printed:
        return printed
    return (mimetypes.guess_extension(part.get_content_type()) or "").lower()


def signature(payload):
    """The suffix the bytes themselves claim."""
    if payload.startswith(b"RIFF") and payload[8:12] == b"WEBP":
        return ".webp"
    for magic, found in SIGNATURES:
        if payload.startswith(magic):
            return found
    if is_bmp(payload):
        return ".bmp"
    return None


def is_bmp(payload):
    """'BM' alone also starts text such as 'BMW,…'; the header sizes must agree."""
    if len(payload) < 26 or not payload.startswith(b"BM"):
        return False
    size, = struct.unpack_from("<I", payload, 2)
    header_size, = struct.unpack_from("<I", payload, 14)
    return header_size in BMP_HEADERS and size in (0, len(payload))


def unwrap(payload):
    """(bytes, suffix) of a part: some senders ship a base64 body as the part
    itself, so a payload with no signature of its own is decoded once."""
    found = signature(payload)
    if found:
        return payload, found
    try:
        inner = base64.b64decode(payload, validate=False)
    except (ValueError, TypeError):
        return payload, None
    found = signature(inner)
    return (inner, found) if found else (payload, None)


def chunks(text, limit=CHUNK):
    """The text cut at paragraph ends into pieces of at most limit characters."""
    pieces, current = [], ""
    for paragraph in re.split(r"\n\s*\n", text.strip()):
        for piece in hard_split(paragraph.strip(), limit):
            joined = f"{current}\n\n{piece}" if current else piece
            if len(joined) > limit and current:
                pieces.append(current)
                current = piece
            else:
                current = joined
    if current:
        pieces.append(current)
    return [piece for piece in pieces if piece.strip()]


def hard_split(paragraph, limit):
    """A paragraph longer than limit, cut at the last space, or at limit when a
    run of text has none."""
    out = []
    while len(paragraph) > limit:
        cut = paragraph.rfind(" ", 0, limit)
        if cut <= 0:
            cut = limit
        out.append(paragraph[:cut])
        paragraph = paragraph[cut:].lstrip()
    if paragraph:
        out.append(paragraph)
    return out


def header_page(found, tags):
    lines = [f"Subject: {found['subject']}", f"From: {found['sender']}",
             f"To: {found['recipients']}", f"Date: {found['sent']}"]
    if tags:
        lines.append("Mailboxes: " + ", ".join(sorted(tags)))
    return "\n".join(line for line in lines if line.split(": ", 1)[-1])


def sent_at(text):
    """A Date header as seconds since the epoch; 0 when it cannot be read."""
    try:
        stamp = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        return 0
    return stamp.timestamp() if stamp else 0


def deleted_since(tags, known, sent, now):
    """When the message counts as deleted, or None. Mail first met already deleted
    went at some unknown time; its own date is the only bound there is."""
    if "deleted" not in tags:
        return None
    if known is not None:
        return known
    return min(now, sent_at(sent) or now)


def sync(conn, roots, now=None):
    """Index every message under the Maildir roots; returns counts of what changed."""
    now = int(time.time()) if now is None else now
    for root in roots:
        if not Path(root).is_dir():
            raise SystemExit(f"mail folder not found: {root}")
    stats = Counter()
    tagged = tags(roots)
    paths = [path for root in roots for path in messages(root)]
    bar = Progress("mail", len(paths))
    seen = set()
    for path in paths:
        bar.step(path.name)
        key = str(path.resolve())
        seen.add(key)
        try:
            state = path.stat()
            stats[visit(conn, path, key, state, tagged, now)] += 1
        except Exception as exc:  # one broken message is not the run's end
            conn.rollback()
            stats["unreadable"] += 1
            print(f"not read, skipped: {path.name}: {type(exc).__name__}: {exc}",
                  file=sys.stderr)
    stats["purged"], stats["held"] = vanish(conn, seen)
    stats["expired"] = expire(conn, now)
    return stats


def visit(conn, path, key, state, tagged, now):
    """Bring one message file into the index; returns what happened to it."""
    skip = conn.execute("SELECT size, mtime_ns, message_id, reason FROM skipped "
                        "WHERE path=?", (key,)).fetchone()
    if skip and skip[:2] == (state.st_size, state.st_mtime_ns):
        message_tags = set(tagged.get(skip[2], ()))
        still = (not tagged  # notmuch unreadable this run: keep earlier verdicts
                 or (message_tags & UNSAFE)
                 or (skip[3] == "deleted" and "deleted" in message_tags))
        if still:
            return "spam" if skip[3] == "unsafe" else "old deleted"
    conn.execute("DELETE FROM skipped WHERE path=?", (key,))

    row = conn.execute("SELECT hash, size, mtime_ns, origin FROM paths WHERE path=?",
                       (key,)).fetchone()
    digest = row[0] if row and row[1:3] == (state.st_size, state.st_mtime_ns) \
        else store.content_hash(path)
    if row and row[0] != digest and row[3] == "mail":
        conn.execute("DELETE FROM paths WHERE path=?", (key,))
        if not conn.execute("SELECT 1 FROM paths WHERE hash=? AND origin='mail'",
                            (row[0],)).fetchone():
            store.forget(conn, row[0], now)
    known = conn.execute("SELECT message_id, mailboxes, deleted, removed FROM mails "
                         "WHERE hash=?", (digest,)).fetchone()
    if known and known[3] is None:
        message_id, mailboxes, deleted, _removed = known
        message_tags = set(tagged.get(message_id, unpack_tags(mailboxes)))
        if message_tags & UNSAFE:
            store.forget(conn, digest)
            note_skip(conn, key, state, message_id, "unsafe")
            conn.commit()
            return "spam"
        store.add_path(conn, key, digest, state.st_size, state.st_mtime_ns, "mail")
        retag(conn, digest, message_tags, unpack_tags(mailboxes), deleted, now)
        conn.commit()
        return "unchanged"

    found = parse(path)
    message_tags = set(tagged.get(found["message_id"], ()))
    if message_tags & UNSAFE:
        note_skip(conn, key, state, found["message_id"], "unsafe")
        conn.commit()
        return "spam"
    deleted = deleted_since(message_tags, None, found["sent"], now)
    if deleted is not None and deleted < now - KEPT_DELETED:
        note_skip(conn, key, state, found["message_id"], "deleted")
        conn.commit()
        return "old deleted"
    store.add_document(conn, digest, "mail")
    add_texts(conn, digest, found, message_tags)
    conn.execute(
        "INSERT INTO mails(hash, message_id, thread, subject, sender, recipients, sent, "
        "mailboxes, deleted) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET "
        "message_id=excluded.message_id, thread=excluded.thread, subject=excluded.subject, "
        "sender=excluded.sender, recipients=excluded.recipients, sent=excluded.sent, "
        "mailboxes=excluded.mailboxes, deleted=excluded.deleted, removed=NULL",
        (digest, found["message_id"], found["thread"], found["subject"], found["sender"],
         found["recipients"], found["sent"], pack_tags(message_tags), deleted))
    conn.execute("DELETE FROM parts WHERE mail_hash=?", (digest,))
    for part in found["parts"]:
        attached = attach(conn, part)
        if attached:
            part_hash, size = attached
            conn.execute("INSERT INTO parts(hash, mail_hash, part, name, size) "
                         "VALUES (?,?,?,?,?)",
                         (part_hash, digest, part["number"], part["name"], size))
    store.add_path(conn, key, digest, state.st_size, state.st_mtime_ns, "mail")
    conn.commit()
    return "mail"


def pack_tags(tags):
    """Tags as stored in mails.mailboxes: a JSON list, since a notmuch tag may hold
    spaces."""
    return json.dumps(sorted(tags), ensure_ascii=False)


def unpack_tags(stored):
    return set(json.loads(stored)) if stored else set()


def note_skip(conn, key, state, message_id, reason):
    conn.execute("INSERT OR REPLACE INTO skipped(path, size, mtime_ns, message_id, reason) "
                 "VALUES (?,?,?,?,?)",
                 (key, state.st_size, state.st_mtime_ns, message_id, reason))


def retag(conn, digest, tags, before, deleted, now):
    """Keep mailboxes and the deletion clock current; a changed mailbox rewrites the
    header page and drops its vector, so the next embedding pass redoes that page.

    A deletion seen for the first time starts its month now; one already dated keeps
    its date, so re-reading a message never moves its clock.
    """
    if "deleted" not in tags:
        deleted = None
    elif deleted is None:
        deleted = now
    conn.execute("UPDATE mails SET mailboxes=?, deleted=? WHERE hash=?",
                 (pack_tags(tags), deleted, digest))
    if tags == before:
        return
    row = conn.execute("SELECT subject, sender, recipients, sent FROM mails WHERE hash=?",
                       (digest,)).fetchone()
    found = dict(zip(("subject", "sender", "recipients", "sent"), row))
    previous = header_page(found, before)
    stored = store.page_text(conn, digest, 1)
    if stored and stored[0] == "M":
        if not previous and stored[1]:
            return  # a body first page is not a header to replace
        store.add_text(conn, digest, 1, "M", header_page(found, tags))
        store.drop_vector(conn, digest, 1)


def add_texts(conn, digest, found, tags):
    """Page 1 is the header, empty or not, so body page numbers stay stable."""
    pieces = [header_page(found, tags), *chunks(found["body"])]
    for number, text in enumerate(pieces, 1):
        store.add_text(conn, digest, number, "M", text)
    store.set_page_count(conn, digest, len(pieces))


def attach(conn, part):
    """Index a usable part by its decoded bytes; return (hash, size) or None."""
    payload, real = unwrap(part["payload"])
    suffix = part["suffix"]
    if real:
        suffix = real  # the bytes decide, not the name the sender gave
    elif suffix in store.SUFFIXES:
        return None  # claims to be an image or PDF but holds something else
    if suffix not in store.SUFFIXES and suffix not in READERS:
        return None
    digest = hashlib.sha256(payload).hexdigest()
    if conn.execute("SELECT 1 FROM documents WHERE hash=?", (digest,)).fetchone():
        return digest, len(payload)
    kind = "file" if suffix in store.SUFFIXES else "text"
    store.add_document(conn, digest, kind)
    if kind == "text":
        pieces = chunks(plain.converted(payload, READERS[suffix]))
        for number, piece in enumerate(pieces, 1):
            store.add_text(conn, digest, number, "D", piece)
        store.set_page_count(conn, digest, len(pieces))
    return digest, len(payload)


def vanish(conn, seen):
    """Forget mail whose file the server removed for good. Returns (forgotten,
    held back): when a large share vanishes at once nothing is forgotten."""
    rows = conn.execute("SELECT path, hash FROM paths WHERE origin='mail'").fetchall()
    unseen = [(path, digest) for path, digest in rows if path not in seen]
    if not unseen:
        return 0, 0
    if len(unseen) > MASS_VANISH * len(rows):
        print(f"mail  {len(unseen):,} of {len(rows):,} messages vanished at once; "
              "nothing is forgotten until the folder looks whole again", file=sys.stderr)
        return 0, len(unseen)
    conn.executemany("DELETE FROM paths WHERE path=?", [(path,) for path, _ in unseen])
    gone = {digest for _path, digest in unseen
            if not conn.execute("SELECT 1 FROM paths WHERE hash=? AND origin='mail'",
                                (digest,)).fetchone()}
    for digest in gone:
        store.forget(conn, digest)
    conn.commit()
    return len(gone), 0


def expire(conn, now):
    """Forget mail deleted longer ago than the kept month; its files are remembered
    as skipped, so the next runs do not read them again."""
    expired = [digest for (digest,) in conn.execute(
        "SELECT hash FROM mails WHERE deleted IS NOT NULL AND removed IS NULL AND deleted < ?",
        (now - KEPT_DELETED,))]
    for digest in expired:
        message_id = conn.execute("SELECT message_id FROM mails WHERE hash=?",
                                  (digest,)).fetchone()[0]
        for path, size, mtime_ns in conn.execute(
                "SELECT path, size, mtime_ns FROM paths WHERE hash=? AND origin='mail'",
                (digest,)).fetchall():
            conn.execute("INSERT OR REPLACE INTO skipped(path, size, mtime_ns, "
                         "message_id, reason) VALUES (?,?,?,?,'deleted')",
                         (path, size, mtime_ns, message_id))
        store.forget(conn, digest, now)
    conn.commit()
    return len(expired)


def order(conn, rows):
    """Text documents in the order they are worth embedding: the inbox newest
    first, then the archive, then mail deleted within the kept month, then the
    rest (texts converted from attachments)."""
    known = {hash: (sent_at(sent), unpack_tags(tags))
             for hash, sent, tags in conn.execute("SELECT hash, sent, mailboxes FROM mails")}

    def rank(row):
        if row[0] not in known:
            return (3, 0)
        when, tags = known[row[0]]
        if "inbox" in tags:
            return (0, -when)
        if "deleted" in tags:
            return (2, -when)
        return (1, -when)
    return sorted(rows, key=rank)


def tags(roots):
    """Message id -> notmuch tags, read once from the database above the Maildirs
    (mujmap keeps mailboxes and keywords there). Empty when notmuch is absent."""
    for root in roots:
        for folder in [Path(root).resolve(), *Path(root).resolve().parents]:
            if (folder / ".notmuch").is_dir():
                return dump(folder)
    return {}


def dump(folder):
    config = CACHE / "notmuch-config"
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(f"[database]\npath={folder}\n"
                      "[user]\nname=pages\nprimary_email=pages@localhost\n")
    try:
        result = subprocess.run(["notmuch", "dump", "--format=batch-tag"],
                                capture_output=True, text=True, check=True, timeout=600,
                                env={**os.environ, "NOTMUCH_CONFIG": str(config)})
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        print(f"notmuch tags unreadable ({exc}); spam is not filtered this run",
              file=sys.stderr)
        return {}
    return parse_dump(result.stdout)


def parse_dump(text):
    """notmuch's batch-tag dump: '+tag … -- id:message-id', tags and ids %-encoded."""
    found = {}
    for line in text.splitlines():
        if line.startswith("#"):
            continue
        before, _, after = line.partition(" -- ")
        message = urllib.parse.unquote(after.strip().removeprefix("id:").strip('"'))
        names = [urllib.parse.unquote(word[1:]) for word in before.split()
                 if word[:1] == "+"]
        if message:
            found[message] = names
    return found
