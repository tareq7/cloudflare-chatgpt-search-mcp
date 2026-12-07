# Telemetry separation, outcome metrics and benchmark infrastructure (Phase 1)

## Traffic classes

Every coordinator telemetry row carries one traffic class:

| Class | Meaning |
| --- | --- |
| `production` | Ordinary owner traffic on a coordinator with `PUBLIC_ORIGIN` set. |
| `synthetic` | Smoke, acceptance or replay traffic that marks itself synthetic. |
| `test` | Any coordinator without `PUBLIC_ORIGIN` (Miniflare, unit tests, local runs). |
| `legacy_unclassified` | Rows recorded before classes existed. They are copied once, read-only and never relabelled as production. |

A deployment may set `TELEMETRY_TRAFFIC_CLASS` to `synthetic` or `test` (for example on staging). A request can only *downgrade* itself to `synthetic`, using the `x-search-mcp-traffic: synthetic` header on owner-authenticated `/mcp` requests. Any other value is ignored, so no header can add data to production statistics. Nested research-session steps inherit the class of the outer request.

Reports never sum classes together. `search_quality_report` (schema 2) defaults to the deployment's own class plus visibly labelled `legacy_unclassified` rows. A coordinator call with `traffic: 'production'` returns strict production rows only, and `traffic: 'all'` returns every class as separate rows. Routing observations only use the deployment's own class plus legacy rows, never synthetic traffic.

## Latency histogram and outcomes

`tool_latency` stores one row per `(UTC day, traffic, tool, outcome)` with 12 fixed bucket counters. The bucket upper bounds in ms are 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000, 60000 and 120000, plus an overflow bucket. All dimensions come from fixed enumerations and data is kept for 30 days. Quantiles are reported as bucket upper bounds (`p95_le_ms`). They are `null` when they fall in the overflow bucket and are never extrapolated.

The outcome classes are `success`, `partial`, `empty`, `cache_hit`, `skipped`, `invalid_request`, `busy`, `timeout`, `rate_limited`, `auth_or_quota`, `upstream_error` and `unclassified_error`. Classes are derived from typed error codes. Errors without a code are reported as `unclassified_error`, not guessed. Admission/capacity rejections (`BUSY`, `ADMISSION_RETRY`, `ADMISSION_TIMEOUT`, `RESEARCH_BUSY`) are classed `busy`; they are availability signals, are not extraction attempts, and are counted as `skipped` in search quality so they never lower success or extraction rates.

`extraction_outcomes` counts pages that were actually attempted by `fetch_page`, `jina_read`, `batch_read` and `tavily_extract`. Example outcomes are main content, body fallback, plain text, provider text, empty text, no readable text, blocked, unsupported content, HTTP error, timeout, too large and fetch/provider failure. Cache hits, skipped requests and invalid requests are not counted as attempts. A whole-batch failure is not attributed to individual pages.

Reports are available through the coordinator's `telemetryReport()` and a 7-day summary in `provider_health`/`/mcp/readiness` (`telemetry`). No queries, URLs, hosts, titles or content are stored. Brave retention rules are unchanged: only numeric outcomes are recorded.

`tool_metrics` and `search_quality` are frozen, not dropped, so a rollback keeps their data. Rows written by an older release during a rollback window are not re-imported.

## Request telemetry (admission wait vs network time)

`tool_latency` measures wall time including queueing. `provider_health` also carries `request_telemetry`, a passive in-memory view kept since the coordinator instance started (`since`). It is not persisted and costs no storage writes. It has three sections:

- `tools`: per tool, `queue_ms` (wait for a tool slot) and `run_ms` (admitted execution).
- `providers`: per network resource (`tavily`, `jina_search`, `page` and so on), `queue_ms` (provider gate, request spacing and global network gate) and `network_ms` (dispatch until the response is released). A request aborted while waiting only has `queue_ms`.
- `provider_results`: per aggregate provider (`tavily`, `jina`, `you_free` and so on), the result outcome reported by `web_search`, `deep_search` and `search_and_verify`. There is one outcome per provider attempt (provider and query): an attempt's own errors make its result `partial` and are not counted a second time.

Its outcome classes are `ok`, `empty`, `partial`, `cache_hit`, `rate_limited` (HTTP 429), `unavailable` (HTTP 5xx), `timeout` (deadline or latency budget), `cancelled` (the client cancelled), `busy`, `skipped` and `failed`. This vocabulary is separate from the stored `tool_latency` classes, which are unchanged. In stored telemetry a cancelled call (`CANCELLED`) is `skipped`. It is not a tool-health failure or an extraction attempt, and it never lowers a provider's search-quality success rate, which routing uses for its health ordering. Every section holds at most 64 keys. Each key has fixed outcome counters and one fixed 12-bucket histogram per phase, so memory does not grow with traffic or queries. Recording never throws and never changes a result. No queries, URLs, hosts or content are kept.

