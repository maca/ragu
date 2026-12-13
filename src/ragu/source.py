"""Open indexed content without giving attachments a second file on disk."""
import hashlib
from pathlib import Path

import pymupdf

from . import mail


def of(conn, digest):
    """A live filed path, or the bytes from the newest message carrying the part."""
    row = conn.execute("SELECT path FROM paths WHERE hash=? AND origin='scan' "
                       "AND gone IS NULL ORDER BY path LIMIT 1", (digest,)).fetchone()
    if row:
        return Path(row[0])
    carriers = conn.execute("""
        SELECT p.path, c.part, m.sent
        FROM parts c JOIN mails m ON m.hash = c.mail_hash
        JOIN paths p ON p.hash = c.mail_hash AND p.origin = 'mail' AND p.gone IS NULL
        WHERE c.hash=?""", (digest,)).fetchall()
    if not carriers:
        raise FileNotFoundError(f"no live location for {digest}")
    path, number, _sent = max(carriers, key=lambda row: (mail.sent_at(row[2]), row[0]))
    envelope = mail.message(path)
    for part in mail.parts_of(envelope):
        if part["number"] == number:
            payload, _suffix = mail.unwrap(part["payload"])
            if hashlib.sha256(payload).hexdigest() != digest:
                raise ValueError(f"part {number} of {path} is not the indexed content")
            return payload
    raise FileNotFoundError(f"part {number} is no longer in {path}")


def opened(source):
    """A document from either form accepted by of()."""
    if isinstance(source, Path):
        return pymupdf.open(source)
    return pymupdf.open(stream=source)
