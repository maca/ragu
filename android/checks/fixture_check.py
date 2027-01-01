#!/usr/bin/env python3
"""Deterministically validate Android ragu fixture databases and manifests.

No model, network or mutable cache is involved. The vectors in fixture.json
are sparse test vectors; this script checks the schema, metadata, dimensions,
retrieval ranking and FTS behaviour they promise.
"""

import argparse
import json
import math
import sqlite3
import sys
from pathlib import Path

DIMENSIONS = 4096
EMBEDDER = "Qwen3-VL-Embedding-8B-8bit-mlx"
EXPECTED_QUERIES = {"es-tax", "de-lease", "en-invoice"}
EXPECTED_PATHS = {
    "es-tax": "/fixture/documents/Impuestos/Renta-2024.pdf",
    "de-lease": "/fixture/documents/Wohnung/Mietvertrag.pdf",
    "en-invoice": "/fixture/Mail/invoice.eml",
}


def fail(message):
    raise AssertionError(message)


def sparse_vector(values):
    vector = [0.0] * DIMENSIONS
    for key, value in values.items():
        index = int(key)
        if not 0 <= index < DIMENSIONS:
            fail(f"sparse vector index out of range: {index}")
        vector[index] = float(value)
    return vector


def cosine(left, right):
    dot = sum(a * b for a, b in zip(left, right))
    left_norm = math.sqrt(sum(a * a for a in left))
    right_norm = math.sqrt(sum(b * b for b in right))
    if left_norm == 0 or right_norm == 0:
        return 0.0
    return dot / (left_norm * right_norm)


def decode_int8(blob):
    if len(blob) != DIMENSIONS:
        fail(f"embedding has {len(blob)} bytes, expected {DIMENSIONS}")
    return [value if value < 128 else value - 256 for value in blob]


def validate_pair(database, manifest_path):
    manifest = json.loads(Path(manifest_path).read_text())
    if manifest.get("embedder") != EMBEDDER:
        fail(f"{manifest_path}: embedder is {manifest.get('embedder')!r}")
    if manifest.get("dimensions") != DIMENSIONS:
        fail(f"{manifest_path}: dimensions are {manifest.get('dimensions')!r}")
    if not Path(database).is_file():
        fail(f"missing fixture database: {database}")

    connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
    try:
        meta = dict(connection.execute("SELECT key, value FROM meta"))
        expected_meta = {
            "embedder": EMBEDDER,
            "vectors": "int8",
            "layout": "android-1",
        }
        if meta != expected_meta:
            fail(f"{database}: meta is {meta!r}, expected {expected_meta!r}")

        documents = connection.execute("SELECT count(*) FROM documents").fetchone()[0]
        pages = connection.execute("SELECT count(*) FROM pages").fetchone()[0]
        if documents != 4 or pages != 5:
            fail(f"{database}: expected 4 documents / 5 pages, got {documents}/{pages}")

        rows = connection.execute(
            """
            SELECT pg.id, p.path, p.origin, pg.hash, pg.page, pv.embedding
            FROM pages pg
            JOIN page_vectors pv ON pv.rowid = pg.id
            JOIN paths p ON p.hash = pg.hash
            ORDER BY pg.id
            """
        ).fetchall()
        if len(rows) != pages:
            fail(f"{database}: {len(rows)} page vectors for {pages} pages")

        embeddings = {}
        page_info = {}
        for rowid, path, origin, doc_hash, page, blob in rows:
            vector = decode_int8(blob)
            embeddings[rowid] = vector
            page_info[rowid] = {
                "path": path,
                "origin": origin,
                "hash": doc_hash,
                "page": page,
            }

        queries = manifest.get("queries", [])
        query_ids = {query.get("id") for query in queries}
        if query_ids != EXPECTED_QUERIES:
            fail(f"{manifest_path}: query ids are {sorted(query_ids)!r}")
        for query in queries:
            query_id = query["id"]
            expected_path = query["expected_path"]
            if expected_path != EXPECTED_PATHS[query_id]:
                fail(
                    f"{manifest_path}: {query_id} expected_path is "
                    f"{expected_path!r}, expected {EXPECTED_PATHS[query_id]!r}"
                )
            vector_name = query["vector"]
            query_vector = sparse_vector(manifest["vectors"][vector_name])
            ranked = sorted(
                (
                    (cosine(query_vector, embeddings[rowid]), rowid)
                    for rowid in embeddings
                ),
                reverse=True,
            )
            best_score, best_rowid = ranked[0]
            best = page_info[best_rowid]
            if best["path"] != expected_path:
                fail(
                    f"{database}: query {query_id} top path {best['path']!r}, "
                    f"expected {expected_path!r}"
                )
            if query_id == "es-tax":
                second = page_info[ranked[1][1]]
                if (second["path"], second["page"]) != (expected_path, 2):
                    fail(f"{database}: es-tax second result is {second!r}")
                expected_second = 127.0 / math.sqrt(127.0 * 127.0 + 7.0 * 7.0)
                if abs(ranked[1][0] - expected_second) > 1e-9:
                    fail(
                        f"{database}: es-tax second score {ranked[1][0]!r}, "
                        f"expected {expected_second!r}"
                    )
            if best_score <= 0:
                fail(f"{database}: query {query_id} has non-positive score")

        mail = connection.execute(
            "SELECT m.subject, m.sender, m.thread FROM mails m "
            "JOIN paths p ON p.hash = m.hash WHERE p.path = ?",
            (EXPECTED_PATHS["en-invoice"],),
        ).fetchone()
        if mail != ("Consulting invoice", "billing@example.test", "thread-invoice"):
            fail(f"{database}: invoice mail metadata is {mail!r}")

        lease_hits = connection.execute(
            "SELECT count(*) FROM texts_fts WHERE texts_fts MATCH ?", ("Kaution",)
        ).fetchone()[0]
        if lease_hits != 1:
            fail(f"{database}: FTS Kaution returned {lease_hits} hits")
        amount_hits = connection.execute(
            "SELECT count(*) FROM texts_fts WHERE texts_fts MATCH ?", ('"1.234,56"',)
        ).fetchone()[0]
        if amount_hits != 1:
            fail(f"{database}: FTS amount returned {amount_hits} hits")
        try:
            connection.execute(
                "SELECT count(*) FROM texts_fts WHERE texts_fts MATCH ?", ("AND",)
            )
            fail(f"{database}: invalid FTS expression AND was accepted")
        except sqlite3.OperationalError:
            pass
        if connection.execute("PRAGMA foreign_key_check").fetchall():
            fail(f"{database}: foreign_key_check is not empty")
    finally:
        connection.close()


def validate_copies(pairs):
    for database, manifest in pairs:
        validate_pair(database, manifest)
    first_json = Path(pairs[0][1]).read_bytes()
    for _, manifest in pairs[1:]:
        if Path(manifest).read_bytes() != first_json:
            fail(f"fixture manifests differ: {pairs[0][1]} != {manifest}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "pairs",
        nargs="+",
        metavar="DB JSON",
        help="fixture database and its manifest, provided as two arguments per pair",
    )
    args = parser.parse_args()
    if len(args.pairs) % 2:
        parser.error("provide complete DB/JSON pairs")
    pairs = [
        (args.pairs[index], args.pairs[index + 1])
        for index in range(0, len(args.pairs), 2)
    ]
    try:
        validate_copies(pairs)
    except AssertionError as error:
        print(f"fixture-check: FAIL: {error}", file=sys.stderr)
        return 1
    print(f"fixture-check: PASS ({len(pairs)} fixture database(s))")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
