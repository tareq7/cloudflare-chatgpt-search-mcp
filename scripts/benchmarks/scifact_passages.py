"""Fetch a reproducible SciFact sample for scoring verify_passages offline.

Each row is a (claim, abstract) pair from the SciFact development claims with
the sentences the SciFact annotators marked as rationale (evidence) for the
claim. Five other abstracts that BM25 ranks highest for the claim are added as
distractors, so a "long page" can be built where the evidence has to be found
among similar text. The archive is pinned by SHA-256; text is written to the
output file only, never committed. SciFact data: CC BY-NC 2.0 (Wadden et al., 2020).
"""
import argparse, hashlib, json, pathlib, sys, tarfile, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from bm25 import BM25  # noqa: E402

URL = "https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz"
SHA256 = "11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be"
DISTRACTORS = 5
LIMITATIONS = [
    "Rationale sentences are SciFact annotations for one claim; distractor abstracts may also contain relevant text and count as misses.",
    "Pages are built from abstracts (title line, then sentences), not real HTML or PDF extraction.",
    "Lexical passage selection only (semantic_rerank off); passage choice is not claim verification.",
    "English biomedical claims only.",
]


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(root):
    path = root / "scifact-data.tar.gz"
    if not path.exists():
        temp = path.with_suffix(".part")
        with urllib.request.urlopen(URL, timeout=120) as response, temp.open("wb") as out:
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > 20_000_000:
                    raise ValueError("SciFact archive exceeds expected size boundary")
                out.write(chunk)
        if digest(temp) != SHA256:
            raise ValueError("Digest mismatch: SciFact archive")
        temp.replace(path)
    if digest(path) != SHA256:
        raise ValueError("Digest mismatch: SciFact archive")
    with tarfile.open(path, "r:gz") as tar:
        def jsonl(name):
            data = tar.extractfile(name).read().decode("utf-8")
            return [json.loads(line) for line in data.splitlines() if line.strip()]
        return jsonl("data/corpus.jsonl"), jsonl("data/claims_dev.jsonl")


def order_key(pair_id):
    return hashlib.sha256(("search-mcp-scifact-passages-v1:" + pair_id).encode()).digest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    root = pathlib.Path(args.cache)
    root.mkdir(parents=True, exist_ok=True)
    corpus_rows, claims = fetch(root)
    corpus = {str(d["doc_id"]): {"title": d["title"].strip(), "sentences": [s.strip() for s in d["abstract"]]} for d in corpus_rows}
    index = BM25(((doc_id, d["title"] + " " + " ".join(d["sentences"])) for doc_id, d in corpus.items()), [c["claim"] for c in claims])
    pairs = []
    for claim in claims:
        cited = {str(x) for x in claim.get("cited_doc_ids", [])} | set(claim["evidence"])
        for doc_id, entries in claim["evidence"].items():
            rationale = sorted({i for e in entries for i in e["sentences"]})
            labels = sorted({e["label"] for e in entries})
            if not rationale or doc_id not in corpus:
                continue
            pair_id = f"{claim['id']}:{doc_id}"
            distractors = [d for d, _ in index.top(claim["claim"], DISTRACTORS, exclude=cited)]
            if len(distractors) != DISTRACTORS:
                continue
            pairs.append({"id": pair_id, "claim": claim["claim"].strip(), "labels": labels,
                          "gold": {"doc_id": doc_id, **corpus[doc_id], "rationale": rationale},
                          "distractors": [{"doc_id": d, **corpus[d]} for d in distractors],
                          "gold_position": order_key(pair_id)[0] % (DISTRACTORS + 1)})
    pairs.sort(key=lambda p: order_key(p["id"]))
    out = {"benchmark": "scifact-passages", "split": "dev", "dataset": "SciFact (allenai), claims_dev", "source": URL, "source_sha256": SHA256,
           "license": "CC BY-NC 2.0", "distractors": DISTRACTORS,
           "sample_method": "every SciFact development (claim, abstract) pair with rationale sentences; BM25 top-5 non-cited abstracts as distractors; deterministic SHA-256 order and gold position",
           "limitations": LIMITATIONS, "pairs": pairs}
    pathlib.Path(args.output).write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
    print(json.dumps({"pairs": len(pairs), "claims": len(claims), "sample_sha256": digest(pathlib.Path(args.output))}))


if __name__ == "__main__":
    main()
