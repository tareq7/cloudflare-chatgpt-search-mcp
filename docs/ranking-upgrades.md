French ranking now folds Latin accents and ligatures, removes French function words, and recognizes ordinary s-plural variants. Negation and quantities remain query anchors. Arabic normalization and source diversity remain active.

Aggregate results include `source_authority`: a government-domain pattern or a small explicit publisher-domain list can mark an original-publisher candidate. This is a ranking preference for relevant candidates, never a fact-verification verdict. Titles containing “official”, arbitrary documentation paths, and lookalike domain suffixes do not establish authority. Unrecognized publishers remain unverified, not discredited. A maximum 8% preference is applied only at lexical relevance >= 0.45.

Reproduce the independent fixed-candidate benchmark:

```sh
python scripts/benchmarks/miracl.py --cache /tmp/miracl-data --output /tmp/miracl-sample.json
node scripts/benchmarks/jina-miracl-comparison.mjs /tmp/miracl-sample.json /tmp/prepared.json --prepare /tmp/miracl-requests.jsonl --baseline scripts/benchmarks/miracl-baseline.json
```

The pinned sample contains 70 Arabic, 70 English and 70 French queries, each with 16 candidates clipped to 1500 characters. Preparation emits 420 request records, one per query and model. Only each record's `args` object is sent to `jina_rerank`; it contains no grades or judgment IDs.

For production MCP execution, append one JSONL result per request with `query_id`, `model`, `sample_sha256`, `request_sha256`, `results` (complete 16-element array of index/relevance_score), and optional nonnegative `elapsed_ms`. Preserve returned ranking order. Then import:

```sh
node scripts/benchmarks/jina-miracl-comparison.mjs /tmp/miracl-sample.json /tmp/miracl-jina-report.json --import /tmp/miracl-results.jsonl --baseline scripts/benchmarks/miracl-baseline.json
```

Alternatively use `--live /tmp/miracl-checkpoint.jsonl` with an already authorized `JINA_API_KEY` environment variable. Never print or commit the key. Successful operations are checkpointed individually and reused only with matching sample/request hashes and complete rankings. A failed request is recorded as an error and can be retried by resuming the same checkpoint. This does not enable paid billing or copy credentials from production.

The final report includes per-language nDCG@10, MRR@10 and precision@10, paired-query deltas, measured latency, completed operations and missing operations. Incomplete runs exit 2 and are explicitly marked incomplete. Partial model subsets must be assessed using the report's paired metrics, not unmatched per-model means. This benchmark measures reranking of fixed candidates, not live-search recall or factual entailment. Sampling/qrel limitations are retained from the pinned downloader.

No live Jina benchmark is claimed by this code change. Actual production execution and complete result import are release evidence.
