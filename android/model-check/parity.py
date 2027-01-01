#!/usr/bin/env python3
"""Compare stock-PocketPal llama.rn Q4 query embeddings with Mac oMLX.

Inputs:
  * questions.json (English, German, Spanish)
  * oMLX reference vectors from the live /v1/embeddings endpoint (cached)
  * Android harness output containing llama.rn embeddings
  * the real android-1 index (.android/ragu-android.db)

Usage:
  parity.py --android-output .android/models/android-embeddings.json \
            --out android/model-check/results/parity.json
"""
import argparse
import glob
import json
import math
import os
import statistics
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from query_format import query_prompt, INSTRUCTION, EOS_TOKEN
from ragu_search import AndroidIndex, cosine, int8_cosine, top_documents_overlap, quantize


def load_tokenizer(path):
    if not path:
        return None
    candidates = []
    if Path(path).exists():
        candidates.append(str(Path(path)))
    candidates += sorted(glob.glob("/nix/store/*-python3.12-tokenizers-*/lib/python3.12/site-packages"))
    for candidate in candidates:
        if candidate.endswith("site-packages") and candidate not in sys.path:
            sys.path.insert(0, candidate)
    try:
        from tokenizers import Tokenizer
        return Tokenizer.from_file(path)
    except Exception as exc:
        print(f"warning: tokenizer check skipped: {exc}", file=sys.stderr)
        return None


def omlx_key():
    key = os.environ.get("OMLX_API_KEY") or os.environ.get("OPENAI_API_KEY")
    if key:
        return key
    key_file = Path(os.environ.get("RAGU_HOME", ".")) / "omlx-key"
    if key_file.exists():
        return key_file.read_text().strip()
    return ""


def fetch_omlx(questions, cache_path, refresh, model, base_url):
    texts = [q["text"] for q in questions]
    key = {
        "model": model,
        "instruction": INSTRUCTION,
        "eos": EOS_TOKEN,
        "texts": texts,
    }
    if cache_path.exists() and not refresh:
        cached = json.loads(cache_path.read_text())
        if cached.get("key") == key:
            print(f"oMLX reference vectors: cached ({cache_path})")
            batch_ms = cached.get("batch_ms")
            return cached["vectors"], ([batch_ms] if batch_ms is not None else [])
    payload = json.dumps({"model": model, "items": [{"text": t} for t in texts]}).encode()
    req = urllib.request.Request(
        base_url.rstrip("/") + "/embeddings",
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {omlx_key()}"},
    )
    print(f"oMLX reference vectors: requesting {len(texts)} items from {model}")
    import time
    started = time.monotonic()
    with urllib.request.urlopen(req, timeout=900) as response:
        body = json.load(response)
    elapsed_ms = (time.monotonic() - started) * 1000.0
    vectors = [entry["embedding"] for entry in body["data"]]
    if len(vectors) != len(texts):
        raise SystemExit(f"oMLX returned {len(vectors)} vectors for {len(texts)} items")
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps({"key": key, "vectors": vectors, "batch_ms": elapsed_ms}))
    return vectors, [elapsed_ms]


def stats(values):
    if not values:
        return {}
    return {
        "min": min(values),
        "max": max(values),
        "mean": statistics.fmean(values),
        "median": statistics.median(values),
    }


