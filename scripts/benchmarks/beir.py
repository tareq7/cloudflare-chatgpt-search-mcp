"""Fetch a reproducible BEIR sample (SciFact, NFCorpus, FiQA) with fixed BM25 candidates.

For each test query, BM25 (scripts/benchmarks/bm25.py) over title+text gives
the 16 candidates a search provider might return. A query is eligible when a
judged relevant document is among them. Queries are ordered by SHA-256 of
their ID: positions [0,80) are the development split checked in CI, [80,160)
the holdout (NFCorpus has 176 eligible test queries). Files are pinned to a dataset revision and SHA-256. Document text
is written to the output file only; it is never committed.
"""
import argparse, concurrent.futures, hashlib, json, pathlib, sys, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from bm25 import BM25  # noqa: E402

DATASETS = {
    "scifact": {"repository": "mteb/scifact", "revision": "cf10ab6856b15b0e670ef8ae5dae4e266c12d035", "license": "CC BY-SA 4.0 (BEIR); SciFact source data CC BY-NC 2.0",
                "files": {"corpus.jsonl": "f0d32db0d156b526d75921ed7a76f2cb912902631c87248c5c97c617bad0b60c", "queries.jsonl": "9db7df096f7414435d52bafcbacf814c30cea50eb565c1e8fa6d11440759bba8", "qrels/test.tsv": "0864bb985e0ca2367ba217977e72004d549054b2b06666ed9d4825ac7c21284c"}},
    "nfcorpus": {"repository": "mteb/nfcorpus", "revision": "52ac3f19d3449632d9f00aab0ad34a110fc03816", "license": "NFCorpus terms: free for academic use",
                 "files": {"corpus.jsonl": "ee3db77bc2183e66b9c114e6eca4adf44de381705b1f8c94de8efdd232f0c4ff", "queries.jsonl": "1b893f53f3f62e8f2949a6db619a9cb058e8d97901a5010e108e60c4ef5fd924", "qrels/test.tsv": "f8fba6ef3d4dd9c3a242a8ba4ae38276fc3622fce7dcbae764766d564542fd2a"}},
    "fiqa": {"repository": "mteb/fiqa", "revision": "5e59eeb3a7df6b85882112b747008547c21587ea", "license": "FiQA-2018 terms (BEIR redistribution)",
             "files": {"corpus.jsonl": "a5e31bffdcbab9dbe0ff849faa170a6e71b60587ff3a99a4272584183e64d729", "queries.jsonl": "95edd2939eda9de0b5bdae18352eb9b677a133d5965ec55dc911c863f9af7bb9", "qrels/test.tsv": "6adc2a640dcdd22bb8b3858f89107adef2a7c3db20a63550dfa7a0f71e379e44"}},
}
CANDIDATES = 16
PER_SPLIT = 80
MAX_TEXT, MAX_TITLE = 1500, 300
MAX_FILE_BYTES = 120_000_000
LIMITATIONS = [
    "Reranking of fixed candidates, not live web-search recall.",
    "BM25 (no stemming) stands in for a provider's first-stage ranking; real provider candidates differ.",
    "Unjudged candidates count as not relevant (BEIR convention).",
    "English only; MIRACL covers Arabic and French.",
    "Text clipped to the MCP's reranking input size.",
]


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def local_name(name, file):
    return name + "-" + file.replace("/", "-")


def download(root, name, file, expected):
    path = root / local_name(name, file)
    if not path.exists():
        spec = DATASETS[name]
        url = f"https://huggingface.co/datasets/{spec['repository']}/resolve/{spec['revision']}/{file}"
        temp = path.with_suffix(path.suffix + ".part")
        with urllib.request.urlopen(url, timeout=120) as response, temp.open("wb") as out:
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_FILE_BYTES:
                    raise ValueError("Dataset file exceeds expected size boundary: " + url)
                out.write(chunk)
        if digest(temp) != expected:
            raise ValueError("Digest mismatch: " + path.name)
        temp.replace(path)
    if digest(path) != expected:
        raise ValueError("Digest mismatch: " + path.name)


