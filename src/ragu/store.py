"""Content identity, live locations, provenance, and per-page vectors and texts.

A document is its SHA-256. Paths are locations: a filed path keeps its tombstone
when the file goes away, while a forgotten mail loses its path. Parts are
provenance: an attachment belongs to the documents through the mail that
carried it, and outlives that mail's content. The located view adds a virtual
location for every part whose carrying message is still on disk.
"""
import hashlib
import json
import os
import sqlite3
import sys
import time
from array import array
from pathlib import Path

SUFFIXES = {".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp", ".bmp"}
SKIPPED_DIRS = {"node_modules", "__pycache__"}
IGNORE_MARKER = ".indexignore"

MAIL_SIDE = """(d.kind = 'mail' OR EXISTS
                   (SELECT 1 FROM parts c WHERE c.hash = d.hash))"""
FILED = """EXISTS (SELECT 1 FROM paths f
                    WHERE f.hash = d.hash AND f.origin = 'scan')"""
LABEL = f"""CASE WHEN d.kind = 'mail' THEN 'mail'
                WHEN {FILED} THEN 'document'
                WHEN EXISTS (SELECT 1 FROM parts c WHERE c.hash = d.hash) THEN 'attachment'
                ELSE 'document' END"""

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents(
    hash TEXT PRIMARY KEY, pages INTEGER, summary TEXT,
    kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file', 'text', 'mail'))) STRICT;
CREATE TABLE IF NOT EXISTS paths(
    path TEXT PRIMARY KEY,
    hash TEXT NOT NULL REFERENCES documents(hash) ON DELETE CASCADE,
    size INTEGER, mtime_ns INTEGER, gone INTEGER,
    origin TEXT NOT NULL DEFAULT 'scan' CHECK(origin IN ('scan', 'mail'))) STRICT;
CREATE TABLE IF NOT EXISTS mails(
    hash TEXT PRIMARY KEY REFERENCES documents(hash) ON DELETE CASCADE,
    message_id TEXT, thread TEXT, subject TEXT, sender TEXT,
    recipients TEXT, sent TEXT, mailboxes TEXT, deleted INTEGER, removed INTEGER) STRICT;
CREATE TABLE IF NOT EXISTS skipped(
    path TEXT PRIMARY KEY, size INTEGER, mtime_ns INTEGER, message_id TEXT,
    reason TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS paths_hash ON paths(hash);
CREATE INDEX IF NOT EXISTS mails_message_id ON mails(message_id);
CREATE INDEX IF NOT EXISTS mails_thread ON mails(thread);
CREATE TABLE IF NOT EXISTS parts(
    hash TEXT NOT NULL REFERENCES documents(hash) ON DELETE CASCADE,
    mail_hash TEXT NOT NULL REFERENCES mails(hash) ON DELETE RESTRICT,
    part INTEGER NOT NULL, name TEXT, size INTEGER,
    PRIMARY KEY(hash, mail_hash, part)) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS parts_mail ON parts(mail_hash);
CREATE TABLE IF NOT EXISTS pages(
    id INTEGER PRIMARY KEY,
    hash TEXT NOT NULL REFERENCES documents(hash) ON DELETE CASCADE,
    page INTEGER NOT NULL, UNIQUE(hash, page)) STRICT;
CREATE TABLE IF NOT EXISTS texts(
    hash TEXT NOT NULL REFERENCES documents(hash) ON DELETE CASCADE,
    page INTEGER NOT NULL, route TEXT NOT NULL, text TEXT NOT NULL,
    plain TEXT NOT NULL, PRIMARY KEY(hash, page)) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS texts_fts USING fts5(
    plain, content='texts', content_rowid='rowid', tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS texts_fts_insert AFTER INSERT ON texts BEGIN
    INSERT INTO texts_fts(rowid, plain) VALUES (new.rowid, new.plain);
END;
CREATE TRIGGER IF NOT EXISTS texts_fts_delete AFTER DELETE ON texts BEGIN
    INSERT INTO texts_fts(texts_fts, rowid, plain) VALUES ('delete', old.rowid, old.plain);
END;
CREATE TRIGGER IF NOT EXISTS texts_fts_update AFTER UPDATE ON texts BEGIN
    INSERT INTO texts_fts(texts_fts, rowid, plain) VALUES ('delete', old.rowid, old.plain);
    INSERT INTO texts_fts(rowid, plain) VALUES (new.rowid, new.plain);
END;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT) STRICT;
CREATE VIEW IF NOT EXISTS located AS
    SELECT path, hash, size, mtime_ns, gone, origin FROM paths
    UNION ALL
    SELECT p.path || '#' || c.part || '/' || COALESCE(NULLIF(c.name, ''), 'attachment'),
           c.hash, c.size, p.mtime_ns, NULL, 'mail'
    FROM parts c
    JOIN mails m ON m.hash = c.mail_hash AND m.removed IS NULL
    JOIN paths p ON p.hash = c.mail_hash AND p.origin = 'mail' AND p.gone IS NULL;
CREATE TRIGGER IF NOT EXISTS paths_mail_only_insert BEFORE INSERT ON paths
    WHEN NEW.origin = 'mail'
     AND NOT EXISTS (SELECT 1 FROM documents d
                     WHERE d.hash = NEW.hash AND d.kind = 'mail')
BEGIN
    SELECT RAISE(ABORT, 'a mail location must belong to a mail');
END;
CREATE TRIGGER IF NOT EXISTS paths_mail_only_update BEFORE UPDATE ON paths
    WHEN NEW.origin = 'mail'
     AND NOT EXISTS (SELECT 1 FROM documents d
                     WHERE d.hash = NEW.hash AND d.kind = 'mail')
BEGIN
    SELECT RAISE(ABORT, 'a mail location must belong to a mail');
END;
"""

SUMMARY_TRIGGERS = """
CREATE TRIGGER IF NOT EXISTS texts_summary_insert AFTER INSERT ON texts BEGIN
    UPDATE documents SET summary=NULL WHERE hash=new.hash;
END;
CREATE TRIGGER IF NOT EXISTS texts_summary_update AFTER UPDATE OF text ON texts BEGIN
    UPDATE documents SET summary=NULL WHERE hash=old.hash;
END;
CREATE TRIGGER IF NOT EXISTS texts_summary_delete AFTER DELETE ON texts BEGIN
    UPDATE documents SET summary=NULL WHERE hash=old.hash;
END;
"""


def connect(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.execute("PRAGMA foreign_keys=ON")
    conn.enable_load_extension(True)
    conn.load_extension(os.environ["SQLITE_VEC_LIB"])
    conn.enable_load_extension(False)
    conn.executescript(SCHEMA)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(documents)")}
    if "summary" not in columns:
        conn.execute("ALTER TABLE documents ADD COLUMN summary TEXT")
    conn.executescript(SUMMARY_TRIGGERS)
    ensure_vector_trigger(conn)
    conn.commit()
    return conn


def ensure_vector_trigger(conn):
    """vec0 has no foreign keys; pages owns each vector by rowid."""
    if vectors_exist(conn):
        conn.execute("""CREATE TRIGGER IF NOT EXISTS pages_delete_vector
                        AFTER DELETE ON pages BEGIN
                            DELETE FROM page_vectors WHERE rowid=old.id;
                        END""")


def content_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def files(root):
    """Files to index under root: not hidden, not in tooling folders, and not below
    a folder holding an .indexignore marker."""
    for folder, folders, names in os.walk(root):
        if IGNORE_MARKER in names:
            folders.clear()
            continue
        folders[:] = sorted(name for name in folders
                            if not name.startswith(".") and name not in SKIPPED_DIRS)
        for name in sorted(names):
            path = Path(folder, name)
            if not name.startswith(".") and path.suffix.lower() in SUFFIXES and path.is_file():
                yield path.resolve()


def sync(conn, roots):
    """Make paths mirror the files under roots, keeping deleted ones as history.
    Returns added, moved, newly removed and excluded paths."""
    for root in roots:
        if not Path(root).is_dir():
            raise SystemExit(f"document folder not found: {root}")
    before = list(conn.execute("SELECT path, hash, gone FROM paths WHERE origin='scan'"))
    known = {path: digest for path, digest, gone in before}
    seen, affected = {}, set()
    for root in roots:
        for path in files(root):
            key = str(path)
            row = None
            try:
                stat = path.stat()
                row = conn.execute("SELECT hash, size, mtime_ns FROM paths WHERE path=?",
                                   (key,)).fetchone()
                if row and row[1:] == (stat.st_size, stat.st_mtime_ns):
                    digest = row[0]
                else:
                    digest = content_hash(path)
            except OSError as exc:
                print(f"unreadable, skipped: {path}: {exc}", file=sys.stderr)
                if row := conn.execute("SELECT hash FROM paths WHERE path=?",
                                       (key,)).fetchone():
                    seen[key] = row[0]
                continue
            if row and row[0] != digest:
                affected.add(row[0])
            add_document(conn, digest, "file")
            add_path(conn, key, digest, stat.st_size, stat.st_mtime_ns, "scan")
            seen[key] = digest
    unseen = [(path, digest) for path, digest, gone in before
              if path not in seen and gone is None]
    excluded = [path for path, _digest in unseen if Path(path).exists()]
    vanished = {path: digest for path, digest in unseen if path not in excluded}
    # Exclusion removes the location; the content stays reusable if the marker goes.
    conn.executemany("DELETE FROM paths WHERE path=?", [(path,) for path in excluded])
    now = int(time.time())
    conn.executemany("UPDATE paths SET gone=? WHERE path=?", [(now, path) for path in vanished])
    affected.update(vanished.values())
    for path, digest in unseen:
        if path in excluded and conn.execute("SELECT 1 FROM parts WHERE hash=?",
                                             (digest,)).fetchone():
            affected.add(digest)
    for digest in affected:
        forget(conn, digest, now)
    conn.commit()
    arrived = {path: digest for path, digest in seen.items() if path not in known}
    moved = [(old, new) for new, digest in arrived.items()
             for old, old_digest in vanished.items() if old_digest == digest]
    return dict(added=len(arrived) - len(moved), moved=moved,
                removed=len(vanished) - len(moved), excluded=len(excluded))


def pending(conn, work):
    """Openable documents missing page vectors ("embed") or page texts ("read")."""
    table = {"embed": "pages", "read": "texts"}[work]
    return conn.execute(f"""
        SELECT d.hash, MIN(l.path), d.pages, d.kind
        FROM documents d JOIN located l ON l.hash = d.hash
        WHERE l.gone IS NULL
          AND NOT EXISTS (SELECT 1 FROM mails m
                          WHERE m.hash = d.hash AND m.removed IS NOT NULL)
        GROUP BY d.hash
        HAVING d.pages IS NULL OR d.pages > (SELECT COUNT(*) FROM {table} WHERE {table}.hash = d.hash)
        ORDER BY MIN(l.path)""").fetchall()


def pending_summaries(conn):
    """Live non-mail documents whose complete, nonempty text has no summary."""
    return conn.execute("""
        SELECT d.hash, MIN(l.path)
        FROM documents d JOIN located l ON l.hash = d.hash
        WHERE d.kind != 'mail' AND d.summary IS NULL AND l.gone IS NULL
          AND d.pages > 0
          AND d.pages = (SELECT COUNT(*) FROM texts t WHERE t.hash = d.hash)
          AND EXISTS (SELECT 1 FROM texts t
                      WHERE t.hash = d.hash AND length(trim(t.text)) > 0)
        GROUP BY d.hash
        ORDER BY MIN(l.path)""").fetchall()


def document_text(conn, digest):
    return conn.execute(
        "SELECT page, text FROM texts WHERE hash=? ORDER BY page", (digest,)).fetchall()


def document_summary(conn, digest):
    row = conn.execute("SELECT summary FROM documents WHERE hash=?", (digest,)).fetchone()
    return row[0] if row else None


def add_summary(conn, digest, summary):
    conn.execute("UPDATE documents SET summary=? WHERE hash=?", (summary, digest))


def embedded_pages(conn, digest):
    return {page for (page,) in conn.execute("SELECT page FROM pages WHERE hash=?", (digest,))}


def read_pages(conn, digest):
    return {page for (page,) in conn.execute("SELECT page FROM texts WHERE hash=?", (digest,))}


def add_text(conn, digest, page, route, text):
    """Write a page's text, replacing what was there; the caller commits."""
    from .plain import plain
    body = text if route in ("M", "D") else plain(text)
    conn.execute("INSERT INTO texts(hash, page, route, text, plain) VALUES (?,?,?,?,?) "
                 "ON CONFLICT(hash, page) DO UPDATE SET route=excluded.route, "
                 "text=excluded.text, plain=excluded.plain",
                 (digest, page, route, text, body))


def add_document(conn, digest, kind):
    conn.execute("INSERT OR IGNORE INTO documents(hash, kind) VALUES (?,?)", (digest, kind))


def add_path(conn, path, digest, size, mtime_ns, origin):
    conn.execute(
        "INSERT INTO paths(path, hash, size, mtime_ns, origin) VALUES (?,?,?,?,?) "
        "ON CONFLICT(path) DO UPDATE SET hash=excluded.hash, size=excluded.size, "
        "mtime_ns=excluded.mtime_ns, gone=NULL, origin=excluded.origin",
        (path, digest, size, mtime_ns, origin))


def vectors_exist(conn):
    return bool(conn.execute(
        "SELECT 1 FROM sqlite_master WHERE name='page_vectors'").fetchone())


def drop_vector(conn, digest, page):
    """Forget one page's vector so the next run embeds the page again."""
    conn.execute("DELETE FROM pages WHERE hash=? AND page=?", (digest, page))


def clear_pages(conn, digest):
    """Forget a document's texts and vectors, keeping identity and provenance."""
    conn.execute("DELETE FROM pages WHERE hash=?", (digest,))
    conn.execute("DELETE FROM texts WHERE hash=?", (digest,))


def text_pages(conn, digest):
    """Pages of a text document that hold something to embed."""
    return {page for (page,) in conn.execute(
        "SELECT page FROM texts WHERE hash=? AND text != ''", (digest,))}


def origin(conn, digest):
    """A filed copy wins; otherwise mail is the source of a carried document."""
    if conn.execute("SELECT 1 FROM paths WHERE hash=? AND origin='scan' AND gone IS NULL",
                    (digest,)).fetchone():
        return "scan"
    return "mail" if conn.execute("SELECT 1 FROM parts WHERE hash=?", (digest,)).fetchone() \
        else "scan"


def live_carrier(conn, digest):
    return conn.execute("""
        SELECT 1 FROM parts c
        JOIN mails m ON m.hash = c.mail_hash AND m.removed IS NULL
        JOIN paths p ON p.hash = c.mail_hash AND p.origin = 'mail' AND p.gone IS NULL
        WHERE c.hash=? LIMIT 1""", (digest,)).fetchone() is not None


def retained(conn, digest):
    """Whether content still has a reason to remain indexed.

    Mail-carried content needs a live carrier or a live filed copy. A plain filed
    document keeps its tombstone when its only file disappears.
    """
    if live_carrier(conn, digest):
        return True
    carried = conn.execute("SELECT 1 FROM parts WHERE hash=?", (digest,)).fetchone()
    condition = "gone IS NULL" if carried else "1"
    return conn.execute(f"SELECT 1 FROM paths WHERE hash=? AND origin='scan' AND {condition}",
                        (digest,)).fetchone() is not None


def delete_document(conn, digest):
    conn.execute("DELETE FROM documents WHERE hash=?", (digest,))


def prune_carrier(conn, digest):
    """Delete a forgotten mail anchor once no attachment needs its identity."""
    if conn.execute("SELECT 1 FROM mails WHERE hash=? AND removed IS NOT NULL",
                    (digest,)).fetchone() and not conn.execute(
                        "SELECT 1 FROM parts WHERE mail_hash=?", (digest,)).fetchone():
        delete_document(conn, digest)


def forget(conn, digest, now=None):
    """Remove one document's active presence; returns whether its row was deleted.

    Forgetting a mail keeps a slim identity only while a surviving attachment
    needs its provenance. The caller commits.
    """
    now = int(time.time()) if now is None else now
    row = conn.execute("SELECT kind FROM documents WHERE hash=?", (digest,)).fetchone()
    if not row:
        return True
    if row[0] != "mail":
        if retained(conn, digest):
            return False
        carriers = [carrier for (carrier,) in conn.execute(
            "SELECT DISTINCT mail_hash FROM parts WHERE hash=?", (digest,))]
        delete_document(conn, digest)
        for carrier in carriers:
            prune_carrier(conn, carrier)
        return True

    carried = [attached for (attached,) in conn.execute(
        "SELECT DISTINCT hash FROM parts WHERE mail_hash=?", (digest,))]
    conn.execute("DELETE FROM paths WHERE hash=? AND origin='mail'", (digest,))
    clear_pages(conn, digest)
    conn.execute("UPDATE mails SET removed=? WHERE hash=?", (now, digest))
    for attached in carried:
        if not retained(conn, attached):
            forget(conn, attached, now)
    prune_carrier(conn, digest)
    return not conn.execute("SELECT 1 FROM documents WHERE hash=?", (digest,)).fetchone()


def page_text(conn, digest, page):
    """(route, text) of a page, or None when it has not been read."""
    return conn.execute("SELECT route, text FROM texts WHERE hash=? AND page=?",
                        (digest, page)).fetchone()


def resolve(conn, target):
    """The stored location that target names: itself, or the only one containing it."""
    if conn.execute("SELECT 1 FROM located WHERE path=?", (target,)).fetchone():
        return target
    paths = [path for (path,) in conn.execute(
        "SELECT path FROM located WHERE instr(path, ?) > 0 ORDER BY path", (target,))]
    if len(paths) == 1:
        return paths[0]
    if not paths:
        raise SystemExit(f"no indexed document matches {target}")
    raise SystemExit(f"{len(paths)} documents match {target}:\n" + "\n".join(paths))


def document(conn, path):
    """One document by location: metadata, all known locations, and page texts."""
    row = conn.execute(f"""SELECT l.hash, d.pages, d.summary, l.size, l.mtime_ns, {LABEL}
                           FROM located l LEFT JOIN documents d ON d.hash = l.hash
                           WHERE l.path=?""", (path,)).fetchone()
    if row is None:
        raise SystemExit(f"not indexed: {path}; run ingest first")
    digest, count, summary, size, mtime_ns, kind = row
    return {
        "hash": digest, "kind": kind, "page_count": count, "size": size,
        "summary": summary, "mtime_ns": mtime_ns,
        "mail": conn.execute(
            "SELECT message_id, thread, subject, sender, recipients, sent, mailboxes, removed "
            "FROM mails WHERE hash=?", (digest,)).fetchone(),
        "parts": carried(conn, digest),
        "origins": arrived_with(conn, digest),
        "paths": conn.execute(
            "SELECT path, gone FROM located WHERE hash=? ORDER BY gone IS NOT NULL, path",
            (digest,)).fetchall(),
        "pages": conn.execute("SELECT page, route, text FROM texts WHERE hash=? ORDER BY page",
                             (digest,)).fetchall(),
    }


def arrived_with(conn, digest):
    """The messages that carried a document: (path, subject, sender, date, removed)."""
    return conn.execute("""
        SELECT DISTINCT (SELECT l.path FROM located l WHERE l.hash = m.hash
                         AND l.origin = 'mail' AND l.gone IS NULL ORDER BY l.path LIMIT 1),
               m.subject, m.sender, m.sent, m.removed
        FROM parts c JOIN mails m ON m.hash = c.mail_hash
        WHERE c.hash=? ORDER BY m.sent DESC""", (digest,)).fetchall()


def carried(conn, digest):
    """The attachments a message carried, as (name, path, size)."""
    return conn.execute("""
        SELECT c.name, (SELECT l.path FROM located l WHERE l.hash = c.hash
                        ORDER BY l.gone IS NOT NULL, l.origin != 'scan', l.path LIMIT 1), c.size
        FROM parts c WHERE c.mail_hash=? ORDER BY c.part""", (digest,)).fetchall()


def find_texts(conn, query, limit):
    """Pages whose text matches an FTS5 query, best first:
    (path, gone, page, snippet, kind)."""
    return conn.execute(f"""
        WITH here AS (
            SELECT hash, path, gone,
                   ROW_NUMBER() OVER (PARTITION BY hash
                                      ORDER BY gone IS NOT NULL, origin != 'scan', path)
                       AS first
            FROM located)
        SELECT here.path, here.gone, t.page, snippet(texts_fts, 0, '', '', ' … ', 12),
               {LABEL}
        FROM texts_fts JOIN texts t ON t.rowid = texts_fts.rowid
        JOIN here ON here.hash = t.hash AND here.first = 1
        LEFT JOIN documents d ON d.hash = t.hash
        WHERE texts_fts MATCH ? ORDER BY rank LIMIT ?""", (query, limit)).fetchall()


def set_page_count(conn, digest, count):
    conn.execute("UPDATE documents SET pages=? WHERE hash=?", (count, digest))


def require_embedder(conn, model):
    """Vectors from different models are not comparable, so an index holds one model."""
    row = conn.execute("SELECT value FROM meta WHERE key='embedder'").fetchone()
    if row and row[0] != model:
        raise SystemExit(f"index was built with {row[0]}, not {model}; "
                         "delete the database to rebuild it")
    if not row:
        conn.execute("INSERT INTO meta VALUES ('embedder', ?)", (model,))
        conn.commit()


def add_page(conn, digest, page, vector):
    conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS page_vectors USING vec0("
                 f"embedding float[{len(vector)}] distance_metric=cosine)")
    ensure_vector_trigger(conn)
    page_id = conn.execute("INSERT INTO pages(hash, page) VALUES (?,?)",
                           (digest, page)).lastrowid
    conn.execute("INSERT INTO page_vectors(rowid, embedding) VALUES (?,?)",
                 (page_id, array("f", vector).tobytes()))


K_MAX = 4096  # sqlite-vec's largest k


def nearest_pages(conn, vector, limit, scope=None, documents=20):
    """The closest pages, as (path, hash, gone, page, distance, kind), presenting the
    file where it lives now and else where it last lived. The search widens until
    the pages cover the wanted number of documents."""
    if not vectors_exist(conn):
        raise SystemExit("nothing is indexed yet; run ingest first")
    k = limit
    while True:
        hits = closest(conn, vector, k, scope)
        if len({hit[1] for hit in hits}) >= documents or k >= K_MAX:
            return hits
        k = min(k * 4, K_MAX)


def quantized(vector):
    """The vector as int8 bytes; per-vector scaling leaves cosine distances unchanged."""
    peak = max(abs(x) for x in vector)
    scale = 127 / peak if peak else 1.0
    return array("b", [round(x * scale) for x in vector]).tobytes()


def closest(conn, vector, k, scope):
    row = conn.execute("SELECT value FROM meta WHERE key='vectors'").fetchone()
    int8 = row and row[0] == "int8"
    blob = quantized(vector) if int8 else array("f", vector).tobytes()
    match = "vec_int8(?)" if int8 else "?"
    only = {"mail": f"WHERE {MAIL_SIDE}",
            "document": f"WHERE {FILED}"}.get(scope, "")
    return conn.execute(f"""
        WITH here AS (
            SELECT hash, path, gone,
                   ROW_NUMBER() OVER (PARTITION BY hash
                                      ORDER BY gone IS NOT NULL, origin != 'scan', path)
                       AS first
            FROM located)
        SELECT here.path, pages.hash, here.gone, pages.page, v.distance, {LABEL}
        FROM (SELECT rowid, distance FROM page_vectors
              WHERE embedding MATCH {match} AND k = ?) v
        JOIN pages ON pages.id = v.rowid
        JOIN here ON here.hash = pages.hash AND here.first = 1
        LEFT JOIN documents d ON d.hash = pages.hash
        {only}
        ORDER BY v.distance""", (blob, k)).fetchall()


def canonical_roots(roots):
    """Resolved root directories in configuration order, without duplicates."""
    seen = []
    for root in roots or ():
        path = Path(root).resolve()
        if path not in seen:
            seen.append(path)
    return seen


def relative_under(path, root):
    """Path below root, using / separators; None when root does not contain it."""
    try:
        relative = Path(path).resolve().relative_to(root)
    except ValueError:
        return None
    return relative.as_posix()


def document_path_rows(conn, roots):
    """(path, root, relative) for every filed location under a known root."""
    resolved = canonical_roots(roots)
    rows = []
    for (path,) in conn.execute("SELECT path FROM paths WHERE origin='scan' ORDER BY path"):
        matches = [(root, relative) for root in resolved
                   if (relative := relative_under(path, root)) is not None]
        if matches:
            root, relative = max(matches, key=lambda item: len(str(item[0])))
            rows.append((path, str(root), relative))
    return resolved, rows


def export(source_path, target_path, android=False, roots=None):
    """A slim copy of the index, every vector quantized to int8.

    An Android export also records the indexed roots and each filed path's path
    below its root, so the phone can walk a SAF tree without knowing the Mac's
    absolute layout.
    """
    src = sqlite3.connect(Path(source_path).resolve().as_uri() + "?mode=ro", uri=True,
                          timeout=30)
    src.enable_load_extension(True)
    src.load_extension(os.environ["SQLITE_VEC_LIB"])
    src.enable_load_extension(False)
    row = src.execute("SELECT vec_length(embedding) FROM page_vectors LIMIT 1").fetchone()
    if not row:
        src.close()
        raise SystemExit("nothing is indexed yet; run ingest first")
    width = row[0]
    target = Path(target_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = str(target) + ".tmp"
    dst = sqlite3.connect(tmp_path)
    dst.enable_load_extension(True)
    dst.load_extension(os.environ["SQLITE_VEC_LIB"])
    dst.enable_load_extension(False)
    src.backup(dst)
    dst.execute("DROP TABLE page_vectors")
    if android:
        dst.execute("CREATE TABLE page_vectors("
                    "rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL) STRICT")
    else:
        dst.execute("CREATE VIRTUAL TABLE page_vectors USING vec0("
                    f"embedding int8[{width}] distance_metric=cosine)")
    for rowid, blob in src.execute(
            "SELECT rowid, embedding FROM page_vectors ORDER BY rowid"):
        vector = quantized(array("f", blob))
        if android:
            dst.execute("INSERT INTO page_vectors(rowid, embedding) VALUES (?,?)",
                        (rowid, vector))
        else:
            dst.execute("INSERT INTO page_vectors(rowid, embedding) "
                        "VALUES (?, vec_int8(?))", (rowid, vector))
    dst.execute("INSERT OR REPLACE INTO meta VALUES ('vectors', 'int8')")
    if android:
        resolved, rows = document_path_rows(src, roots)
        dst.execute("DROP TABLE IF EXISTS document_paths")
        dst.execute("CREATE TABLE document_paths("
                    "path TEXT PRIMARY KEY, root TEXT NOT NULL, "
                    "relative TEXT NOT NULL) STRICT")
        dst.executemany("INSERT INTO document_paths(path, root, relative) VALUES (?,?,?)",
                        rows)
        dst.execute("INSERT OR REPLACE INTO meta VALUES ('document_roots', ?)",
                    (json.dumps([str(root) for root in resolved], ensure_ascii=False),))
        dst.execute("INSERT OR REPLACE INTO meta VALUES ('layout', 'android-1')")
    dst.commit()
    dst.execute("VACUUM")
    dst.commit()
    dst.close()
    src.close()
    os.replace(tmp_path, target)
