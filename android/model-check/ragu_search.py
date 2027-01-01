#!/usr/bin/env python3
"""Host-side reference search over an `android-1` Ragu index.

Mirrors pocketpal/android/app/src/main/java/com/pocketpalai/ragu/RaguVector.kt
and SqliteRaguIndex.kt: per-vector int8 quantisation, int8 cosine similarity,
top 4096 pages, 20 documents / 80 pages.
"""
import glob
import json
import math
import sqlite3
import sys
from pathlib import Path


def _import_numpy():
    try:
        import numpy as np
        return np
    except ImportError:
        pass
    for root in sorted(glob.glob("/nix/store/*-python3.12-numpy-*/lib/python3.12/site-packages")):
        if root not in sys.path:
            sys.path.insert(0, root)
        try:
            import numpy as np
            return np
        except ImportError:
            continue
    raise SystemExit("numpy is required (nixpkgs python312Packages.numpy is available in the store)")


np = _import_numpy()

DIMENSIONS = 4096
K_MAX = 4096


def quantize(vector):
    values = np.asarray(vector, dtype=np.float64)
    if values.size != DIMENSIONS:
        raise ValueError(f"expected {DIMENSIONS} dimensions, got {values.size}")
    peak = float(np.max(np.abs(values))) if values.size else 0.0
    scale = 127.0 / peak if peak > 0.0 else 1.0
    quantized = np.rint(values * scale)
    quantized = np.clip(quantized, -127.0, 127.0).astype(np.int8)
    return quantized


class AndroidIndex:
    def __init__(self, path):
        self.path = str(path)
        conn = sqlite3.connect(f"file:{Path(path).resolve()}?mode=ro", uri=True)
        self.meta = dict(conn.execute("SELECT key, value FROM meta"))
        rows = conn.execute(
            "SELECT pv.rowid, p.hash, p.page, pv.embedding "
            "FROM page_vectors pv JOIN pages p ON p.id = pv.rowid ORDER BY pv.rowid"
        ).fetchall()
        self.rowids = np.empty(len(rows), dtype=np.int64)
        self.hashes = []
        self.pages = np.empty(len(rows), dtype=np.int32)
        self.vectors = np.empty((len(rows), DIMENSIONS), dtype=np.int8)
        for i, (rowid, digest, page, blob) in enumerate(rows):
            if len(blob) != DIMENSIONS:
                raise ValueError(f"page vector {rowid} has {len(blob)} dimensions")
            self.rowids[i] = rowid
            self.hashes.append(digest)
            self.pages[i] = page
            self.vectors[i] = np.frombuffer(blob, dtype=np.int8)
        self.norms = np.sqrt(np.sum(self.vectors.astype(np.int32) ** 2, axis=1))
        self.locations = {}
        for digest, path in conn.execute(
            "SELECT hash, path FROM located ORDER BY hash, gone IS NOT NULL, origin != 'scan', path"
        ):
            self.locations.setdefault(digest, path)
        conn.close()

    def ranking(self, query_vector, pages=K_MAX):
        query = quantize(query_vector)
        query_norm = float(np.sqrt(np.sum(query.astype(np.int32) ** 2)))
        if query_norm == 0.0:
            return []
        dots = self.vectors.astype(np.int32) @ query.astype(np.int32)
        denom = self.norms * query_norm
        scores = np.divide(dots.astype(np.float64), denom, out=np.zeros(len(dots)), where=denom != 0.0)
        # Kotlin tie-breaks equal scores by ascending rowid.
        order = np.lexsort((self.rowids, -scores))[: pages]
        return [
            {
                "rowid": int(self.rowids[i]),
                "hash": self.hashes[i],
                "page": int(self.pages[i]),
                "score": float(scores[i]),
            }
            for i in order
        ]

    def search(self, query_vector, documents=20, pages=80):
        hits = self.ranking(query_vector)
        grouped = {}
        for position, hit in enumerate(hits):
            existing = grouped.get(hit["hash"])
            if existing is None:
                if len(grouped) >= documents:
                    continue
                grouped[hit["hash"]] = [hit]
            elif position < pages:
                existing.append(hit)
        results = []
        for digest, page_hits in grouped.items():
            for hit in page_hits:
                results.append(
                    {
                        "hash": digest,
                        "path": self.locations.get(digest),
                        "page": hit["page"],
                        "rowid": hit["rowid"],
                        "score": hit["score"],
                    }
                )
        return results

    def top_documents(self, query_vector, limit=20):
        docs = []
        seen = set()
        for hit in self.ranking(query_vector):
            digest = hit["hash"]
            if digest in seen:
                continue
            seen.add(digest)
            docs.append(
                {
                    "rank": len(docs) + 1,
                    "hash": digest,
                    "path": self.locations.get(digest),
                    "page": hit["page"],
                    "rowid": hit["rowid"],
                    "score": hit["score"],
                }
            )
            if len(docs) >= limit:
                break
        return docs


def cosine(left, right):
    a = np.asarray(left, dtype=np.float64)
    b = np.asarray(right, dtype=np.float64)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b) / denom) if denom else 0.0


def int8_cosine(left, right):
    a = quantize(left).astype(np.int32)
    b = quantize(right).astype(np.int32)
    denom = math.sqrt(float(np.sum(a * a))) * math.sqrt(float(np.sum(b * b)))
    return float(np.sum(a * b) / denom) if denom else 0.0


def top_documents_overlap(reference_docs, candidate_docs):
    ref_hashes = [doc["hash"] for doc in reference_docs]
    cand_hashes = [doc["hash"] for doc in candidate_docs]
    ref_set = set(ref_hashes)
    cand_set = set(cand_hashes)

    def recall_at(k):
        if not ref_hashes:
            return 0.0
        return len(set(ref_hashes[:k]) & set(cand_hashes[:k])) / min(k, len(ref_hashes))

    def overlap_at(k):
        total = min(k, len(ref_hashes), len(cand_hashes))
        if total == 0:
            return 0.0
        return len(set(ref_hashes[:k]) & set(cand_hashes[:k])) / total

    union = ref_set | cand_set
    top1 = 1.0 if ref_hashes[:1] == cand_hashes[:1] else 0.0
    return {
        "top1_same": top1,
        "overlap@5": overlap_at(5),
        "overlap@10": overlap_at(10),
        "overlap@20": overlap_at(20),
        "recall@10": recall_at(10),
        "recall@20": recall_at(20),
        "jaccard@20": len(ref_set & cand_set) / len(union) if union else 0.0,
        "common@20": sorted(ref_set & cand_set),
    }


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("usage: ragu_search.py DB VECTOR_JSON_OR_FILE QUERY_INDEX")
    db_path, vectors_path, query_index = sys.argv[1], sys.argv[2], int(sys.argv[3])
    data = json.load(open(vectors_path))
    vectors = data["vectors"] if isinstance(data, dict) and "vectors" in data else data
    index = AndroidIndex(db_path)
    docs = index.top_documents(vectors[query_index])
    print(json.dumps(docs, ensure_ascii=False, indent=2))