def order_key(name, qid):
    return hashlib.sha256(("search-mcp-beir-v1:" + name + ":" + qid).encode()).digest()


def read_jsonl(path):
    with path.open(encoding="utf-8") as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def sample(root, name, holdout):
    labels = {}
    for i, line in enumerate((root / local_name(name, "qrels/test.tsv")).read_text(encoding="utf-8").splitlines()):
        if i == 0 or not line.strip():
            continue
        qid, doc_id, score = line.split("\t")
        labels.setdefault(qid, {})[doc_id] = int(score)
    queries = {q["_id"]: q["text"].strip() for q in read_jsonl(root / local_name(name, "queries.jsonl")) if q["_id"] in labels}
    corpus = {d["_id"]: (str(d.get("title") or "").strip(), str(d.get("text") or "").strip()) for d in read_jsonl(root / local_name(name, "corpus.jsonl"))}
    index = BM25(((doc_id, title + " " + text) for doc_id, (title, text) in corpus.items()), queries.values())
    eligible = []
    for qid, text in queries.items():
        ranked = index.top(text, CANDIDATES)
        grades = labels[qid]
        if len(ranked) == CANDIDATES and any(grades.get(doc_id, 0) > 0 for doc_id, _ in ranked):
            eligible.append((qid, text, ranked, grades))
    eligible.sort(key=lambda row: order_key(name, row[0]))
    start = PER_SPLIT if holdout else 0
    chosen = eligible[start:start + PER_SPLIT]
    if len(chosen) != PER_SPLIT:
        raise ValueError(f"Insufficient eligible queries for {name}: {len(eligible)}")
    rows = []
    for qid, text, ranked, grades in chosen:
        documents = []
        for rank, (doc_id, _) in enumerate(ranked):
            title, body = corpus[doc_id]
            documents.append({"id": doc_id, "title": title[:MAX_TITLE], "text": body[:MAX_TEXT], "grade": min(3, max(0, grades.get(doc_id, 0))), "bm25_rank": rank + 1})
        rows.append({"id": name + ":" + qid, "dataset": name, "query": text, "documents": documents})
    return rows, {"test_queries": len(queries), "eligible": len(eligible), "selected": len(chosen)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--holdout", action="store_true", help="positions [80,160) instead of the development split [0,80)")
    args = ap.parse_args()
    root = pathlib.Path(args.cache)
    root.mkdir(parents=True, exist_ok=True)
    jobs = [(name, file, expected) for name, spec in DATASETS.items() for file, expected in spec["files"].items()]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        list(ex.map(lambda job: download(root, *job), jobs))
    rows, coverage = [], {}
    for name in DATASETS:
        q, info = sample(root, name, args.holdout)
        rows += q
        coverage[name] = {"repository": DATASETS[name]["repository"], "revision": DATASETS[name]["revision"], "license": DATASETS[name]["license"], **info}
    out = {
        "benchmark": "beir-fixed-candidates",
        "split": "holdout" if args.holdout else "dev",
        "per_dataset": PER_SPLIT,
        "candidates": CANDIDATES,
        "sample_method": f"BEIR test queries with a judged relevant document in the BM25 top {CANDIDATES}; {PER_SPLIT} per dataset in deterministic SHA-256 order, positions {'[80,160) holdout' if args.holdout else '[0,80) development'}",
        "limitations": LIMITATIONS,
        "datasets": coverage,
        "queries": rows,
    }
    pathlib.Path(args.output).write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
    print(json.dumps({"queries": len(rows), "datasets": {k: {x: v[x] for x in ("test_queries", "eligible", "selected")} for k, v in coverage.items()}, "sample_sha256": digest(pathlib.Path(args.output))}))


if __name__ == "__main__":
    main()
