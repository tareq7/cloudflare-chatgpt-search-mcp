# Release acceptance and relevance benchmarks

The release contract suite has one fixture for each of the 32 public tools. It validates input schemas, successful MCP envelopes, owner-coordinator dispatch, typed upstream failures, Retry-After propagation, response size bounds and the global kill switch. It compares fixture names with the actual catalog so additions/removals require an explicit fixture change.

`tavily_feedback` is exercised only against an in-memory coordinator fixture. No provider feedback is submitted. All tests fail if a handler tries to make a real fetch. These checks verify the MCP boundary; they do not claim upstream availability. Existing provider tests and Miniflare coordinator/auth runtime tests remain required.

Run the deterministic acceptance gates:

```sh
node --test tests/release-acceptance.test.mjs tests/relevance-benchmark.test.mjs
node scripts/relevance-benchmark.mjs --check
npm test
npm run test:runtime
npm run check:deploy
```

CI runs the contract suite and benchmark check explicitly as well as the full regression suite. A failed threshold or a missing tool fixture fails CI.

## Relevance evaluation

`tests/fixtures/relevance-judgments.json` contains six hand-authored **synthetic** candidate sets in Arabic, English and French. Grades are 0 (irrelevant), 1 (partially relevant), 2 (relevant), 3 (highly relevant). These are software regression judgments, not independent human annotations of live search results.

The evaluator reports nDCG@k with gain `2^grade - 1`, MRR@k for the first grade above zero, Precision@k, judged coverage, per-query rankings and per-language means. Duplicate URLs retain their rank positions but earn no second gain. Unjudged documents earn zero gain and lower judged coverage. Precision uses k as its denominator even when fewer results return. It does not report corpus recall.

```sh
node scripts/relevance-benchmark.mjs --check --output /tmp/ranking-current.json
node scripts/relevance-benchmark.mjs --dataset /path/to/judged-pool.json --output /tmp/score.json
node scripts/relevance-benchmark.mjs --baseline /tmp/ranking-previous.json --check
```

A dataset follows the committed schema: name, k, explicit limitations, judgment_origin, optional thresholds, and queries with unique id, language, query, URL-to-grade judgments, plus either provider groups (processed by the current mergeEvidence function) or a supplied ranking of URLs. The last option scores separately collected live snapshots without issuing any requests. Baseline comparison requires the same SHA-256 dataset hash, name, k and query IDs; archive the exact immutable dataset alongside both reports.

The six-query fixture cannot establish a production relevance improvement, factual accuracy, translation quality or live retrieval recall. A production comparison needs a larger frozen query set, independently annotated pooled candidate results, consistent source snapshots and filters, and a held-out evaluation set. Review disagreements and unjudged coverage before using metric differences to make routing decisions. Passive search_quality_report telemetry remains distinct from relevance evaluation.

## Live release verification

After deployment, verify the exact deployed version, catalog/schema parity, authenticated owner access, provider-specific read-only smoke cases and partial-error behavior. Record pass, fail, unavailable and deliberately skipped side effects separately. Never call a skipped mutation “passed live”. Research launches need saved IDs and reconciliation; feedback should remain fixture-only unless the owner explicitly authorizes actual feedback.

Default --check runs require the pinned SHA-256 of the committed gold fixture and ideal nDCG/MRR thresholds of 1. Changing judgments requires an intentional reviewed pin update. Custom --dataset inputs must provide non-empty explicit thresholds when --check is used. All supplied ranking entries are validated, including entries outside k. The default ranker uses production mergeEvidence limits (three results per domain, 1,000 characters per result).

--baseline alone reports metric deltas without failing. With --check, any decrease in nDCG, MRR, precision or judged coverage against the baseline (beyond floating-point tolerance) fails, and the absolute thresholds from the dataset are also applied. Without --baseline, --check applies only the absolute thresholds.
