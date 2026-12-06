# Release acceptance and relevance benchmarks

The release contract suite has one fixture for each tool: the 25 tools listed by default and every tool added by `TOOL_PROFILE=extended` or `full` (44 in total). It validates input schemas, successful MCP envelopes, owner-coordinator dispatch, typed upstream failures, Retry-After propagation, response size bounds and the global kill switch. It compares fixture names with the actual catalog so additions/removals require an explicit fixture change.

The advertised catalog is checked by profile, not by a fixed count. `/release/readiness` reports `tool_profile`, `tool_providers` and `listed_tools`; the guarded release and `scripts/check-release-readiness.mjs` require `listed_tools` to equal the catalog rules for that profile and those providers (`scripts/lib/catalog-check.mjs`), and the public `/health` `tool_profile` to agree. The optional repository variable `EXPECTED_TOOL_PROFILE` pins the production profile, and `REQUIRE_SEC_CONTACT=1` requires `sec_contact_configured`. `tests/runtime/tool-profiles.test.mjs` lists tools through the real Worker runtime for the default profile, `full` with every provider (44), `full` with Jina only, and `extended` with Tavily disabled.

The offline ranking and passage benchmarks download public datasets, so they run in `.github/workflows/benchmarks.yml` rather than in `npm test`. To run them locally (Python 3.11 or later; the passage sampler needs `pyarrow`):

```sh
python3 scripts/benchmarks/beir.py --cache /tmp/beir-data --output /tmp/beir-dev.json
node scripts/benchmarks/beir-ranking.mjs /tmp/beir-dev.json /tmp/beir-dev-report.json --baseline scripts/benchmarks/beir-baseline.json
python3 scripts/benchmarks/scifact_passages.py --cache /tmp/scifact-data --output /tmp/passages.json   # --split holdout for the holdout
node scripts/benchmarks/passages.mjs /tmp/passages.json /tmp/passages-report.json --baseline scripts/benchmarks/passages-baseline.json
```

Add `--holdout` to `beir.py` and use `beir-holdout-baseline.json` (and `passages-holdout-baseline.json` for the passage holdout). Holdouts confirm a finished change once; do not tune against them. See [benchmarks.md](benchmarks.md) for the regression rule. A deliberate ranking, passage or selection change that moves a metric needs a new baseline written with `--write-baseline`, reviewed in the same pull request.

`tavily_feedback` is exercised only against an in-memory coordinator fixture. No provider feedback is submitted. All tests fail if a handler tries to make a real fetch. These checks verify the MCP boundary; they do not claim upstream availability. Existing provider tests and Miniflare coordinator/auth runtime tests remain required.

Run the deterministic acceptance gates:

