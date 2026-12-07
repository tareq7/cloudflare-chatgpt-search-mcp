# Fault-injection and research-orchestration tests

Scope: remediation spec §28 (reliability fault injection) and §29 (research orchestration evaluation).

All tests are offline. They stub `globalThis.fetch` (an unexpected host throws) or inject a fetcher or
executor, use mocked providers and controlled time, and spend zero provider credits.

Files:

- `tests/fault-injection.test.mjs`: the matrix below, module-level §28 cases, the §29 research cases
  (`ResearchSessions` with an injected executor and clock), and a runner for the coordinator scenarios.
- `tests/helpers/fault-injection-scenario.mjs`: §28 cases through the real `SearchCoordinator`
  (admission queues, provider circuits, cache, coalescing, telemetry) on `node:sqlite`, in a child
  process with Workers-only packages stubbed.

Run: `node --test tests/fault-injection.test.mjs`.

## §28 scenario matrix

"New" means the scenario is now exercised by the files above. Existing coverage is listed by file and test name.

| Scenario | Expected | Existing coverage | New |
|---|---|---|---|
| HTTP 429 | Retry policy and Retry-After respected | `helpers/remediation-d12-d20-scenario.mjs` (429 with and without Retry-After, 503); `adaptive-provider.test.mjs` (preserves Retry-After); `remediation-official.test.mjs` (D11 retry); `remediation-specialized.test.mjs` (D08 429); `v114-sec-verify.test.mjs` (429 not retried) | Coordinator circuit cooldown follows Retry-After (120 s); the next call sends no Tavily request and reports the remaining cooldown |
| HTTP 402 | Entitlement/quota classified | `remediation-specialized.test.mjs` (D08 402); `telemetry.test.mjs` (Tavily 432/433) | Tavily 402 and Jina 402 through `web_search`: `auth_or_quota`, no outage circuit |
| HTTP 401/403 | Access failure classified | `remediation-specialized.test.mjs` (D08); `jina.test.mjs` (Reader auth); `pr43-review.test.mjs`, `pr69-reconcile-refusal-challenge.test.mjs` (origin 401/403/451) | Tavily and Jina 401/403 through `web_search`: typed codes, `auth_or_quota` |
| HTTP 404 | Missing record distinct from outage | `provider-accuracy.test.mjs` (Common Crawl CDX 404); `gdelt-ngrams.test.mjs` (404 batches) | No circuit; request telemetry `failed`, not `unavailable`; provider still used next call |
| HTTP 500/503 | Bounded transient handling | `remediation-official.test.mjs` (D11 one bounded retry); `v114-sec-verify.test.mjs`; `http-admission-timeout.test.mjs` (503 with stalled body) | One attempt, circuit opened, `unavailable` telemetry, partial result not cached |
| HTTP 521 | Upstream unavailability handled | `archive-fallbacks.test.mjs`, `runtime/coordinator.test.mjs` (Common Crawl index 521) | 521 from a search provider handled like 5xx |
| Slow provider | Deadline respected | `aggregate-latency-budget.test.mjs`; `helpers/remediation-d12-d20-scenario.mjs` (deadline expiry); `http-boundary.test.mjs`; `v113-search-verify-deadline.test.mjs` | none needed |
| Malformed JSON | Invalid response classified | `v14-providers.test.mjs` (Jina rerank); `provider-accuracy.test.mjs` (GitHub); `v113-verticals-wiki-errors.test.mjs` | Tavily and Jina HTTP 200 with invalid JSON: `*_INVALID_RESPONSE`, no circuit, not cached |
| Malformed XML | Parsing failure classified | `specialized.test.mjs` (GDELT malformed RSS); `v113-final-review.test.mjs` (site discovery); `v113-verticals-orchestration.test.mjs` (XXE) | arXiv entity declaration refused; arXiv non-Atom or truncated feed: open defect FI-03 |
| Empty result | Successful empty response | `helpers/remediation-d12-d20-scenario.mjs` (empty cached with short TTL); `remediation-arxiv.test.mjs`; `v113-verticals-wiki-errors.test.mjs` | none needed |
| Multiple provider failures | Partial results when possible | `v14-providers.test.mjs`; `remediation-d12-d20.test.mjs` | Coordinator path: remaining results returned, partial, each failure named |
| All providers fail | Explicit failure / sources-failed status | `agent-interface.test.mjs` (agent `search` tool: `no_results_reason: 'sources_failed'`) | `web_search`: empty, partial, every provider named with status, not cached; explicit status: open defect FI-01 |
| Circuit open | No unnecessary upstream request | `runtime/coordinator.test.mjs` (GitHub 403 pause); `adaptive-provider.test.mjs` | Coordinator after 429 and 5xx |
| Circuit recovery | Bounded half-open | `adaptive-provider.test.mjs` (one probe); `http-admission-timeout.test.mjs` (reopen) | Coordinator: one probe at a time (`PROVIDER_RECOVERING` for others), success clears, failure reopens |
| Cancelled request | Resources released | `helpers/pr97-review-scenario.mjs`; `helpers/remediation-d12-d20-scenario.mjs`; `pr69-reconcile-cancellation.test.mjs`; `pr97-review.test.mjs` | Cancelling 36 held/queued calls aborts fetches and frees the queue and leases |
| Queue full | Predictable busy response | `network-gate.test.mjs`; `adaptive-provider.test.mjs` | Coordinator rejects the 37th call (4 running + 32 queued) with `BUSY` at once, nothing dispatched |
| Duplicate request | Coalescing where permitted | `helpers/pr97-review-scenario.mjs` (shared work); `helpers/remediation-d12-d20-scenario.mjs` (coalesced waiter) | Two concurrent identical calls: one upstream run, `miss` + `coalesced` |
| Cache hit | No provider call | `runtime/coordinator.test.mjs`; `pr69-reconcile-truncation-cache.test.mjs` | Second identical call: `hit`, zero requests |
| Provider budget exhausted | No unauthorized request | `http-boundary.test.mjs` (parallel budget); `v114-sec-verify.test.mjs` (fan-out); `telemetry.test.mjs` | Sequential `BUDGET_EXHAUSTED` before dispatch; `TAVILY_ENABLED=0` and kill switch send nothing |
| Invalid input | No upstream request | `external-evidence.test.mjs`; `research-passages.test.mjs` (private targets); `v14-providers.test.mjs` | Invalid date range, private or credentialed URL, unknown tool: zero requests |
| Oversized response | Safe bounded parsing and truncation | `http-boundary.test.mjs`; `network-accuracy.test.mjs`; `pr47-review.test.mjs`; `common-crawl.test.mjs` | Tavily oversize via `web_search`: `RESPONSE_TOO_LARGE`, other results kept, no circuit; Jina classification: open defect FI-02 |