## Cancellation and deadlines

- The MCP request signal (`ctx.mcpReq.signal`, aborted on `notifications/cancelled` or a closed connection) reaches every tool, Tavily and research included, and through the request's run every provider fetch.
- Every abort reason (an `AbortError`, the SDK's string reason or coded connection error, a `TimeoutError`) is normalized by `src/core/cancellation.js` to `CANCELLED` or, for timeouts, `DEADLINE_EXCEEDED`. A cancellation is never reported as a provider failure or as a deadline.
- Identical cacheable calls share one run, which is not tied to any one caller. A caller that cancels or reaches its deadline while others still wait leaves alone. The last caller to leave aborts the shared run and receives its partial snapshot. A caller that cancels before a cache lookup gets `CANCELLED`, not a cached result.
- A cancelled call that returns a partial snapshot is stored as `skipped`, as a `cancelled` request outcome, and is never cached.
- One `research_session` call (`research_start`, `research_next` and the other research tools) is one request: its nested tool calls share a 60 s deadline and the caller's cancellation. A cancelled step is not committed, and its lease is released so the next advance runs it again.
- When the front Worker reaches the coordinator through Durable Object RPC, it cannot pass an `AbortSignal`: Workers RPC only accepts structured-clonable values, functions, `RpcTarget`s and streams. An RPC call that is running is also not interrupted when its caller stops waiting. The call therefore carries plain data, `request_id` and `timeout_ms` (the tool's request budget), and the coordinator enforces `timeout_ms` with its own `AbortController`. On cancellation the front Worker stops waiting at once and calls `cancelRequest(request_id)` in a second RPC call. That call is best-effort: if the client connection closes first it can be lost, and the remote work then runs until `timeout_ms` or its own tool budget ends it.

## Deterministic replay

```sh
node scripts/benchmarks/telemetry-replay.mjs --check
```

Replay feeds recorded tool events through the same pure functions the coordinator uses, with a frozen clock and recorded `elapsed_ms`. It makes no network calls. Fixtures must declare a license (`CC0-1.0`, `CC-BY-4.0`, `CC-BY-SA-4.0`, `MIT` or `Apache-2.0`) and an origin (`synthetic_fixture`, or `public_licensed` with source and attribution). The committed fixture is hand-authored synthetic data on `example.org` hosts. The output is labelled `traffic: synthetic`, and `--check` compares it against a pinned report SHA-256. Replay output is a software regression check only. It does not measure live providers or relevance.

## Independently judged data interface

```sh
node scripts/benchmarks/judged-pool.mjs --pool pool.json [--rankings rankings.json] [--split fresh] [--require-human]
```

A pool declares its license, `judgment_origin` (`independent_human`, `public_qrels` or `synthetic_fixture`), limitations, assessors, queries with a `split` (`dev`, `holdout` or `fresh`) and per-assessor judgments.

- `independent_human` pools are rejected unless every assessor has `kind: human`, `independent: true` and a non-automated ID.
- Labels are never defaulted. Unjudged documents get zero gain in standard metrics, are dropped in "condensed" metrics, and are counted separately as `unjudged_documents_in_top_k`.
- Queries with no judged relevant document are excluded and listed rather than scored.
- When assessors disagree, the lower median grade is used and the disagreement count is reported.
- Query text shared across splits (after NFKC, case and punctuation normalization) fails evaluation.
- `--require-human` refuses any pool that is not `independent_human`.

The committed `tests/fixtures/judged-pool.synthetic.json` tests the interface only. **No human judgments exist in this repository.**

## Fresh (French) split safeguards

```sh
python scripts/benchmarks/miracl.py --fresh fr --fresh-size N --cache /tmp/miracl-data --output /tmp/fresh-fr.json
node scripts/benchmarks/miracl-ranking.mjs /tmp/fresh-fr.json /tmp/fresh-report.json \
  --reserved /tmp/miracl-sample.json --reserved /tmp/miracl-holdout.json
```

Fresh queries come only from positions at or after 140 in the pinned SHA-256 order. Development uses positions [0,70) and holdout uses [70,140). Rows whose normalized text matches a reserved query are dropped. If too few rows are left, the script fails instead of reusing dev or holdout rows. The ranking script refuses a fresh sample unless both reserved samples are supplied and are disjoint by ID and normalized text. It runs this check before loading the ranker.

The pinned baselines show 172 eligible French queries, so **at most 32 fresh French queries exist** in this dataset version, and fewer if any are dropped for contamination. Reports with fewer than 50 queries per language carry a `low_sample_warning`. Use a fresh split once for a decision, never for tuning. Dev and holdout sampling and their pinned SHA-256 values are unchanged.