```sh
node --test tests/release-acceptance.test.mjs tests/relevance-benchmark.test.mjs
node scripts/relevance-benchmark.mjs --check
node scripts/benchmarks/source-choice.mjs --check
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

## Guarded cloud release (`scripts/cloud-release.mjs`)

The guarded release uploads code only: runtime settings and bindings are inherited from the active production version (`bindings_inherit=strict`). Everything below fails closed, before any upload or activation, with the message ending in "No production changes made." Unknown is never treated as a match.

**Declared configuration must match production.** The local `wrangler.jsonc` is compared with the live version's bindings:

- Non-managed `vars`: value and type (`plain_text`, `json` or `secret_text`). Values are never printed, except for `AUTH_EPOCH` and `GLOBAL_KILL_SWITCH`.
- Durable Object bindings: binding name, `class_name`, and `script_name` (a `script_name` equal to the worker's own name is the same-script default).
- Service bindings: binding name, target `service`, `environment` (undeclared means `production`) and `entrypoint`.
- A declared binding with no remote counterpart, a remote binding the config does not declare (secrets excepted), and remote state that is missing, unparseable or lacks the compared field (type, value, `class_name`, `service`, the binding list, runtime settings) all abort the release.
- Exempt by design: the eleven production-managed vars (`ALLOW_PAID_WEBSEARCH`, `BRAVE_FREE_ACCOUNT_CONFIRMED`, `ENABLE_BING_RSS`, `JINA_RERANK_MODEL`, `SEC_CONTACT_EMAIL`, `SERPAPI_ENABLED`, `TAVILY_ENABLED`, `TAVILY_FREE_ACCOUNT_CONFIRMED`, `TAVILY_VERIFIED_ADDON_CREDITS`, `TOOL_PROFILE`, `WEBSEARCH_GATEWAY_ID`), which keep their placeholder/intent policy (`TOOL_PROFILE` must be `core`, `extended` or `full` when set), and the environment-managed bindings (`OWNER_ID`, `PUBLIC_ORIGIN`, `OAUTH_KV`, `RELEASE_COMMIT`, `RELEASE_READINESS_SHA256`), which are checked for type only.
- The local configuration is required; a call without it aborts.

**Kill switch (`GLOBAL_KILL_SWITCH`) readiness.** The Worker disables tools only when the binding is exactly `"1"`; any other value, or no binding, runs the service. The release therefore classifies the production binding before drift or upload and never reads "not 1" as "off":

| Production binding | Classification | Release result |
| --- | --- | --- |
| `plain_text` `"0"` | off: explicitly enabled | proceeds through every other gate |
| `plain_text` `"1"` | deliberate maintenance (explicitly declared) | **not performed, and never a readiness pass**: `MaintenanceModeError`, code `RELEASE_MAINTENANCE_MODE`, process exit status **3**; a preflight prints `{"maintenance":true,"intentional":true,"release_ready":false}` before exiting 3 |
| missing, unreadable, any other string (`"true"`, `""`, `" 1"`), `json` or `secret_text` | readiness defect: malformed or unverifiable | fails closed, exit status 1, "No production changes made." |

A locally declared `GLOBAL_KILL_SWITCH` must also be exactly `"0"` or `"1"`. The classification runs before the drift check, so maintenance is not hidden behind a generic drift message, and drift (including a local `"1"` against a production `"0"`) is still fatal; a code-only release cannot change the value. There is no override flag or environment variable. To release while maintenance is engaged, disengage it first through a reviewed production change.

The Worker side matches: `/release/readiness` returns 200 only for an explicit `"0"` that the Durable Object snapshot confirms. A deliberate `"1"` returns 503 with `{ok:false,status:"maintenance",code:"SERVICE_DISABLED",intentional:true}`; any other or contradictory state returns 503 with `code:"KILL_SWITCH_STATE_UNVERIFIABLE"`. `scripts/check-release-readiness.mjs` reports the maintenance body as intentional with exit status 3 instead of a generic failure. A kill switch that engages after activation is a readiness defect and rolls the release back, as before. Residual risk: the runtime still enables the service for a malformed value, so only the guarded release (and these checks) refuse one; an out-of-band `wrangler deploy` is outside this gate.

The release commit must be a full lowercase 40-character SHA, equal to `GITHUB_SHA` when set, and the uploaded version must carry exactly that commit in `RELEASE_COMMIT`.

**Production migration tag gate.** Before upload the live Durable Object migration tag is read from the Cloudflare API (the account script list) and must exactly equal the last local `migrations[].tag` (currently `owner-security-v1`). A missing local or live tag, an API error or any difference (including case or whitespace) aborts. Previously an unreadable tag was only reported as `migration_state_unverified`; that event no longer exists and a successful check reports `migration_tag_verified`. Preflight-only runs perform the same check.

**Rollback probe failures never bypass fencing.** If `rollbackProbe` throws or rejects after a rollback, its last error is kept, and the final observe and the fence (re-activating the previous version if the candidate went live late) still run. The release then fails with a non-zero exit. A failure of the final observe/fence is combined with the probe error rather than replacing it; both are visible in the printed `Release failed:` line.

## Live release verification

After deployment, verify the exact deployed version, catalog/schema parity, authenticated owner access, provider-specific read-only smoke cases and partial-error behavior. Record pass, fail, unavailable and deliberately skipped side effects separately. Never call a skipped mutation “passed live”. Research launches need saved IDs and reconciliation; feedback should remain fixture-only unless the owner explicitly authorizes actual feedback.

Default --check runs require the pinned SHA-256 of the committed gold fixture and ideal nDCG/MRR thresholds of 1. Changing judgments requires an intentional reviewed pin update. Custom --dataset inputs must provide non-empty explicit thresholds when --check is used. All supplied ranking entries are validated, including entries outside k. The default ranker uses production mergeEvidence limits (three results per domain, 1,000 characters per result).

--baseline alone reports metric deltas without failing. With --check, any decrease in nDCG, MRR, precision or judged coverage against the baseline (beyond floating-point tolerance) fails, and the absolute thresholds from the dataset are also applied. Without --baseline, --check applies only the absolute thresholds.
