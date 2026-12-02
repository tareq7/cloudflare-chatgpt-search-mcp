# Tareq Search MCP

Owner-authenticated Cloudflare Workers MCP for public web search, evidence extraction, and specialist public data.

## Current tools (v1.13.0)

| Tool | Purpose |
| --- | --- |
| search / fetch | ChatGPT deep-research pair: search returns `{results:[{id,title,url,text}]}` (id = source URL); fetch returns the full text for an id |
| web_search | Concurrently query configured Tavily/Jina indexes plus up to two matching free specialists (GitHub, GDELT, Crossref, Federal Register, OpenAlex, Wikipedia, SEC EDGAR, Hacker News, Stack Exchange, OSV); keyless YOU.COM fallback for queries with no results; merge/deduplicate/rank evidence |
| deep_search | Up to four query angles with the same routing as web_search, optional reranking |
| source_search | One free source directly: openalex, arxiv (via OpenAlex), wikipedia, wikidata, sec_edgar, hackernews, stackexchange, osv |
| batch_read | Extract up to four public pages |
| fetch_page | Direct public HTML/text/JSON/XML extraction, with page-declared publication dates |
| github_search | Public repositories, issues and pull requests (owner-approved exception) |
| jina_read | Public pages/PDFs, authenticated when key configured |
| jina_search | Authenticated web search |
| jina_rerank | Rank supplied text evidence |
| tavily_search / tavily_extract | Provider-specific search and extraction |
| tavily_map / tavily_crawl | Site discovery and extraction |
| tavily_research / tavily_research_status | Start asynchronous research and retrieve status |
| you_free_search | Keyless YOU.COM fallback |
| archive_search / gdelt_news / crossref_verify | Historical captures, multilingual news and scholarly metadata; official fallback coverage is explicit |
| validate_citation | Exact quotation check |
| research_session | Persistent owner-scoped research; advance runs up to three steps per call |
| verify_passages | Original-source passages, quotation presence and structured rows |
| brave_search | Independent index; free-only verified configuration, no result retention |
| world_bank_indicator / un_comtrade_preview / federal_register_search / eurostat_data | Official statistics and regulations |

With `TOOL_PROFILE=full` the server also lists `provider_health`, `evidence_ledger`, `search_quality_report`, `tavily_usage`, `tavily_logs` and `tavily_feedback`. They are hidden by default so the model chooses among fewer, clearer tools. The schema hash, `/health` tool count and release checks describe the default (core) list.

**Standalone-only policy:** Bright Data, Olostep, SerpApi and Groundcheck are used only through their own independent MCPs; this repository contains no integration for them and exposes no duplicate tools. Keyless YOU.COM remains because the standalone balance is zero. Brave is available only with owner-confirmed free-only credits and no paid spend. Brave responses are not cached or retained in the evidence ledger; use for immediate inference only. Do not integrate working standalone MCPs except the explicitly approved public GitHub search. Historical telemetry is preserved, not presented as active providers.

## Architecture and security

Remote requests require owner authentication using OAuth 2.1, PKCE and owner credential verification. All remote tools use the shared Durable Object coordinator, bounded provider HTTP transport and concurrency gates. Provider secrets are supplied server-side; credentials are never accepted as tool arguments or sent to redirects. Local stdio trusts the local process, not remote callers; use a sandbox/isolated network for arbitrary URLs.

The global kill switch disables upstream tool execution. Tavily is enabled whenever TAVILY_API_KEY is configured unless TAVILY_ENABLED is exactly "0". The checked-in Wrangler template sets it to "0"; change it in your private configuration to enable Tavily. No local credit, daily, hourly, monthly or rolling usage cap is imposed on any provider or tool. Credits may be used freely as needed. Actual provider and Cloudflare platform limits still apply; concurrency, bounded requests, authentication and emergency shutdown remain. Cached reads and searches have short TTLs; fresh=true bypasses supported caches. The returned cache status distinguishes reused results from current requests. Research creation and feedback are never automatically replayed or cached. MCP requests are limited to 32 KiB; research attachment data is limited to 20,000 Base64 characters total, and the entire encoded request must fit. Use external public source URLs or shorter excerpts for larger material.

