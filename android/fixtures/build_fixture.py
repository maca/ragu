#!/usr/bin/env python3
"""Build a deterministic, model-free Android index for host and device tests."""
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from ragu import store  # noqa: E402

OUT = Path(os.environ.get("RAGU_FIXTURE_OUT", Path(__file__).with_name("ragu-fixture.db")))
MODEL = "Qwen3-VL-Embedding-8B-8bit-mlx"
DIMENSIONS = 4096
VECTORS = {
    "tax": {0: 1.0},
    "tax-second": {0: 0.95, 3: 0.05},
    "lease": {1: 1.0},
    "invoice": {2: 1.0},
    "other": {3: 1.0},
}
DOCUMENTS = [
    ("ES-2024-Renta", "file", "/fixture/documents/Impuestos/Renta-2024.pdf", 1,
     "Impuesto sobre la Renta de las Personas Físicas. Ejercicio 2024. Liquidación provisional.",
     "tax"),
    ("ES-2024-Renta", "file", "/fixture/documents/Impuestos/Renta-2024.pdf", 2,
     "Resultado de la declaración: 1.234,56 EUR. Domiciliación bancaria.",
     "tax-second"),
    ("DE-Mietvertrag", "file", "/fixture/documents/Wohnung/Mietvertrag.pdf", 1,
     "Mietvertrag für die Wohnung Musterstraße 8. Kaution: 1.500,00 EUR.",
     "lease"),
    ("MAIL-Invoice", "mail", "/fixture/Mail/invoice.eml", 1,
     "Invoice INV-2026-042 for consulting services. Total due: EUR 240.00.",
     "invoice"),
    ("OTHER", "file", "/fixture/documents/Other/Notes.pdf", 1,
     "A completely unrelated page about bicycle maintenance.",
     "other"),
]
QUERIES = [
    {"id": "es-tax", "language": "es", "question": "¿Cuál es el resultado de mi declaración de la renta de 2024?",
     "vector": "tax", "expected_path": "/fixture/documents/Impuestos/Renta-2024.pdf"},
    {"id": "de-lease", "language": "de", "question": "Welche Kaution steht im Mietvertrag?",
     "vector": "lease", "expected_path": "/fixture/documents/Wohnung/Mietvertrag.pdf"},
    {"id": "en-invoice", "language": "en", "question": "What is the total due on the consulting invoice?",
     "vector": "invoice", "expected_path": "/fixture/Mail/invoice.eml"},
]


def vector(name):
    values = [0.0] * DIMENSIONS
    for index, value in VECTORS[name].items():
        values[index] = value
    return values


def digest(identity):
    return hashlib.sha256(identity.encode()).hexdigest()


def build():
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "source.db"
        with store.connect(source) as conn:
            store.require_embedder(conn, MODEL)
            added = set()
            for identity, kind, path, page, text, vector_name in DOCUMENTS:
                doc = digest(identity)
                if identity not in added:
                    store.add_document(conn, doc, kind)
                    store.add_path(conn, path, doc, len(text), 1704067200000000000,
                                   "mail" if kind == "mail" else "scan")
                    store.set_page_count(conn, doc, 2 if identity == "ES-2024-Renta" else 1)
                    if kind == "mail":
                        conn.execute(
                            "INSERT INTO mails(hash, message_id, thread, subject, sender, "
                            "recipients, sent, mailboxes) VALUES (?,?,?,?,?,?,?,?)",
                            (doc, "<invoice@fixture>", "thread-invoice", "Consulting invoice",
                             "billing@example.test", "me@example.test",
                             "2026-01-04T10:00:00+00:00", "inbox"))
                    added.add(identity)
                store.add_text(conn, doc, page, "M" if kind == "mail" else "L", text)
                store.add_page(conn, doc, page, vector(vector_name))
            conn.commit()
        store.export(source, OUT, android=True)

    with sqlite3.connect(OUT) as conn:
        assert conn.execute("SELECT value FROM meta WHERE key='layout'").fetchone() == ("android-1",)
        assert conn.execute("SELECT count(*) FROM pages").fetchone()[0] == len(DOCUMENTS)
        assert all(len(blob) == DIMENSIONS for (blob,) in conn.execute(
            "SELECT embedding FROM page_vectors"))
    metadata = {
        "database": OUT.name,
        "embedder": MODEL,
        "dimensions": DIMENSIONS,
        "vectors": VECTORS,
        "queries": QUERIES,
    }
    OUT.with_name("fixture.json").write_text(
        json.dumps(metadata, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    build()
