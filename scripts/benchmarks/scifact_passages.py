"""Fetch a reproducible SciFact sample for scoring verify_passages offline.

Each row is a (claim, abstract) pair with the sentences the SciFact annotators
marked as rationale (evidence) for the claim. Five other abstracts that BM25
ranks highest for the claim are added as distractors, so a "long page" can be
built where the evidence has to be found among similar text.

Splits: "dev" uses the SciFact validation claims and is the set used to
analyse and improve passage selection. "holdout" uses the SciFact train claims
and is only for confirming a change once; do not tune against it.

Files come from the commit-pinned Hugging Face parquet conversion of
allenai/scifact and are checked by SHA-256; text is written to the output
file only, never committed. Needs pyarrow. SciFact data: CC BY-NC 2.0
(Wadden et al., 2020).
"""
import argparse, collections, hashlib, json, pathlib, sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from bm25 import BM25  # noqa: E402
from pinned_fetch import digest, fetch_pinned  # noqa: E402

REPOSITORY = "allenai/scifact"
REVISION = "62f5afb47a6d7f9b228d51eaeffc1d7ed0a87e65"  # refs/convert/parquet
FILES = {
    "corpus/train/0000.parquet": "5ca6971fc1e4dbc04e2160c1eb0f439d72c7f27a6d40f2c789362459fec6ae47",
    "claims/validation/0000.parquet": "09cf29105a075464ce21f54b9176572c85af504c65daab4bd17e31a816ef4e70",
    "claims/train/0000.parquet": "05da4966b4053e35b2f4919689e07f73d2dcc43335b7186ff5435654e717a6e7",
}
SPLITS = {"dev": "claims/validation/0000.parquet", "holdout": "claims/train/0000.parquet"}
DISTRACTORS = 5
LIMITATIONS = [
    "Rationale sentences are SciFact annotations for one claim; distractor abstracts may also contain relevant text and count as misses.",
    "Pages are built from abstracts (title line, then sentences), not real HTML or PDF extraction.",
    "Lexical passage selection only (semantic_rerank off); passage choice is not claim verification.",
    "English biomedical claims only.",
]


def local(file):
    return "scifact-" + file.replace("/", "-")


def fetch(root):
    for file, sha in FILES.items():
        fetch_pinned(str(root), local(file), f"https://huggingface.co/datasets/{REPOSITORY}/resolve/{REVISION}/{file}", sha, 20_000_000)


def order_key(pair_id):
    return hashlib.sha256(("search-mcp-scifact-passages-v1:" + pair_id).encode()).digest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--split", choices=sorted(SPLITS), default="dev")
    args = ap.parse_args()
    import pyarrow.parquet as pq
    root = pathlib.Path(args.cache)
    root.mkdir(parents=True, exist_ok=True)
    fetch(root)
    corpus = {str(d["doc_id"]): {"title": d["title"].strip(), "sentences": [s.strip() for s in d["abstract"]]} for d in pq.read_table(root / local("corpus/train/0000.parquet")).to_pylist()}
    # One parquet row per (claim, evidence entry); regroup into claims.
    claims = collections.OrderedDict()
    for row in pq.read_table(root / local(SPLITS[args.split])).to_pylist():
        c = claims.setdefault(row["id"], {"id": row["id"], "claim": row["claim"], "cited": {str(x) for x in row["cited_doc_ids"] or []}, "evidence": collections.OrderedDict()})
        if row["evidence_doc_id"]:
            e = c["evidence"].setdefault(row["evidence_doc_id"], {"sentences": set(), "labels": set()})
            e["sentences"].update(row["evidence_sentences"] or [])
            e["labels"].add(row["evidence_label"])
    index = BM25(((doc_id, d["title"] + " " + " ".join(d["sentences"])) for doc_id, d in corpus.items()), [c["claim"] for c in claims.values()])
    pairs = []
    for claim in claims.values():
        exclude = claim["cited"] | set(claim["evidence"])
        distractors = None
        for doc_id, evidence in claim["evidence"].items():
            rationale = sorted(evidence["sentences"])
            if not rationale or doc_id not in corpus:
                continue
            if distractors is None:
                distractors = [d for d, _ in index.top(claim["claim"], DISTRACTORS, exclude=exclude)]
            if len(distractors) != DISTRACTORS:
                continue
            pair_id = f"{claim['id']}:{doc_id}"
            pairs.append({"id": pair_id, "claim_id": str(claim["id"]), "claim": claim["claim"].strip(), "labels": sorted(evidence["labels"]),
                          "gold": {"doc_id": doc_id, **corpus[doc_id], "rationale": rationale},
                          "distractors": [{"doc_id": d, **corpus[d]} for d in distractors],
                          "gold_position": order_key(pair_id)[0] % (DISTRACTORS + 1)})
    pairs.sort(key=lambda p: order_key(p["id"]))
    out = {"benchmark": "scifact-passages", "split": args.split,
           "dataset": f"SciFact ({REPOSITORY}, {'validation' if args.split == 'dev' else 'train'} claims)", "source": f"https://huggingface.co/datasets/{REPOSITORY}/tree/{REVISION}",
           "source_files": FILES, "license": "CC BY-NC 2.0", "distractors": DISTRACTORS,
           "sample_method": "every (claim, abstract) pair with rationale sentences; BM25 top-5 abstracts not cited by the claim as distractors; deterministic SHA-256 order and gold position",
           "limitations": LIMITATIONS, "pairs": pairs}
    output = pathlib.Path(args.output)
    output.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
    print(json.dumps({"split": args.split, "pairs": len(pairs), "claims": len(claims), "sample_sha256": digest(output)}))


if __name__ == "__main__":
    main()