def main():
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser()
    parser.add_argument("--questions", default=str(root / "android/model-check/questions.json"))
    parser.add_argument("--db", default=str(root / ".android/ragu-android.db"))
    parser.add_argument("--android-output", required=True)
    parser.add_argument("--omlx-cache", default=str(root / ".android/models/omlx-reference.json"))
    parser.add_argument("--omlx-model", default=os.environ.get("RAGU_EMBEDDER", "Qwen3-VL-Embedding-8B-8bit-mlx"))
    parser.add_argument("--omlx-url", default=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:60000/v1"))
    parser.add_argument("--refresh-omlx", action="store_true")
    parser.add_argument("--tokenizer", default=None)
    parser.add_argument("--out", default=str(root / "android/model-check/results/parity.json"))
    parser.add_argument("--top", type=int, default=20)
    args = parser.parse_args()

    questions = json.loads(Path(args.questions).read_text())
    android = json.loads(Path(args.android_output).read_text())
    tokenizer = load_tokenizer(args.tokenizer)
    omlx_vectors, omlx_timings = fetch_omlx(
        questions, Path(args.omlx_cache), args.refresh_omlx, args.omlx_model, args.omlx_url
    )

    index = AndroidIndex(args.db)
    results = []
    for position, (question, reference, candidate) in enumerate(zip(questions, omlx_vectors, android["results"])):
        prompt = query_prompt(question["text"])
        expected_prompt = prompt
        token_count_expected = None
        expected_token_ids = None
        if tokenizer is not None:
            expected_token_ids = tokenizer.encode(prompt.removesuffix(EOS_TOKEN), add_special_tokens=True).ids
            token_count_expected = len(expected_token_ids)
        same_prompt = candidate.get("prompt") == expected_prompt
        same_tokens = (
            token_count_expected is None or candidate.get("tokens") == token_count_expected
        )
        same_token_ids = (
            expected_token_ids is None or candidate.get("token_ids") == expected_token_ids
        )
        vec_cos = cosine(reference, candidate["embedding"])
        q_cos = int8_cosine(reference, candidate["embedding"])
        ref_docs = index.top_documents(reference, limit=args.top)
        cand_docs = index.top_documents(candidate["embedding"], limit=args.top)
        overlap = top_documents_overlap(ref_docs, cand_docs)
        results.append(
            {
                "id": question["id"],
                "language": question["language"],
                "text": question["text"],
                "prompt_exact": same_prompt,
                "tokens": candidate.get("tokens"),
                "expected_tokens": token_count_expected,
                "tokens_match": same_tokens,
                "token_ids_match": same_token_ids,
                "dimensions": len(candidate["embedding"]),
                "reference_norm": math.sqrt(sum(v * v for v in reference)),
                "candidate_norm": math.sqrt(sum(v * v for v in candidate["embedding"])),
                "cosine": vec_cos,
                "int8_cosine": q_cos,
                "top_document_overlap": overlap,
                "reference_top_docs": ref_docs,
                "candidate_top_docs": cand_docs,
                "cold_ms": candidate.get("cold_ms"),
                "warm_ms": candidate.get("warm_ms"),
                "deterministic": candidate.get("deterministic"),
            }
        )

    cosines = [r["cosine"] for r in results]
    int8_cosines = [r["int8_cosine"] for r in results]
    overlap20 = [r["top_document_overlap"]["overlap@20"] for r in results]
    overlap10 = [r["top_document_overlap"]["overlap@10"] for r in results]
    overlap5 = [r["top_document_overlap"]["overlap@5"] for r in results]
    top1 = [r["top_document_overlap"]["top1_same"] for r in results]
    per_language = {}
    for language in sorted({r["language"] for r in results}):
        subset = [r for r in results if r["language"] == language]
        per_language[language] = {
            "questions": len(subset),
            "cosine": stats([r["cosine"] for r in subset]),
            "overlap@5": stats([r["top_document_overlap"]["overlap@5"] for r in subset]),
            "overlap@10": stats([r["top_document_overlap"]["overlap@10"] for r in subset]),
            "overlap@20": stats([r["top_document_overlap"]["overlap@20"] for r in subset]),
            "top1_same": sum(r["top_document_overlap"]["top1_same"] for r in subset) / len(subset),
        }

    report = {
        "reference": {
            "model": args.omlx_model,
            "endpoint": args.omlx_url.replace("/v1", ""),
            "instruction": INSTRUCTION,
            "eos_token": EOS_TOKEN,
            "batch_ms": omlx_timings[0] if omlx_timings else None,
        },
        "android": {
            "lib": android.get("lib"),
            "model": android.get("model"),
            "architecture": android.get("architecture"),
            "pooling_type": android.get("pooling_type"),
            "pooling_kv": android.get("pooling_kv"),
            "dimensions": android.get("dimensions"),
            "n_ctx": android.get("n_ctx"),
            "n_batch": android.get("n_batch"),
            "threads": android.get("threads"),
            "no_extra_bufts": android.get("no_extra_bufts"),
            "load_ms": android.get("load_ms"),
            "rss_after_load_kb": android.get("rss_after_load_kb"),
            "hwm_after_load_kb": android.get("hwm_after_load_kb"),
            "rss_end_kb": android.get("rss_end_kb"),
            "hwm_end_kb": android.get("hwm_end_kb"),
            "pss_kb": android.get("pss_kb"),
            "private_dirty_kb": android.get("private_dirty_kb"),
            "cold_ms": stats([r["cold_ms"] for r in results if r["cold_ms"] is not None]),
            "warm_ms": stats([r["warm_ms"] for r in results if r["warm_ms"] is not None]),
            "all_deterministic": all(r["deterministic"] for r in results),
            "all_prompts_exact": all(r["prompt_exact"] for r in results),
            "all_token_counts_match": all(r["tokens_match"] for r in results),
            "all_token_ids_match": all(r["token_ids_match"] for r in results),
            "all_dimensions_4096": all(r["dimensions"] == 4096 for r in results),
        },
        "index": {
            "path": args.db,
            "meta": index.meta,
            "pages": len(index.rowids),
            "documents": len(set(index.hashes)),
        },
        "aggregate": {
            "questions": len(results),
            "cosine": stats(cosines),
            "int8_cosine": stats(int8_cosines),
            "overlap@5": stats(overlap5),
            "overlap@10": stats(overlap10),
            "overlap@20": stats(overlap20),
            "top1_same": sum(top1) / len(top1),
            "per_language": per_language,
        },
        "results": results,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")

    print(f"wrote {out}")
    print(
        f"android: arch={android.get('architecture')} pooling={android.get('pooling_type')} "
        f"dims={android.get('dimensions')} lib={Path(str(android.get('lib'))).name}"
    )
    print(
        f"load={android.get('load_ms')} ms cold={report['android']['cold_ms']} "
        f"warm={report['android']['warm_ms']}"
    )
    print(
        f"rss_after_load={android.get('rss_after_load_kb')} kB hwm={android.get('hwm_end_kb')} kB "
        f"pss={android.get('pss_kb')} kB"
    )
    print(
        f"cosine min={report['aggregate']['cosine'].get('min'):.6f} "
        f"mean={report['aggregate']['cosine'].get('mean'):.6f} "
        f"int8 min={report['aggregate']['int8_cosine'].get('min'):.6f} "
        f"overlap@10 mean={report['aggregate']['overlap@10'].get('mean'):.4f} "
        f"overlap@20 mean={report['aggregate']['overlap@20'].get('mean'):.4f} "
        f"top1={report['aggregate']['top1_same']:.3f}"
    )
    for r in results:
        o = r["top_document_overlap"]
        print(
            f"  {r['id']:16s} cos={r['cosine']:.6f} int8={r['int8_cosine']:.6f} "
            f"ov5={o['overlap@5']:.2f} ov10={o['overlap@10']:.2f} ov20={o['overlap@20']:.2f} "
            f"top1={int(o['top1_same'])} tok={r['tokens']} prompt={r['prompt_exact']} ids={r['token_ids_match']}"
        )


if __name__ == "__main__":
    main()