## Development

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm audit --omit=dev
npm run package:skill
npm run check:deploy
```

Local stdio: `npm run start:stdio` from a clone of this repository (the packaged skill ZIP does not contain the server). Configure JINA_API_KEY and TAVILY_API_KEY as protected environment variables, not in tracked files. Direct public page extraction needs neither. The stdio server passes the entire process environment to the server, so launch it with only the variables it needs. Without the Durable Object coordinator, research_session is unavailable and provider_health, evidence_ledger and search_quality_report return empty placeholders.

## Deployment

Use a private production Wrangler configuration with the actual Worker name, OAuth KV namespace ID, Durable Object binding and PUBLIC_ORIGIN. The checked-in Wrangler file contains placeholders. Configure OWNER_ID, AUTH_EPOCH, OWNER_CREDENTIAL_SHA256 and OWNER_SESSION_KEY before connecting; use randomly generated high-entropy 32-byte owner credential and signing key, store the credential securely, and set the credential SHA-256 digest in the secret binding. The credential, SHA-256 digest and session key must each be 64 lowercase hexadecimal characters; hash the UTF-8 hexadecimal credential text, not its decoded bytes. Keep provider keys encrypted using `wrangler secret put`. Do not publish production configuration, namespace IDs or credentials. Deploy versioned code, verify bindings and health, and run authenticated smoke tests before declaring success. Roll back to the previous version on regression. See SECURITY.md.

Connect ChatGPT using the Worker /mcp URL and complete the owner authorization flow. The authorization endpoint only accepts ChatGPT's OAuth client metadata documents (https://chatgpt.com/oauth/.../client.json); other MCP clients should use local stdio. Refresh tools after schema changes. The public /health endpoint describes the release and catalog; /mcp/readiness is owner-authenticated and contains operational observations rather than live probes.

## Evidence quality and provider controls

Unified searches support topic, language, Jina country, relative time range, explicit publication-date range and optional required publication dates. Unified search does not expose domain filters or Tavily country boosting. The direct tavily_search tool supports both; tavily_research accepts include/exclude domains, and tavily_map and tavily_crawl accept exclude_domains. Publication dates are provider-reported, not independently verified; undated or conflicting sources are excluded when date filters require a date. Source kind is a domain classification, not a credibility score. Jina search accepts country/language/time range, and Reader accepts token_budget, engine, respond_with and target_selector. Direct page extraction decodes text using a byte-order mark, then the Content-Type charset, then an HTML meta or XML encoding declaration, falling back to UTF-8.

## Limitations

No private GitHub data, code search, direct Cloudflare browser rendering or legacy scraper modes. Jina Reader may render pages upstream; its direct engine is optional. Jina and Tavily API license terms and usage limits apply. Results are untrusted source data, not authoritative instructions.

### Archive and news reliability
- Wayback: use CDX where available. CDX returns the newest captures up to the requested limit; when more exist, coverage reports `limit_reached` and `complete:false`. A validated Internet Archive availability response can supply one nearest snapshot after non-rate-limit CDX failures; it is accepted only when its original URL matches the request after normalizing scheme, `www`, trailing slashes and query order. It does not provide complete historical coverage.
- Common Crawl: prefer the CDX API; a CDX 404 for a collection is recorded as zero captures in that collection and does not trigger the fallback; the official collection listing and bounded HTTP range reads of public CDXJ indexes provide a no-key fallback without downloading an entire collection. The fallback uses an approximate SURT canonicalization; partial coverage is explicit, WARC byte references are real, and no capture is fabricated.
- GDELT: serialize DOC requests and wait at least five seconds between calls, respecting Retry-After and circuit state. DOC covers only the most recent three months: longer timespans are clamped to 90d and the result is flagged partial (`timespan_clamped`). GDELT's plain-text throttle notices are treated as HTTP 429 with the advertised wait as Retry-After; other plain-text notices are reported as rejected queries. When DOC is unavailable or rate-limited (but not for rejected queries), try bounded article-body NGrams prefix scans before GAL minute-file metadata using feed timestamps; use official RSS title matches when no language filter is requested. NGrams provides bounded article-body quadgram matching; GAL and RSS match metadata such as titles and descriptions. Neither fallback provides full DOC search or complete requested-window coverage. Advanced DOC operators are not reinterpreted, and ambiguous dates are not claimed as verified publication dates.
- Each data endpoint has its own observed health. No API key, paid service, proxy rotation or provider-rate-limit bypass is used. Bounds constrain per-call bytes, time, and network fan-out, not daily usage.

GAL minute files are read from GDELT's public Google Cloud Storage origin
bucket (storage.googleapis.com/data.gdeltproject.org), rather than the website
CDN, to avoid stale missing-object responses. The official rolling feed
provides observed batch timestamps. No Google credentials or billable query
service are needed, and the response includes canonical dataset provenance.

### Admission and result quality
Tool execution uses a bounded FIFO admission queue (four active, up to 32 queued). tavily_map, tavily_crawl and tavily_research first pass a separate one-slot long-tool gate with its own 32-deep queue, so up to 64 calls can wait in total. Queue wait is limited to the lesser of 20 seconds and half the tool deadline. provider_health, evidence_ledger, search_quality_report and research_session itself do not enter the queue; each research advance step queues its underlying search or read call. Provider and global network concurrency bounds remain intact; an overloaded queue or expired wait is explicit, not a daily usage ceiling. Aggregate search removes clear access-denied/security-challenge pages, blends query/title/content lexical evidence with reciprocal rank fusion, and reranks an expanded candidate pool before applying the requested final limit. Lexical relevance is a heuristic, not verified relevance. Wayback uses default CDX fields and validates headers and capture status. GDELT samples older time strata when recent files do not supply enough matches; coverage remains explicitly partial.

## Research and reliability improvements (1.9.0)

The default (core) catalog contains 29 tools; TOOL_PROFILE=full adds 6 admin and account tools (35 in total). Standalone providers remain standalone; no daily usage or credit ceiling is added.

- `gdelt_news(search_in="fast")`: opt-in lightweight mode: one 5-second DOC request (256 KiB cap), then at most one 3-second RSS title sample (256 KiB cap) for simple queries without a source-language constraint. Partial coverage and errors are explicit; no bulk datasets, external processing, or additional dependencies. Existing modes unchanged.
- GDELT results use deterministic title-clause ranking (description overlap as a secondary signal only for GAL metadata), conservative URL/tracking and exact unclipped long-headline deduplication within the same observation day and known language, and bounded early stopping. These are heuristics over sampled candidates, not semantic relevance or verified syndication. Automatic sampling skips exact dataset URLs with confirmed 404s in a five-minute, 256-entry isolate-local cache; explicit batches always retry. Ranking is limited to candidates already sampled; stop fetching batches once enough unique results are available to preserve latency. No extra requests or raised file limits.
- `gdelt_news(search_in="body_ngrams")` searches official article-body quadgram histograms, paired with per-batch TOC metadata. Optional `batches` pins reproducible minute files. Automatic mode tries DOC, bounded NGrams samples, then GAL metadata; all degraded coverage is explicit. It does not return or reconstruct article full text.
- `archive_search` walks up to three Common Crawl collections. `page_size` counts compressed index blocks; `max_pages` bounds work per call. Resume with `coverage.common_crawl.next_cursor`, including row position when a result limit interrupts a page. Direct CDXJ remains an explicitly partial fallback and does not advance the API cursor.
- `archive_search(include_content=true)` extracts one archived HTTP response by default (up to two with `content_limit`) from validated WARC byte ranges. Character/compression bounds, unsupported formats and extraction errors are explicit. The returned page is archived text, not current content.
- Unified search routes broad indexes plus query-specific GitHub, GDELT, Crossref or Federal Register searches. Caller-selected `providers` always wins. Routing is a rule-based heuristic, not a measured guarantee that a provider is strongest. Brave's retention restriction keeps it outside cached aggregation.
- `expansion_languages:["ar","en","fr"]` adds curated term variants without inference. For complete translations, supply `query_translations:[{query,language,original_query}]`. Originals and names are preserved; at most four query variants execute.
- Content deduplication preserves source URLs and providers, compares available text before display clipping, and avoids declaring clipped excerpts mirrors. Similarity is a retrieval heuristic, not proof of common authorship.
- `verify_claims:true` compares attributed quotation/context observations. Optional `claims` entries provide subject, metric, value, unit, time, source_url and quote. Conflicts and corroboration are review candidates; truth and source independence are never asserted from provider agreement.
- Provider concurrency increases after successes and decreases after failures within existing hard ceilings. Expired circuits admit one traffic-driven recovery probe. Retry-After is never shortened; cancelled or undispatched admissions do not create outage circuits. No background polling is added.
- Warm-owner circuit memoization and in-memory network admission remove repeated per-fetch SQL execution leases while retaining durable tool leases, rate-limit state and observations. This removes five SQL statements from a normal first upstream fetch and six on subsequent fetches to that warm resource, compared with 1.8.1. Actual billed resource reductions depend on workload.
- `node --test tests/release-acceptance.test.mjs` checks all 35 tool contracts (full profile), error envelopes, owner dispatch and kill switches with synthetic providers. It never submits live feedback.
- `node scripts/relevance-benchmark.mjs --check` evaluates reproducible Arabic/English/French judged fixtures using nDCG, MRR and precision. These synthetic regression judgments do not establish production relevance gains. See [release acceptance](docs/release-acceptance.md) for live judged dataset comparisons.

Per-call bounds prevent runaway bytes, memory and fan-out; they do not restrict daily usage. Failed or incomplete samples never establish that no matching coverage exists.

Publication-date filters require a full provider-reported date. GDELT observation timestamps are never promoted to publication dates; its undated results are excluded by these filters and default searches try other evidence providers. Four original deep-search angles leave no slots for additional language variants.

### v1.9.2 schema and reranking
- Run `npm run schema:sync` after changing tools. The manifest comes from the SDK's actual MCP `tools/list`, not a separately maintained description. CI rejects drift with `npm run schema:check`. Public `/health` and owner diagnostics publish the revision/hash, and authenticated `/mcp/schema` returns the manifest. A client that caches tool definitions must refresh/reconnect using its supported controls; the stateless server cannot force a host cache refresh.
- `jina_rerank(model=...)` and unified search `rerank_model` accept Jina v3.5 and v2 multilingual. The existing v2 default is retained until comparative live results are available; the server reports the model actually used. Multiple search angles are reranked separately and fused by ranks rather than incomparable raw scores. Provider errors preserve upstream status, retry timing and coverage.
- Long-running Tavily map/crawl/research launches use a one-slot admission gate (with its own 32-deep queue) inside the existing four-tool bound, leaving capacity for interactive searches. This is not a daily/credit cap. Research launches are correctly marked mutating and non-idempotent.
- Once Tavily or Jina has at least ten observations, routing orders the broad indexes by observed success rate and latency in the reported `routing.providers` list. This is reporting order only: all routed providers are dispatched concurrently and merged ranking does not depend on it. A configured provider is never silently dropped, and latency is not equated with relevance. Cache keys include release and configured reranker. `--baseline` with `--check` rejects any metric decrease against a supplied immutable baseline.

### Persistent research and passage evidence (v1.10.0)
- Start `research_session` with a unique stable request_key, query, optional language and translated angles. Use returned job_id and expected_revision with action=advance. A duplicate key returns the same session; stale revisions never repeat a committed step.
- Each advance executes one search or original-source inspection, then checkpoints SQLite state. Status never performs provider work. Cancellation prevents late writes; it does not guarantee immediate upstream abort. Delete explicitly removes the session. Sessions expire seven days after creation, with lazy cleanup. The existing owner authorization and provider/network gates remain in effect.
- Search planning uses localized primary-source and conflicting-evidence angles, then prioritizes distinct source hosts. Host count and matching terms are coverage signals, not verified independence or truth. No LLM-generated conclusions, automatic background work, or extra inference provider.
- `verify_passages` selects overlapping relevant excerpts across the extracted source, with offsets and a text SHA-256. It reports normalized quotation presence (case-insensitive, with curly quotes and dashes folded), extraction truncation, method and suspicious content flags. Unsegmented Chinese, Japanese and Korean text is matched by overlapping character bigrams; other scripts use whole words. Retrieved content is untrusted. Common prompt-injection indicators are quarantined; this is heuristic, not a complete injection defense.
- Direct HTML/text retrieval falls back to Jina Reader for PDFs or insufficient direct text. Table structure and full PDF coverage are not guaranteed. Read `evidence_next_offset` to page through results.
- **PDF safety gate and page mapping (trade-off).** Native physical-page attribution is gated by a conservative, linear, no-decoding safe-subset check (`assertSafePdfSubset`) before PDF.js sees any bytes. It accepts only `%PDF-1.0`–`%PDF-1.7` files of at most 2 MB with a single classic xref table, direct `/Length` streams, no filters, no encryption, no object/xref streams, no embedded fonts or files and no inline images. Nearly all real-world public PDFs use Flate compression and embedded fonts, so **public PDFs are normally Reader-only: `extraction: "jina_reader"`, `source_page_mapping: "unavailable"` and no `page_start`/`page_end`**. Native mapping is retained only for uncompressed, unencrypted, non-embedded-font, classic-xref PDFs; live mapping for real-world PDFs must not be assumed. No isolated execution path is added. Typed `fallback_reason` codes: `PDF_UNSUPPORTED_ENCODING` (filters, encryption, object/xref streams, embedded fonts/files, inline images), `PDF_AMBIGUOUS_STRUCTURE` (anything the gate cannot read unambiguously, including escaped names, bad `/Length`, bad xref/startxref, `/Prev`, excessive nesting or objects), `PDF_TIME_LIMIT` (native extraction over 5 s), `PDF_PAGE_LIMIT`, `PDF_PARSE_FAILED`, `PDF_NO_TEXT_LAYER`, `PDF_BYTE_LIMIT` and `PDF_INVALID`. `PDF_DECODED_LIMIT` is retired: no stream is ever decoded in production.

### Independent relevance benchmark
The optional `Independent multilingual ranking benchmark` workflow uses version-pinned, checksum-verified MTEB MIRACLReranking dev files and the original MIRACL topics/qrels. It samples 70 eligible queries per language (210 total), checks original topic/positive counts, evaluates first-16 fixed candidates with the existing local merge/rank function, and checks per-language nDCG@10, MRR and precision against the committed baseline. Source passages are fetched into temporary storage, not committed. This is not a live search recall or semantic model evaluation; remapped IDs prevent exact source-label reconciliation, and zero labels may include unjudged candidates. See https://huggingface.co/datasets/mteb/MIRACLReranking and https://project-miracl.github.io/ (dataset license CC BY-SA 4.0).

### Cloud release workflow
The manually dispatched `Guarded Cloudflare release` workflow runs only on main, validates tests and schema, builds the exact checked-out commit, strictly inherits all existing bindings except the release commit, verifies binding and runtime parity, activates the candidate, and checks public health, anonymous denial, scoped release readiness and schema. Failed health checks trigger a best-effort rollback to the previous deployment when the candidate is, or may become, active. The API does not provide atomic compare-and-swap, so rollback fencing is not a lock: a rollback can race with an out-of-band writer and overwrite it between observation and write, and a late activation applied after the short settle window cannot be ruled out. The workflow requires CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER=1, an operator attestation (not an enforced lock) that all deployment writers are serialized; do not deploy independently through the dashboard or CLI while it runs. Observed concurrent deployments abort, but out-of-band racing writes cannot be prevented by this API. Provider/API failure or an unreadable deployment state can prevent a confirmed rollback; the release then fails with `manual intervention required` and the live version must be inspected. Configure repository variables CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKER_NAME, CLOUDFLARE_ORIGIN and secrets CLOUDFLARE_API_TOKEN (minimum deployment scope) and MCP_RELEASE_READINESS_TOKEN (dedicated 32-byte random hex token; only its SHA-256 is configured as RELEASE_READINESS_SHA256 on the Worker). Missing credentials fail closed. No production secret is committed and no automatic push-triggered activation is enabled. Client-side ChatGPT catalog refresh still depends on the host's refresh mechanism.

Persistent research records retain the submitted query, planned angles, public citation URLs and selected excerpts for up to seven days of logical availability. At most 128 retained sessions per owner bound storage (not daily searches or provider usage); delete settled sessions to free space. Expired rows are lazily removed on later research calls, or use action=delete to remove a settled session immediately. Retried revisions do not repeat committed steps; interrupted read-only upstream requests may be repeated after lease expiry. Structured table/JSON rows are bounded best-effort extraction, not complete document parsing. Suspicious content detection is heuristic and may have false positives or misses.

### Adaptive research and semantic passage ranking (v1.11.0)
New research sessions interleave source inspection and follow-up searches driven by uncovered query terms, distinct source hosts and caller-supplied language angles. Follow-up query text is derived only from user input and fixed localized templates; source excerpts cannot supply instructions or query syntax. Existing version-1 sessions retain their original planner. Lexical term gaps are advisory (especially across languages), and completion denotes host coverage, not proof of truth. Optional verify_passages semantic_rerank uses the configured Jina reranker over eligible windows, retains exact quotation matches first, and falls back to lexical ranking with a reason if the provider is unavailable. No new inference provider or paid infrastructure.

Release automation uses a dedicated readiness credential restricted to GET /release/readiness. It cannot list or call MCP tools, mint OAuth tokens, or obtain provider metadata. GitHub Actions uses the search-mcp-production environment, restricted to main, and manual dispatch with preflight-only enabled by default. A Cloudflare Workers Scripts Write token is limited to the selected account, not an individual Worker; treat it as sensitive and rotate it. Never store the owner OAuth bearer in GitHub.

### v1.12.0 output contracts

All 32 advertised tools now declare output schemas through the MCP SDK. The generated catalog includes both input and output schemas, and CI verifies coverage and drift. Contracts validate stable response fields while preserving provider-owned extensions and explicitly compacted responses. See [research and output contract acceptance targets](docs/research-output-targets.md).

### v1.13.0: Workers Free plan improvements
The Worker is designed to stay on the Workers Free plan: 10 ms of CPU per request (network waits do not count), 50 outside requests per call with 6 starting at once, and 100,000 requests a day. Changes in this release:

- **ChatGPT deep research:** new `search` and `fetch` tools in the shape deep research and company knowledge require. The id is the source URL, so `fetch` needs no stored state.
- **Server instructions:** clients receive a short guide to which tool fits which task. Admin and account tools are hidden unless `TOOL_PROFILE=full`.
- **Cache:** provider responses are cached per provider and normalized query (5 minutes for broad indexes, 2 minutes for news, 30 minutes for specialist sources), so `web_search`, `deep_search`, `search` and research sessions share upstream results. The result cache key no longer includes the deployed commit, so a redeploy of the same version keeps the cache. Capacity is 1,024 entries / 32 MB.
- **Soft deadline:** once Tavily/Jina have answered, `web_search` stops waiting for slow specialists after 12 seconds and reports them as `PROVIDER_SOFT_TIMEOUT` (the response is marked partial). Research sessions still wait for every provider.
- **Free sources:** `source_search` and automatic routing add OpenAlex, arXiv (through OpenAlex; the arXiv API refuses many cloud IP ranges), Wikipedia (ar/en/fr), Wikidata, SEC EDGAR full-text search, Hacker News, Stack Exchange and OSV. Each call makes one request. Specialists are added only on clear query signals and at most two per query.
- **Dates:** `fetch_page`, `verify_passages` and `fetch` report the dates a page declares (JSON-LD, meta tags, `<time>`, `Last-Modified`) with their basis. These are publisher claims, not verified dates.
- **PDFs:** the in-Worker pdf.js parser and its safe-subset gate are removed (CPU-heavy on the Free plan, and the gate rejected almost every real PDF). With the optional `AI` binding, PDF bytes are downloaded once (2 MB cap) and converted by Workers AI `toMarkdown`; page numbers are not preserved. Without it, PDFs use Jina Reader after an origin status check. The bundle shrinks from about 4.9 MB to 2.6 MB.
- **Translation and ranking:** callers should pass `query_translations`. With the `AI` binding, missing `expansion_languages` translations come from Workers AI `m2m100` (cached), and reranking falls back to multilingual `bge-m3` when no Jina key is configured. Both stay far inside the 10,000 free neurons a day.
- **JavaScript-only pages:** with the optional `BROWSER` binding, `verify_passages` and `fetch` can render a page with Browser Run Quick Actions as a last resort, after direct extraction and Reader. Usage is budgeted to 8 of the 10 free browser minutes a day.
- **Research sessions:** `advance` accepts `max_steps` (1 to 3, default 1). At most one search runs per call, so a call stays well under 50 outside requests.
- **Claim checks:** above, below, nearly, almost, roughly, exceed and their French/Arabic equivalents are bounds, and nothing/none/neither/nor are negation cues.
- **Release script:** an active production kill switch no longer blocks a guarded release (the release inherits it). The `AI` and `BROWSER` bindings are optional, so a release proceeds whether or not production has them. `TOOL_PROFILE` and `CONTACT_EMAIL` are production-managed vars. A preflight now prints config drift instead of only failing.
- **Telemetry:** origin refusals (`SOURCE_ACCESS_RESTRICTED`, `SOURCE_BLOCKED`, `NO_SOURCE_TEXT`) have their own `origin_refused` class. The template placeholder origin is classified as test traffic.
- **Live checks:** `.github/workflows/live-providers.yml` runs one real request per provider (manual or weekly) on GitHub-hosted runners. `npm test` never touches the network.

Optional production configuration (none is required):

| Setting | Kind | Effect |
| --- | --- | --- |
| `AI` | Workers AI binding | PDF conversion, translation and reranking fallbacks |
| `BROWSER` | Browser Run binding | Last-resort rendering of JavaScript-only pages |
| `CONTACT_EMAIL` | plain-text var | Contact in User-Agent strings; required for SEC EDGAR |
| `TOOL_PROFILE` | plain-text var | `full` also lists the admin and account tools |
| `OPENALEX_API_KEY` | secret | Free OpenAlex key with its own daily budget (keyless requests share one per IP) |
| `STACKEXCHANGE_KEY` | secret | Higher Stack Exchange quota (anonymous quota is shared per IP) |

The `AI` and `BROWSER` bindings must exist in production before the features turn on. A guarded release inherits production bindings and never adds them; add them once through a reviewed `wrangler deploy` with your private configuration.

