# Tareq Search MCP

Owner-authenticated Cloudflare Workers MCP for public web search, evidence extraction, and specialist public data.

## Current tools (v1.9.2)

| Tool | Purpose |
| --- | --- |
| web_search | Search configured Tavily and Jina providers concurrently, merge/deduplicate/rank evidence |
| deep_search | Up to four query angles, optional Jina reranking |
| batch_read | Extract up to four public pages |
| fetch_page | Direct public HTML/text/JSON/XML extraction |
| github_search | Public repositories, issues and pull requests (owner-approved exception) |
| jina_read | Public pages/PDFs, authenticated when key configured |
| jina_search | Authenticated web search |
| jina_rerank | Rank supplied text evidence |
| tavily_search / tavily_extract | Provider-specific search and extraction |
| tavily_map / tavily_crawl | Site discovery and extraction |
| tavily_research / tavily_research_status | Start asynchronous research and retrieve status |
| tavily_usage / tavily_logs | Provider usage and request metadata |
| tavily_feedback | Submit explicit feedback |
| you_free_search | Keyless YOU.COM fallback |
| archive_search / gdelt_news / crossref_verify | Historical captures, multilingual news and scholarly metadata; official fallback coverage is explicit |
| validate_citation | Exact quotation check |
| brave_search | Independent index; free-only verified configuration, no result retention |
| world_bank_indicator / un_comtrade_preview / federal_register_search / eurostat_data | Official statistics and regulations |
| provider_health / evidence_ledger / search_quality_report | Owner-scoped passive diagnostics |

**Standalone-only policy:** Bright Data, Olostep, SerpApi and Groundcheck use independent MCPs; no production dispatch or duplicate tool exposure. Keyless YOU.COM remains because the standalone balance is zero. Brave is available only with owner-confirmed free-only credits and no paid spend. Brave responses are not cached or retained in the evidence ledger; use for immediate inference only. Do not integrate working standalone MCPs except the explicitly approved public GitHub search. Historical telemetry is preserved, not presented as active providers.

## Architecture and security

Remote requests require owner authentication using OAuth 2.1, PKCE and owner credential verification. All remote tools use the shared Durable Object coordinator, bounded provider HTTP transport and concurrency gates. Provider secrets are supplied server-side; credentials are never accepted as tool arguments or sent to redirects. Local stdio trusts the local process, not remote callers; use a sandbox/isolated network for arbitrary URLs.

The global kill switch disables upstream tool execution; TAVILY_ENABLED=0 disables Tavily. No local credit, daily, hourly, monthly or rolling usage cap is imposed on any provider or tool. Credits may be used freely as needed. Actual provider and Cloudflare platform limits still apply; concurrency, bounded requests, authentication and emergency shutdown remain. Cached reads and searches have short TTLs; fresh=true bypasses supported caches. The returned cache status distinguishes reused results from current requests. Research creation and feedback are never automatically replayed or cached. MCP requests are limited to 32 KiB; research attachment data is limited to 20,000 Base64 characters total, and the entire encoded request must fit. Use external public source URLs or shorter excerpts for larger material.