## §29 research orchestration matrix

These tests check evidence coverage and retrieval behaviour, never answer quality.

| Item | Existing coverage | New |
|---|---|---|
| Idempotent start | `runtime/research-session.test.mjs`; `research-session-mcp.test.mjs`; `pr29-evidence-review.test.mjs` | Same key returns the same job and runs nothing; changed request under the key is `IDEMPOTENCY_CONFLICT` |
| Resumption after interruption | none | An abandoned lease reports `in_flight` and runs nothing until it expires; then the same planned step runs |
| Request and round limits | `research-session-reconcile.test.mjs` (bounded rounds, `max_steps`) | Run to budget: searches ≤ `max_rounds`, settled sessions run nothing more |
| Source limits | `v113-hardening.test.mjs` (48-source cap); `v114-sec-verify.test.mjs` | Reads ≤ `max_sources` |
| Duplicate work prevention | `research-planner-remaining.test.mjs`; `research-session-reconcile.test.mjs` (stale revision) | URL read once (fragment variants collapse), no repeated query, concurrent advance does not start a second step |
| Evidence pagination | none | `offset`, `limit`, `evidence_next_offset`, non-overlapping pages, limit clamp |
| Objective coverage | `research-session-reconcile.test.mjs`; `research-planner-remaining.test.mjs` | none needed |
| Source diversity | `v113-speed-extraction.test.mjs` (independence unit); `research-session-reconcile.test.mjs` | none needed |
| Counter-evidence handling | `research-session-reconcile.test.mjs`; `research-planner-remaining.test.mjs` | none needed |
| Deadline exhaustion | `v113-search-verify-deadline.test.mjs` | Multi-step advance starts no step with less than the per-step budget left; nested calls get the deadline |
| Cancellation | `research-session-reconcile.test.mjs`; `helpers/pr97-review-scenario.mjs` | Aborted request runs nothing; a cancelled session never advances |
| State consistency | `research-session-reconcile.test.mjs` (rollback) | Admission failure: retryable, lease released, revision unchanged, same step retried |
| Incomplete-result reporting | none | Provider errors and a failed search surface as `partial` with codes; failed search committed once; `budget_exhausted` confidence |

## Open defects

Each is a node:test `todo` that asserts the correct behaviour and currently fails. `src/` was not changed.

| ID | Scenario | Defect | Test |
|---|---|---|---|
| FI-01 | §28 All providers fail (D12) | When every provider fails, `web_search` returns `ok: true` with an ordinary partial result (`results: []`, `partial: true`, per-provider errors). It has no explicit sources-failed status; only the agent `search` tool adds `no_results_reason: 'sources_failed'`. Telemetry records the call as `partial`, not a failure. | `helpers/fault-injection-scenario.mjs` "all providers fail: web_search reports an explicit sources-failed status" |
| FI-02 | §28 Oversized response (D19) | The Jina adapter (`requestFailure` in `src/providers/jina.js`) relabels the local `RESPONSE_TOO_LARGE` refusal as `JINA_UNAVAILABLE`, so an upstream that answered is reported as unavailable. No circuit opens; the code alone is wrong. | `helpers/fault-injection-scenario.mjs` "oversized Jina response keeps the RESPONSE_TOO_LARGE classification" |
| FI-03 | §28 Malformed XML (D04) | `arxivQuery` in `src/providers/verticals.js` extracts `<entry>` blocks with a regex and never checks for an Atom `<feed>` root, so an HTML error page or a truncated feed returns a successful empty result instead of `INVALID_RESPONSE`. | `fault-injection.test.mjs` "malformed XML: a non-Atom body or truncated feed is a parsing failure, not an empty success" |
