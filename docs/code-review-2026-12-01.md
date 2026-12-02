# Full repository review — 2026-12-01

Scope: every tracked source file in `src/`, `scripts/`, `.github/workflows/`, `tests/` (quality level),
configuration (`package.json`, `wrangler.jsonc`, `.npmrc`, `.gitignore`) and documentation (`README.md`,
`SECURITY.md`, `docs/`, `skills/`). Commit reviewed: `bdb00d9` (v1.11.1).

## Status update — accuracy and reliability pass

Fixed in the follow-up change (tests in `tests/network-accuracy.test.mjs`, `tests/evidence-accuracy.test.mjs`,
`tests/provider-accuracy.test.mjs`; full suite 420/420, audit clean):

- **Unblocked CI:** H1 (`cross-spawn` override 7.1.2; `@modelcontextprotocol/client` moved to devDependencies).
- **Provider health:** M2 (cooldowns capped at 24 h, including already-persisted rows), M6 (`self_limited`
  outcome for local size/type limits), L-P7 (SearXNG primary cooldown and epoch-ms resets).
- **Fallback cost/coverage:** M7 (GDELT plain-text errors typed, DOC timespan clamped to 90 days, 400/404 no
  longer trigger dataset fallback), M8 (Common Crawl 404 = zero captures), L-P13 (Wayback newest captures and
  truncation flags; GDELT `maxrecords` truncation flag; GDELT `{}` = zero results).
- **Text and dates:** M9 (charset from BOM/header/meta/XML declaration), M10 (CJK bigrams), M11 and L-S6
  (RFC 2822/month-name dates, offset-aware UTC days, +1 day tolerance), L-S7 (deduplicated date status).
- **Passages and research:** L-S1 (quote-anchored window), L-S2 (case/quote/dash-insensitive quotes), L-S3
  (caller angles first), L-S4 (window flags merged; quarantined passages excluded from rerank), L-S8
  (`PROVIDER_RECOVERING`), L-A6 (all text fields scanned).