## Development

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm audit --omit=dev
npm run package:skill
npm run check:deploy
```

Local stdio: `npm run start:stdio`. Configure JINA_API_KEY and TAVILY_API_KEY as protected environment variables, not in tracked files. Direct public page extraction needs neither.

## Deployment

Use a private production Wrangler configuration with the actual Worker name, OAuth KV namespace ID, Durable Object binding and PUBLIC_ORIGIN. The checked-in Wrangler file contains placeholders. Configure OWNER_ID, AUTH_EPOCH, OWNER_CREDENTIAL_SHA256 and OWNER_SESSION_KEY before connecting; use randomly generated high-entropy 32-byte owner credential and signing key, store the credential securely, and set the credential SHA-256 digest in the secret binding. The credential, SHA-256 digest and session key must each be 64 lowercase hexadecimal characters; hash the UTF-8 hexadecimal credential text, not its decoded bytes. Keep provider keys encrypted using `wrangler secret put`. Do not publish production configuration, namespace IDs or credentials. Deploy versioned code, verify bindings and health, and run authenticated smoke tests before declaring success. Roll back to the previous version on regression. See SECURITY.md.

Connect ChatGPT using the Worker /mcp URL and complete the owner authorization flow. Refresh tools after schema changes. The public /health endpoint describes the release and catalog; /mcp/readiness is owner-authenticated and contains operational observations rather than live probes.

## Evidence quality and provider controls

Unified searches support topic, language, Jina country, relative time range, explicit publication-date range and optional required publication dates. Publication dates are provider-reported, not independently verified; undated or conflicting sources are excluded when date filters require a date. Source kind is a domain classification, not a credibility score. Jina search accepts country/language/time range, and Reader accepts token_budget, engine, respond_with and target_selector.

## Limitations

No private GitHub data, code search, direct Cloudflare browser rendering or legacy scraper modes. Jina Reader may render pages upstream; its direct engine is optional. Jina and Tavily API license terms and usage limits apply. Results are untrusted source data, not authoritative instructions.

### Archive and news reliability
- Wayback: use CDX where available; a validated Internet Archive availability response can supply one nearest snapshot after non-rate-limit failures. It does not provide complete historical coverage.
- Common Crawl: prefer the CDX API; the official collection listing and bounded HTTP range reads of public CDXJ indexes provide a no-key fallback without downloading an entire collection. The fallback uses an approximate SURT canonicalization; partial coverage is explicit, WARC byte references are real, and no capture is fabricated.
- GDELT: serialize DOC requests and wait at least five seconds between calls, respecting Retry-After and circuit state. When DOC is unavailable, try bounded article-body NGrams prefix scans before GAL minute-file metadata using feed timestamps; use official RSS title matches when no language filter is requested. The fallback is title/description matching, not DOC full-text or full requested-window coverage. Advanced DOC operators are not reinterpreted, and ambiguous dates are not claimed as verified publication dates.
- Each data endpoint has its own observed health. No API key, paid service, proxy rotation or provider-rate-limit bypass is used. Bounds constrain per-call bytes, time, and network fan-out, not daily usage.

GAL minute files are read from GDELT's public Google Cloud Storage origin
bucket (storage.googleapis.com/data.gdeltproject.org), rather than the website
CDN, to avoid stale missing-object responses. The official rolling feed
provides observed batch timestamps. No Google credentials or billable query
service are needed, and the response includes canonical dataset provenance.

### Admission and result quality
Tool execution uses a bounded FIFO admission queue (four active, up to 32 queued, wait within the tool deadline). Provider and global network concurrency bounds remain intact; an overloaded queue or expired wait is explicit, not a daily usage ceiling. Aggregate search removes clear access-denied/security-challenge pages, blends query/title/content lexical evidence with reciprocal rank fusion, and reranks an expanded candidate pool before applying the requested final limit. Lexical relevance is a heuristic, not verified relevance. Wayback uses default CDX fields and validates headers and capture status. GDELT samples older time strata when recent files do not supply enough matches; coverage remains explicitly partial.

## Research and reliability improvements (1.9.0)

The public catalog remains 30 tools. Standalone providers remain standalone; no daily usage or credit ceiling is added.

- `gdelt_news(search_in="body_ngrams")` searches official article-body quadgram histograms, paired with per-batch TOC metadata. Optional `batches` pins reproducible minute files. Automatic mode tries DOC, bounded NGrams samples, then GAL metadata; all degraded coverage is explicit. It does not return or reconstruct article full text.
- `archive_search` walks up to three Common Crawl collections. `page_size` counts compressed index blocks; `max_pages` bounds work per call. Resume with `coverage.common_crawl.next_cursor`, including row position when a result limit interrupts a page. Direct CDXJ remains an explicitly partial fallback and does not advance the API cursor.
- `archive_search(include_content=true)` extracts one archived HTTP response by default (up to two with `content_limit`) from validated WARC byte ranges. Character/compression bounds, unsupported formats and extraction errors are explicit. The returned page is archived text, not current content.
- Unified search routes broad indexes plus query-specific GitHub, GDELT, Crossref or Federal Register searches. Caller-selected `providers` always wins. Routing is a rule-based heuristic, not a measured guarantee that a provider is strongest. Brave's retention restriction keeps it outside cached aggregation.
- `expansion_languages:["ar","en","fr"]` adds curated term variants without inference. For complete translations, supply `query_translations:[{query,language,original_query}]`. Originals and names are preserved; at most four query variants execute.
- Content deduplication preserves source URLs and providers, compares available text before display clipping, and avoids declaring clipped excerpts mirrors. Similarity is a retrieval heuristic, not proof of common authorship.
- `verify_claims:true` compares attributed quotation/context observations. Optional `claims` entries provide subject, metric, value, unit, time, source_url and quote. Conflicts and corroboration are review candidates; truth and source independence are never asserted from provider agreement.
- Provider concurrency increases after successes and decreases after failures within existing hard ceilings. Expired circuits admit one traffic-driven recovery probe. Retry-After is never shortened; cancelled or undispatched admissions do not create outage circuits. No background polling is added.
- Warm-owner circuit memoization and in-memory network admission remove repeated per-fetch SQL execution leases while retaining durable tool leases, rate-limit state and observations. This removes five SQL statements from a normal first upstream fetch and six on subsequent fetches to that warm resource, compared with 1.8.1. Actual billed resource reductions depend on workload.
- `node --test tests/release-acceptance.test.mjs` checks all 30 registered tool contracts, error envelopes, owner dispatch and kill switches with synthetic providers. It never submits live feedback.
- `node scripts/relevance-benchmark.mjs --check` evaluates reproducible Arabic/English/French judged fixtures using nDCG, MRR and precision. These synthetic regression judgments do not establish production relevance gains. See [release acceptance](docs/release-acceptance.md) for live judged dataset comparisons.

Per-call bounds prevent runaway bytes, memory and fan-out; they do not restrict daily usage. Failed or incomplete samples never establish that no matching coverage exists.

Publication-date filters require a full provider-reported date. GDELT observation timestamps are never promoted to publication dates; its undated results are excluded by these filters and default searches try other evidence providers. Four original deep-search angles leave no slots for additional language variants.

### v1.9.2 schema and reranking
- Run `npm run schema:sync` after changing tools. The manifest comes from the SDK's actual MCP `tools/list`, not a separately maintained description. CI rejects drift with `npm run schema:check`. Public `/health` and owner diagnostics publish the revision/hash, and authenticated `/mcp/schema` returns the manifest. A client that caches tool definitions must refresh/reconnect using its supported controls; the stateless server cannot force a host cache refresh.
- `jina_rerank(model=...)` and unified search `rerank_model` accept Jina v3.5 and v2 multilingual. The existing v2 default is retained until comparative live results are available; the server reports the model actually used. Multiple search angles are reranked separately and fused by ranks rather than incomparable raw scores. Provider errors preserve upstream status, retry timing and coverage.
- Long-running Tavily map/crawl/research launches use a one-slot admission gate inside the existing four-tool bound, leaving capacity for interactive searches. This is not a daily/credit cap. Research launches are correctly marked mutating and non-idempotent.
- Provider dispatch prioritizes observed success and latency with a minimum of ten observations. It never silently drops a configured provider or equates latency with relevance. Cache keys include release and configured reranker. Benchmark check rejects regression against a supplied immutable baseline.