- **Providers and parsers:** L-P1, L-P2, L-P3, L-P4, L-P5, L-P6 (`TAVILY_ENABLED` now means "enabled unless
  `0`" everywhere), L-P8, L-P9, L-P10, L-P11 (schema default removed), L-S9 (typed GitHub errors), L-S10
  (content type checked before body read).

Fixed in the cleanup change:

- **Legacy stack removed:** M12 and L-D1. The unreachable `search`/`multi_search` code in `src/search.js`
  (~1,400 lines), SearXNG, SerpApi, stable-search, `src/providers/tavily.js`, the RSS and HTML-scraper parsers,
  `src/search/relevance.js`, the Browser Run `render_js` branch, `fast-xml-parser`, and the
  `SERPAPI_ENABLED`, `ALLOW_PAID_WEBSEARCH`, `WEBSEARCH_GATEWAY_ID` and `ENABLE_BING_RSS` vars are gone.
  The coordinator runtime tests (coalescing, memory/durable cache, Retry-After circuit persistence,
  orphan claims, reservations) now run against `jina_search`/`tavily_search`. L-P4 and L-P7 are moot
  (their code was part of the removed stack); I3 is partly resolved.
- **Docs:** M13 (tool counts, benchmark gating, routing and queue descriptions, SECURITY secret list),
  L-C5 (`npm run check` covers every `.js`/`.mjs` file), L-C6 (skill packager fixes), L-C7 (skill versions,
  real setup and parameter references, placeholder paths), and L-H1 for `docs/agensi-listing-dossier.md`
  and `docs/jina-integration.md`. `docs/joeri-brons-response.md` is a historical letter and was left as is.
  New finding: remote OAuth accepts only ChatGPT clients, so other MCP clients can only use local stdio;
  this is now documented.

Not addressed (security or release-pipeline items): H2, H3, M1, M3–M5, remaining L-A*, L-C1–L-C4,
L-C8, L-C9, L-H2, L-S5, L-S11, L-P12 and remaining Info items.

## Tooling results

| Check | Result |
| --- | --- |
| `npm run check` | Pass |
| `npm run schema:check` | Pass (32 tools, catalog/schema/handlers agree) |
| `npm test` (includes `tests/runtime/`) | Pass — 388/388 |
| `npm run benchmark` | Pass |
| `npm run package:skill` | Pass |
| `npm run check:deploy` | Pass (2.6 MiB bundle, 562 KiB gzip) |
| `npm audit --omit=dev --audit-level=low` | **FAIL** — see H1 |

Areas reviewed and found sound: timing-safe credential/readiness-token comparison, HMAC session cookie
(`__Host-`, Secure, HttpOnly, epoch + expiry), single-use consent nonces, consent CSRF (Origin check +
SameSite=Lax), PKCE (library enforces S256 for public clients), IPv4/IPv6/decimal/octal literal SSRF
blocking, redirect re-validation with credential stripping, pinned-origin provider calls (no API key is
ever sent to a redirect target), bounded request/response bodies, XML entity expansion disabled,
Common Crawl byte-range math, cache key coverage and `fresh=true` handling, research-session lease/revision
isolation, and sanitized error output.

Severity: **High** = breaks CI/release or exposes production credentials; **Medium** = real defect with a
plausible trigger; **Low** = edge case or hardening; **Info** = docs/maintainability.
"Plausible" marks findings that depend on upstream behaviour not verifiable offline.

---

## High

### H1. Production dependency audit fails — CI and guarded release are blocked
- `package.json`, `.github/workflows/ci.yml:24`, `.github/workflows/cloud-release.yml:28`
- `npm audit --omit=dev --audit-level=low` now reports **1 critical**: `cross-spawn` 7.0.0–7.0.6
  (GHSA-ghv9-86vm-4v8m), pulled in by `@modelcontextprotocol/client` and `@modelcontextprotocol/sdk`.
  Both workflows gate on this step, so every CI run and every release fails until it is resolved.
- Runtime exposure is negligible (Windows-only, and the Worker never spawns processes), but the gate is
  binding.
- `@modelcontextprotocol/client` is only imported by `scripts/sync-tool-schema.mjs`; it belongs in
  `devDependencies`. `@modelcontextprotocol/sdk` is not imported directly (only transitively via `agents`).
- Fix: `npm audit fix` (or an `overrides` entry for `cross-spawn`), move `@modelcontextprotocol/client`
  to devDependencies, drop the unused direct `@modelcontextprotocol/sdk` dependency. Consider
  `--audit-level=high` for the release job so a newly published low advisory cannot block an urgent fix.

### H2. Failed rollback leaves a bad release live and masks the original error
- `scripts/cloud-release.mjs:46-54`
- In the `catch` path, `active(await deployment())` and the rollback `POST /deployments` run once with no
  retry and no error wrapping. If the rollback POST returns 5xx, the job fails with only
  `Cloudflare POST failed: HTTP 500` — the unhealthy version stays at 100% and the health failure reason is
  lost. If the `GET` inside the catch fails, no rollback is attempted at all.
- Plausible: if the activation POST times out (45 s) but is applied later, the "now active" check sees the
  old version, the script exits without rollback, and the new version activates afterwards.
- Fix: retry GET/POST with backoff; always attempt rollback when activation may have happened; wrap
  errors so the message states which version is live and why. Add tests for rollback failure paths
  (`main()` and the rollback branches currently have no tests).

### H3. Release step exposes the Cloudflare API token to dependency code
- `.github/workflows/cloud-release.yml:27-39`, `scripts/cloud-release.mjs:66`
- `execFileSync(process.execPath,['scripts/build-release.mjs'],{stdio:'inherit'})` inherits the whole
  environment, including `CLOUDFLARE_API_TOKEN` and `MCP_RELEASE_READINESS_TOKEN`, and loads esbuild
  (which spawns a native binary) from `node_modules`. Earlier steps in the same job (`npm test` with
  Miniflare/wrangler) can also rewrite `node_modules`. A compromised dev dependency can exfiltrate an
  account-scoped Workers write token.
- Fix: build/test in a secret-free job and upload `.release/` as an artifact; the deploy job only downloads,
  verifies the hash and calls the API. Minimum: pass `env:{PATH:process.env.PATH}` to the build child.

---

## Medium

### Security / auth

**M1. One-click owner-grant phishing via the 15-minute owner session**
- `src/auth/owner-auth.js:29-39, 80-83, 102-121`
- `isChatGPTClient` accepts any `https://chatgpt.com/oauth/<id>/client.json`, so any ChatGPT account can
  start an authorization flow. While the owner has a live session cookie (15 min after any approval), the
  consent page hides the credential field and the POST skips credential verification (`:110`).
- Scenario: an attacker adds this MCP URL as a connector in their own ChatGPT account and sends the
  generated `/authorize` link to the owner. The page looks identical to a legitimate request; one click
  issues a 30-day refresh grant with owner props to the attacker's ChatGPT account.
- Fix: require the credential on every approval (or drop the session shortcut), pin the allowed
  `client_id`, and show a request-specific identifier plus an explicit "grants full owner access" warning.

**M2. A single `Retry-After` can disable a provider permanently**
- `src/core/retry-after.js:5,8`, `src/coordinator.js:201-202`, `src/core/adaptive-provider.js:33,42-43`
- Cooldowns are clamped only to `8.64e15` (year 275760) and persisted with
  `MAX(blocked_until, excluded.blocked_until)`. The circuit only clears via a half-open probe after
  `blocked_until`, so `Retry-After: 99999999999` (or a far-future HTTP date) from any upstream/CDN yields
  `PROVIDER_COOLDOWN` forever, across DO restarts, with no reset path except manual SQL.
- Fix: clamp persisted cooldowns (e.g. ≤ 24 h) and add an owner-only reset (or clear on deploy).

**M3. Workflow branch guard relies entirely on GitHub environment settings**
- `.github/workflows/cloud-release.yml:16`, `.github/workflows/release-readiness.yml:8`
- `workflow_dispatch` runs the workflow file from the selected branch; anyone with write access can
  dispatch a branch whose workflow/script has the `if: github.ref == 'refs/heads/main'` removed. Only the
  `search-mcp-production` environment's branch policy and required reviewers actually protect secrets.
- Fix: verify the environment is restricted to `main` with required reviewers (not checkable from the repo).

**M4. Local stdio mode allows SSRF through DNS names and arbitrary ports**
- `src/core/http.js:3-12`, `scripts/stdio-server.mjs:20`
- `publicUrl` checks only hostname text. `http://127.0.0.1.nip.io:2375/containers/json`, `localtest.me`
  and `169.254.169.254.nip.io` are accepted; any port is allowed. On Workers,
  `global_fetch_strictly_public` covers this; in Node it does not, and stdio treats every caller as owner.
  Prompt-injected page content can steer `fetch_page`/`batch_read` to local services.
- SECURITY.md mentions the caveat, but `docs/agensi-listing-dossier.md` advertises "strict SSRF defense".
- Fix (stdio): resolve DNS and reject private ranges (undici dispatcher `lookup` hook), restrict to ports
  80/443, re-check on each redirect.

### Release pipeline

**M5. Guarded releases never apply `wrangler.jsonc` changes**
- `scripts/cloud-release.mjs:17, 29`
- Upload copies `compatibility_date`, `compatibility_flags` and `usage_model` from the previous version and
  forces all bindings to `inherit`; the drift check compares before vs. after, which are equal by
  construction. Compat-date/flag changes, new vars/bindings and Durable Object `migrations` are never
  deployed. CI's `wrangler deploy --dry-run` validates a different artifact than the esbuild bundle shipped.
- Fix: fail the release when local compat settings/migrations differ from production, or document the
  separate config-change path.

### Provider health / circuit breaking

**M6. Self-imposed limits are recorded as upstream outages**
- `src/core/http.js:65,72,83`, `src/core/adaptive-provider.js:7,25,40-45`
- `RESPONSE_TOO_LARGE` (and other local aborts) on a 2xx response report `completed:false`, which
  `networkOutcome` maps to `status:undefined`; both `AdaptiveGate` and `ProviderRecovery` count it as a
  failure. One oversized Jina Reader page (>1.5 MB) or Eurostat dataset opens a 30 s–5 min circuit and
  halves concurrency for that provider (for the shared `page` resource: all websites).
- Fix: report a distinct `self_limited` outcome and treat it like `abandon`.

**M7. GDELT DOC failures fan out into large dataset downloads**
- `src/providers/specialized.js:83-91`, `src/providers/archive-fallbacks.js:10`, `src/providers/aggregate.js:109`
- `bulkFallback` fires on `INVALID_RESPONSE`, 400, 403, 404 and 5xx. GDELT returns plain-text errors with
  HTTP 200 (rate-limit notices, timespans beyond ~3 months), which parse as `INVALID_RESPONSE`. Each such
  failure triggers NGrams batches (up to 4 MB compressed / 16 MB decompressed each) plus the GAL feed and
  up to 10 GAL files. `time_range:'year'` maps to `52w` and `gdelt_news` accepts up to `999w`, so this path
  is routine.
- Fix: clamp DOC timespan to its supported window (or skip DOC for longer spans), detect the plain-text
  rate-limit body and cool down instead, and remove 400/404 as fallback triggers.

**M8. (Plausible) Common Crawl "no captures" triggers the expensive direct CDXJ fallback**
- `src/providers/common-crawl.js:88`, `src/providers/archive-fallbacks.js:9`
- `retryableArchive` treats 400/403/404 as retryable. The CC index server answers 404 for exact-URL
  queries with no captures, so every uncaptured URL runs up to 13 × 512 KB range reads plus up to 4 block
  reads of ≤ 4 MB, and the result is reported as `partial` with errors rather than "no captures".
- Fix: treat CDX 404 as zero results/complete and exclude it from fallback triggers.

### Evidence correctness

**M9. Pages are always decoded as UTF-8**
- `src/core/http.js:67` (used by `fetchPage`, `src/search.js:1416`), `src/providers/common-crawl.js:184`
- Content-Type `charset`, `<meta charset>` and BOMs are ignored. GBK/GB2312, windows-1256, Shift_JIS pages
  decode as mojibake, so `verify_passages`/`validate_citation` report quotes as not found.
- Fix: derive the charset from headers, then sniff the first 1 KB for `<meta>`, and pass it to
  `new TextDecoder(label)` with a UTF-8 fallback.

**M10. Passage tokenizer cannot match Chinese/Japanese queries**
- `src/research/passages.js:9, 17`; affects `src/research/session.js:29-35` (`evidenceGaps`)
- `/[\p{L}\p{N}]{2,}/` turns a whole CJK run (an entire sentence) into one token, so query terms never
  match. Verified: query `增值税 税率` against `中国增值税税率为13%…` returns 0 passages, and research
  sessions never mark CJK terms as covered.
- Fix: reuse the Han-bigram tokenization in `src/search/relevance.js:10` or `Intl.Segmenter`.

**M11. (Plausible) Non-ISO provider dates are dropped by date filters**
- `src/providers/aggregate.js:21-27, 73, 84`, `src/core/search-quality.js:26`
- `publishedDay` only accepts a leading `YYYY-MM-DD`. Tavily has historically returned RFC 2822 dates
  (`Tue, 26 Nov 2024 10:00:00 GMT`) for news; those become `publication_status:'unknown'` and are excluded
  whenever `start_date`/`end_date`/`require_published_date` is set. Fixtures only cover ISO.
- Fix: fall back to `Date.parse`, normalize to a UTC day, keep rejecting ambiguous formats.

### Configuration / documentation

**M12. `SERPAPI_ENABLED=1` contradicts the standalone-only policy; large unreachable code path**
- `wrangler.jsonc:19`, `src/search.js:990-993`, `src/providers/stable-search.js:10`, `src/coordinator.js:142, 171, 252`, `README.md:31`
- `searchWeb` returns `searchStable` → SerpApi whenever `PUBLIC_ORIGIN || SERPAPI_ENABLED==="1"`. In
  production it is not reachable today only because `search`/`multi_search` are not in `TOOL_NAMES`.
  Locally (stdio, no `PUBLIC_ORIGIN`) it is live paid traffic. Any future re-exposure of those tools would
  silently dispatch paid SerpApi, violating the README policy. `provider_health` hides SerpApi when
  `PUBLIC_ORIGIN` is set. `ALLOW_PAID_WEBSEARCH` and `WEBSEARCH_GATEWAY_ID` are never read.
- Roughly `src/search.js:35-1381`, `src/search/relevance.js` and `stable-search.js` are unreachable from
  registered tools yet still contain bugs (see L-D1).
- Fix: set `SERPAPI_ENABLED` to `"0"` (or remove), delete the legacy `search`/`multi_search` stack and
  unused vars, and remove them from coordinator timing/cacheable lists.

**M13. Documentation contradicts code**
- `README.md:94` and `docs/release-acceptance.md:3` say 30 tool contracts; there are 32.
- `docs/release-acceptance.md:41` says `--baseline` does not gate deltas; `scripts/relevance-benchmark.mjs:21`
  fails on regression with `--check`.
- README "Provider dispatch prioritizes observed success and latency": `src/core/provider-routing.js:18-19`
  only reorders an output field — all jobs dispatch concurrently and `mergeEvidence` re-sorts
  (`src/providers/aggregate.js:53`).
- README "four active, up to 32 queued": long tools have a separate 32-deep queue (`src/coordinator.js:24`),
  so up to 64 can wait.
- SECURITY.md secret list omits `RELEASE_READINESS_SHA256`, `SERPAPI_API_KEY` and Brave credentials.
- Fix: correct the docs; add a test asserting documented tool counts equal `TOOL_NAMES.length`.

---

## Low

### Auth / coordinator
- **L-A1** `src/auth/owner-auth.js:88-99,107-108`, `src/coordinator.js:59-80` — unauthenticated `/authorize`
  traffic performs RPC + SQL writes on the single owner coordinator DO that serves all tools; per-IP
  limits are evadable via IPv6 rotation, and valid-client GETs call `beginConsent` (KV writes). A flood can
  degrade tool calls. Use a separate DO / Workers Rate Limiting binding with a global cap.
- **L-A2** `src/core/deadline.js:9-10`, `src/coordinator.js:163-164,222-225` — `withDeadline` releases
  admission slots, leases and in-flight claims when the deadline fires, while non-abortable work keeps
  running; the 4-concurrent limit can be exceeded and identical requests can duplicate. Coalesced waiters
  each hold a slot and ignore their own deadline.
- **L-A3** (Plausible) `src/auth/owner-auth.js:19`, `wrangler.jsonc:26` — `AUTH_EPOCH` is a per-version var;
  rolling back after an epoch bump re-enables revoked grants. Store a monotonic minimum epoch in DO storage.
- **L-A4** `src/auth/owner-auth.js:68-79` — consent form read has no timeout (unlike `boundedMcpRequest`).
- **L-A5** `src/auth/owner-auth.js:53,116-121` — grant is completed before the session cookie is built; a
  non-Latin-1 `OWNER_ID` makes `btoa` throw after the grant is stored, showing "Authorization expired".
- **L-A6** `src/core/untrusted-evidence.js:19-22` — injection scan covers `content || snippet`, so a hostile
  `snippet` alongside benign `content` is not flagged. Scan every emitted text field.
- **L-A7** `src/core/http.js` — over-blocks all of `192.0.0.0/16` (only `/24` blocks are reserved).
- **L-A8** `src/index.js:22` — `onError(){}` swallows unexpected OAuth/KV failures; log a sanitized code.

### Search / research
- **L-S1** `src/research/passages.js:17-23` — 900-char windows with 600 step overlap only 300 chars; a quote
  > 300 chars spanning a boundary is found in the text but matches no passage.
- **L-S2** `src/research/passages.js:20,23` vs `src/providers/specialized.js:104` — `verify_passages` quote
  matching is case-sensitive, `validate_citation` is not.
- **L-S3** `src/research/session.js:21-22` — caller `angles` are appended after three fixed angles and then
  truncated to `max_rounds`; with `max_rounds:2` all caller angles are silently dropped.
- **L-S4** `src/research/passages.js:28,75-79` — per-window injection flags are not merged into
  `source_flags`; quarantined passages send `undefined` documents to Jina rerank, which fails and falls back.
- **L-S5** `src/search.js:1385-1440`, `src/providers/aggregate.js:166-170`, `src/providers/jina.js:20-25` —
  `fetch_page`, `batch_read`, `jina_read` return raw content without injection flags or an untrusted marker.
- **L-S6** `src/providers/aggregate.js:23-26,94` — timestamps are truncated without honoring offsets
  (`2026-12-02T01:00+03:00` → Dec 2 → "future"); callers ahead of UTC get `INVALID_DATE_RANGE` for today.
- **L-S7** `src/core/evidence-analysis.js:84-93` — `dedupeContent` merges `publication_dates` but keeps the
  first member's `published_date`/`publication_status`.
- **L-S8** `src/core/adaptive-provider.js:34`, `src/core/search-quality.js:8`, `src/research/session.js:6` —
  `PROVIDER_RECOVERING` is missing from the skip/admission sets; it counts as an error and burns a step.
- **L-S9** `src/search.js:1471-1479` — `githubSearch` throws plain errors without status/Retry-After,
  `JSON.parse` is unguarded, and a second `!res.ok` block is unreachable and references a nonexistent
  `GITHUB_TOKEN`.
- **L-S10** `src/search.js:1416-1419` — content type is checked only after up to 2 MB is read and decoded.
- **L-S11** `fresh=true` results never refresh the cache; a later non-fresh call can return the older entry.

### Providers / parsers
- **L-P1** `src/providers/archive-fallbacks.js:36-42` — SURT `crawlKey` keeps trailing-dot hosts, does not
  normalize URL-parser escapes or strip session IDs, then reports `canonical_key_exhausted:true` on zero matches.
- **L-P2** `src/providers/common-crawl.js:75` — a malformed CDX row throws before `rowOffset++`, so
  `next_cursor` points at the bad row forever.
- **L-P3** `src/providers/common-crawl.js:119` — fatal UTF-8 decode of WARC headers throws a raw TypeError
  (classified retryable) instead of `INVALID_WARC`.
- **L-P4** `src/parsers/rss.js:43` — double-escaped entities are left encoded, `link`/`@_url` not
  entity-decoded, and `slice(0,limit)` runs before filtering (fewer than `limit` results).
- **L-P5** `src/tavily/client.js:470-475` — `validateDateString` accepts `2026-02-31` (rolls over); add a
  round-trip check as `aggregate.publishedDay` does.
- **L-P6** `TAVILY_ENABLED` semantics differ: unset = enabled in `src/tavily/client.js:66` and
  `src/core/provider-routing.js:13`, but requires `'1'` in `src/providers/tavily.js:4` and
  `src/providers/stable-search.js:12`.
- **L-P7** `src/providers/searxng.js:366` — any transient error cools down the owner's primary instance for
  5 min; (Plausible) `:173-177` reads an epoch-ms `x-ratelimit-reset` as seconds → 24 h cooldown.
- **L-P8** `src/providers/aggregate.js:123` — You.com fallback runs queries sequentially (3 RPCs × 12 s
  each); deep_search can exhaust the 55 s deadline.
- **L-P9** `src/providers/archive-fallbacks.js:19-22` — Wayback availability requires an exact path/query
  match and treats non-200 snapshots as errors rather than "no usable capture".
- **L-P10** `src/providers/jina.js:35` — `jinaSearch` returns success with `results:[]` when every item fails.
- **L-P11** (Plausible) `src/tavily/register.js:225` — `tavily_extract` defaults `chunks_per_source:3`
  without a query; Tavily documents it as query-only.
- **L-P12** `src/tavily/register.js:111` — `errorResult` redacts `Bearer`/`tvly-` but not `jina_` keys (no
  current leak; messages are generic).
- **L-P13** `src/providers/specialized.js:65, 83-86` — Wayback CDX `limit:n` returns the *oldest* n captures
  and is reported `complete:true` (only `limit_reached` signals truncation); GDELT DOC `maxrecords:n` has no
  truncation signal at all. Set `complete:false` when the cap is hit; consider `limit=-n` for newest captures.

### Scripts / CI / packaging
- **L-C1** `scripts/check-release-readiness.mjs:5` — production origin is hardcoded (intentional pin, but it
  publishes the production hostname contrary to README:54, makes `CLOUDFLARE_ORIGIN` redundant, and
  breaks on rename). It requires 401 while `cloud-release.mjs:78` accepts 401/403, never compares
  `source_commit` to `GITHUB_SHA`, and the post-deploy probe never checks the readiness token is refused on
  `POST /mcp`.
- **L-C2** `cloud-release.yml:21,24`, `miracl.yml:11,14`, `release-readiness.yml:13,16` — SHA pins lack
  version comments; checkout v4.2.2/setup-node v4.1.0 are old; no Dependabot config for actions or npm.
- **L-C3** `.github/workflows/miracl.yml:18` — `pyarrow` installed without `--require-hashes`; relies on
  runner Python ≥ 3.11 without `setup-python`.
- **L-C4** `.github/workflows/cloud-release.yml:19` — 15-min timeout covers install, tests, build and
  probing; a timeout or cancel after activation leaves the new version live without rollback.
- **L-C5** `package.json` `check` — syntax-checks only 5 files; loop over all `src/**/*.js` and
  `scripts/**/*.mjs`.
- **L-C6** `scripts/package-agensi-skill.mjs` — central-directory offset read with `readUInt16LE` (32-bit
  field, `:205`); tool check uses substring `includes` (`:49`); secret scan covers only SKILL.md
  (`:83-93`); DOS date/time written as 0 (`:133-134`); fix hints reference retired `search(`/`multi_search(`.
- **L-C7** `skills/cloudflare-search-mcp/` — `SKILL.md` says version 1.8.1 (package 1.11.1); both references
  say v1.4.1 and are identical; `search-profiles-reference.md` contains no profiles; example configs
  point to `scripts/stdio-server.mjs`, which the distributed ZIP does not contain.
- **L-C8** `package.json` `deploy` — plain `wrangler deploy` against the placeholder config bypasses the
  guarded "exclusive writer" release; rename to `deploy:unsafe` or remove.
- **L-C9** `package.json` has no `license` field; `LICENSE:3` names no copyright holder; `.npmrc`
  `legacy-peer-deps=true` hides peer conflicts; `.gitignore` does not cover a private
  `wrangler.*.jsonc`, which README:54 tells operators to create.

### Repository hygiene
- **L-H1** `docs/joeri-brons-response.md` is a private email draft naming a third party;
  `docs/agensi-listing-dossier.md` is marketing copy. Both contradict current code ("zero paid APIs",
  `search`/`multi_search` tools, Cloudflare browser rendering, "no env harvesting", "strict SSRF defense").
  `docs/jina-integration.md` is labelled v1.4.1. Remove or archive.
- **L-H2** `assets/` — ~21 MB `demo-video.mp4` plus ~4 MB of PNGs, referenced nowhere; almost the entire
  clone size. Move to release assets / Git LFS.

---

## Info / maintainability
- **I1** PKCE: `src/auth/owner-auth.js` does not check `codeChallengeMethod` itself; `workers-oauth-provider`
  1.2.1 enforces S256 and requires PKCE for public clients. Add an explicit `S256` check and negative tests
  so a library upgrade cannot silently weaken it.
- **I2** `src/tavily/register.js:135` — `useZod = true` makes the fallback schema branch and
  `require("zod")` dead code; `assertOwnerContext` always passes because `server.js:138` builds the context.
  The 9 Tavily tools are listed even with `TAVILY_ENABLED=0` and then always fail.
- **I3** Dead code: `commonCrawlLatest`, `isForbiddenHost`, `tag`, `stripHtml` are unused.
- **I4** `src/core/search-quality.js:6` stores derived metrics from Brave responses; check against the
  "no result retention" statement for Brave.
- **I5** `scripts/sync-tool-schema.mjs` does not require a `SCHEMA_VERSION` bump when the hash changes.
- **I6** `npm test` already includes `tests/runtime/`; CI then re-runs acceptance tests and the benchmark
  separately (duplicate work, not a bug).
- **I7** `src/research/session.js:139` — session count includes expired rows not yet pruned (8 per call).

### L-D1. Bugs inside the unreachable legacy search stack (only relevant if it is kept)
- `src/search.js:1265` — inverted Brave backend check (downgraded where it works, passed where it throws).
- `src/search.js:795` — Bing queries silently rewritten ("no drill" → "clamp", leading "no " stripped).
- `src/search/relevance.js:37` — operator-precedence slip makes underscore terms mandatory in all modes.
- `src/search/relevance.js:46` — missing title becomes the literal string `"undefined"`.
- `src/search/relevance.js:43` — hard-coded 31-day news window.

---

## Suggested priority
1. Unblock CI/release: fix the `cross-spawn` audit failure (H1).
2. Harden the release pipeline: rollback retries (H2), secret isolation (H3), environment protection (M3),
   config-drift handling (M5).
3. Close the one-click consent exposure (M1) and the unbounded cooldown (M2).
4. Fix circuit-breaker misclassification and fallback fan-out (M6–M8).
5. Evidence correctness for non-UTF-8, CJK and non-ISO dates (M9–M11).
6. Remove the dormant SerpApi/legacy stack and correct the docs (M12, M13, L-H1).

## Phase 0 follow-up (branch `phase0/release-rollback-deadline`)
- **H2** addressed in `scripts/cloud-release.mjs`: deployment reads in the failure path never throw before a
  rollback decision. A rollback is posted whenever the candidate is observed live, the state is unreadable, or
  the activation POST outcome was unconfirmed. That last case fences a late-applied activation, then watches
  a 60 s settle window and re-fences (up to 3 attempts with backoff, one `fence_attempt` event each) if the
  candidate appears or the re-fence POST/observation fails. `rolled back to <old>` is only reported when the
  final observation confirmed the old version; an unreadable state or an unfenceable late activation ends in
  `manual intervention required`, live version `unknown` (or the observed one) and the last API error.
  Errors keep the original failure first and `cause` is the original error. Observed third-party activations
  are never overwritten.
  **Fencing is best-effort, not a lock.** Cloudflare has no compare-and-swap. `CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER=1`
  is an operator attestation that no other writer exists; it is not enforced. A rollback POST can itself race
  with an out-of-band writer and overwrite it between our observation and our write, and the settle window cannot
  rule out an activation applied after it ends. Treat any rollback failure as requiring inspection.
- **M5** addressed by failing closed: before upload (and in preflight, same `configDrift`) the committed
  `wrangler.jsonc` is compared with production. Differences abort with no production changes; config changes go
  through a reviewed `wrangler deploy`. Rules:
  - `compatibility_date` omitted locally while production has one is drift; `compatibility_flags` omitted is
    compared as `[]` (wrangler's default); `usage_model` omitted is not compared (deprecated field, no default
    is invented) and is compared only when declared.
  - Only an allowlist of non-binding keys (`name`, `main`, `build`, `minify`, ...) is accepted.
    Any other top-level key (`unsafe`, `assets`, `env`, `wasm_modules`, `limits`, ...) or unknown
    `durable_objects.*`/`queues.*` sub-key is drift `unsupported config section: <key>`. Known binding sections
    (kv, DO, r2, d1, services, queue producers, vars, ai, browser, analytics_engine, vectorize, hyperdrive,
    mtls, dispatch namespaces, send_email, workflows, version_metadata, images, secrets store, pipelines) are
    compared by name and, when production reports it, binding `type`. `route`, `routes`, `observability`,
    `logpush` and `queues.consumers` are rejected (`... (not applied by a code-only release)`): a code-only
    upload never applies them and the version API cannot verify them, so declaring one fails closed.
  - `ENVIRONMENT_MANAGED_BINDINGS` (`OWNER_ID`, `PUBLIC_ORIGIN`, `OAUTH_KV`, `RELEASE_COMMIT`,
    `RELEASE_READINESS_SHA256`) are production-owned: the checked-in placeholders are never compared by value,
    only presence and a compatible type when declared locally. They may be absent locally.
  - `VALUE_VERIFIED_VARS` (`AUTH_EPOCH`, `GLOBAL_KILL_SWITCH`) are compared by value with production
    `plain_text` bindings, because a code-only release cannot change them. An operator who changes one in
    production must update `wrangler.jsonc` first or releases stop.
  - `PRODUCTION_MANAGED_VARS` is a narrow explicit allowlist of plain-text operator settings whose values live
    only in production: `TAVILY_ENABLED` (checked-in placeholder `"0"`; production may be `"0"` or `"1"`) and
    the intentionally retained `ALLOW_PAID_WEBSEARCH`, `BRAVE_FREE_ACCOUNT_CONFIRMED`, `ENABLE_BING_RSS`,
    `JINA_RERANK_MODEL`, `SERPAPI_ENABLED`, `TAVILY_FREE_ACCOUNT_CONFIRMED`, `TAVILY_VERIFIED_ADDON_CREDITS`,
    `WEBSEARCH_GATEWAY_ID` (absent from `wrangler.jsonc`). The release inherits them unchanged
    (`bindings_inherit=strict`, verified by binding parity), never prints their values and never enables or
    disables a provider. Fail-closed intent policy: a local value equal to the placeholder is not an intent; any
    other local value that differs from production, a non-string local value, a production type other than
    `plain_text`, or a `TAVILY_ENABLED` production value outside `{"0","1"}` is drift. Real production
    (`TAVILY_ENABLED="1"` against the repo placeholder `"0"`) therefore releases without drift.
  - Any other production binding missing from `wrangler.jsonc` is reported as `bindings removed locally`
    (unknown unmanaged bindings are prohibited), except the two managed sets and secret types (`secret_text`,
    `secret_key`).
  - `stripJsonc` removes trailing commas in the same string-aware scan (outside strings, across whitespace and
    comments). An unverifiable migration tag is reported (`migration_state_unverified`).
- **Deadline composition** (`src/core/deadline.js`): `onDeadline(cb)` registers composable partial-result
  callbacks. Order is deterministic (legacy `run.onDeadline` first, called with `this === run`, then
  registrations in order, `this === run`); the list is snapshotted, so callbacks registered during the snapshot
  wait for the next expiry and an entry unregistered before its turn is skipped; each runs at most once; failures
  are isolated; the earliest defined value wins. `forceNew` child runs are clamped to, and aborted with, their
  parent without double firing. `remainingMs()` helper added. Provider call sites are unchanged
  (`gdelt-ngrams` save/restore and `aggregate` assignments of `run.onDeadline` remain compatible; moving them to
  `onDeadline()` registration is a possible later change in the provider workstream).
