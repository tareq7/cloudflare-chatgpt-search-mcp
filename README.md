# Tareq Search MCP

Owner-authenticated Cloudflare Workers MCP for public web search, evidence extraction, and specialist public data.

## Current tools (v1.14.0 — 25 tools)

These are listed by default. Connected clients also receive short server instructions that say which tool fits which task.

| Tool | Purpose |
| --- | --- |
| search / fetch | The simple pair ChatGPT deep research uses: `search` returns up to 10 `{id, title, url, text}` results; `fetch` reads one by id (the URL) and returns `{id, title, text, url, metadata}`. `fetch` reads HTML, PDFs and JavaScript-heavy pages (falls back to the Jina reader) |
| web_search | Default search. Queries the configured Tavily/Jina indexes plus a matching GitHub, GDELT, Crossref or Federal Register specialist, with keyless YOU.COM fallback; supports `time_range`, `start_date`/`end_date`, `include_domains`, `exclude_domains`, `filetype`, `language`, `query_translations`, `verify_claims` and `latency_budget_ms` |
| deep_search | Up to four query angles with the same routing and filters as `web_search`, optional Jina reranking |
| search_and_verify | Site-diverse search, then `verify_passages` on the top 1–3 distinct sites, in one call |
| verify_passages | Original-source passages, quotation presence (give `query`, `quote` or both) and structured rows |
| fetch_page | Fast direct HTML/text/JSON/XML extraction with JSON-LD/meta/canonical/DOI metadata |
| batch_read | Read 2–4 public pages (`provider: "direct" \| "jina" \| "auto"`) |
| research_start / research_next / research_status / research_stop | Persistent owner-scoped research: start a job, follow `next_call` until the status is `complete` or `exhausted`, read it, or cancel it (`delete: true` also removes it) |
| scholarly_search / crossref_verify | Papers from OpenAlex, arXiv and Europe PMC (`start_year`/`end_year`); DOI metadata and retraction notices |
| wiki_lookup | Multilingual Wikipedia summaries, cross-language links and Wikidata ids |
| sec_edgar_search | US SEC EDGAR full-text filings and GLEIF LEI entity lookup |
| tech_registry_search | OSV.dev vulnerabilities, npm, PyPI and IETF RFC metadata |
| github_search | Public repositories, issues and pull requests (owner-approved exception) |
| gdelt_news | Worldwide multilingual news (`time_range` day/week/month/year, or `timespan`) |
| archive_search | Wayback Machine and Common Crawl captures, optionally with archived text |
| discover_site | A site's pages from `robots.txt`, sitemaps and RSS/Atom feeds |
| world_bank_indicator / eurostat_data / un_comtrade_preview / federal_register_search | Official statistics and US federal regulations |

### More tools: `TOOL_PROFILE`

Set the `TOOL_PROFILE` var to list more tools. A provider tool is listed only when its provider is configured (Tavily: `TAVILY_API_KEY` and `TAVILY_ENABLED` not "0"; `jina_search`/`jina_rerank`: `JINA_API_KEY`; Brave: the free-account confirmation and key). Calling a tool that exists but is not listed returns `UNKNOWN_TOOL` with the listed tool to use instead.

| Profile | Adds |
| --- | --- |
| `core` (default) | Nothing: the 25 listed above |
| `extended` | Provider-specific tools: jina_read, jina_search, jina_rerank, tavily_search, tavily_extract, tavily_map, tavily_crawl, tavily_research, tavily_research_status, brave_search, you_free_search, and the legacy research_session and validate_citation (replaced by the research_* tools and verify_passages) |
| `full` | Also owner diagnostics and provider accounts: provider_health, evidence_ledger, search_quality_report, tavily_usage, tavily_logs, tavily_feedback |

With every provider configured, `full` lists 44. The schema hash, `/health` and `/mcp/schema` describe the default list.

### How the tools help agents avoid mistakes

- **Unknown argument names are rejected, never ignored.** The error lists each problem field, `did_you_mean` suggestions, `accepted_arguments` and, when the fix is mechanical, a `suggested_call` that can be sent back as is.
- **Harmless mistakes are fixed and reported** in `input_warnings`: common synonyms and camelCase names (`max_results` → `limit`, `q` → `query`, `url` → `id` for fetch), numbers given as text, out-of-range numbers (capped), dates such as `2025/1/2` or `2025`, `past_week` style time ranges, language names (`Arabic` → `ar`), `yes`/`no`, enum case, a missing `https://`, and a single value where a list is expected.
- **Rules that span arguments are checked before any work**: `crossref_verify` needs `doi` or `query`; `search_and_verify` needs `query` or `queries` (both are merged); `verify_passages` needs `query` or `quote`; `archive_search` takes `collection` or `collections`, not both.
- **Every error** has `code`, `retryable`, a one-sentence `hint` and, where possible, a `suggested_call` (for example a smaller search after a timeout).
- **`next_call`** in search and research results names the next tool and arguments to call. `research_start` needs no `request_key` (the same arguments return the same job) and `research_next` needs no `expected_revision` (the server reads the current one).
- **`detail: "brief"`** (the default for `web_search`, `deep_search` and `search_and_verify`) returns url, title, excerpt, date and source kind per result, plus safety flags. `detail: "full"` adds ranking, provider, routing and mirror metadata. Caching is shared between the two.
- Every argument has a description, every input schema is strict (`additionalProperties: false`), and read-only tools are marked `idempotentHint: true`. Rejected calls are counted in owner telemetry as `invalid_request`.

**Standalone-only policy:** Bright Data, Olostep, SerpApi and Groundcheck are used only through their own independent MCPs; this repository contains no integration for them and exposes no duplicate tools. Keyless YOU.COM remains because the standalone balance is zero. Brave is available only with owner-confirmed free-only credits and no paid spend. Brave responses are not cached or retained in the evidence ledger; use for immediate inference only. Do not integrate working standalone MCPs except the explicitly approved public GitHub search. Historical telemetry is preserved, not presented as active providers.

## Architecture and security

Remote requests require owner authentication using OAuth 2.1, PKCE and owner credential verification. All remote tools use the shared Durable Object coordinator, bounded provider HTTP transport and concurrency gates. Provider secrets are supplied server-side; credentials are never accepted as tool arguments or sent to redirects. Local stdio trusts the local process, not remote callers; use a sandbox/isolated network for arbitrary URLs.

The global kill switch (`GLOBAL_KILL_SWITCH`, exactly "1" to disable or "0" to enable) disables upstream tool execution. A guarded release treats an explicit "1" as deliberate maintenance (not performed, exit status 3, never a readiness pass) and fails closed on a missing or malformed value; see docs/release-acceptance.md. Tavily is enabled whenever TAVILY_API_KEY is configured unless TAVILY_ENABLED is exactly "0". The checked-in Wrangler template sets it to "0"; change it in your private configuration to enable Tavily. No local credit, daily, hourly, monthly or rolling usage cap is imposed on any provider or tool. Credits may be used freely as needed. Actual provider and Cloudflare platform limits still apply; concurrency, bounded requests, authentication and emergency shutdown remain. Cached reads and searches have short TTLs; fresh=true bypasses supported caches. The returned cache status distinguishes reused results from current requests. Research creation and feedback are never automatically replayed or cached. MCP requests are limited to 32 KiB; research attachment data is limited to 20,000 Base64 characters total, and the entire encoded request must fit. Use external public source URLs or shorter excerpts for larger material.

## Development

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm audit --omit=dev
npm run package:skill
npm run check:deploy
```

Local stdio: `npm run start:stdio` from a clone of this repository (the packaged skill ZIP does not contain the server). Configure JINA_API_KEY and TAVILY_API_KEY as protected environment variables, not in tracked files. Direct public page extraction needs neither. The stdio server passes the entire process environment to the server, so launch it with only the variables it needs. Without the Durable Object coordinator, the research tools (research_start and the others) are unavailable and provider_health, evidence_ledger and search_quality_report return empty placeholders.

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

The default catalog contains 25 tools (see `TOOL_PROFILE` above). Standalone providers remain standalone; no daily usage or credit ceiling is added.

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
- `node --test tests/release-acceptance.test.mjs` checks every tool contract (25 listed by default, 44 with `TOOL_PROFILE=full`), error envelopes, owner dispatch and kill switches with synthetic providers. It never submits live feedback. `tests/agent-interface.test.mjs` runs a corpus of common agent argument mistakes through a real MCP client.
- `node scripts/relevance-benchmark.mjs --check` evaluates reproducible Arabic/English/French judged fixtures using nDCG, MRR and precision. These synthetic regression judgments do not establish production relevance gains. See [release acceptance](docs/release-acceptance.md) for live judged dataset comparisons.

Per-call bounds prevent runaway bytes, memory and fan-out; they do not restrict daily usage. Failed or incomplete samples never establish that no matching coverage exists.

Publication-date filters require a full provider-reported date. GDELT observation timestamps are never promoted to publication dates; its undated results are excluded by these filters and default searches try other evidence providers. Four original deep-search angles leave no slots for additional language variants.

### v1.9.2 schema and reranking
- Run `npm run schema:sync` after changing tools. The manifest comes from the SDK's actual MCP `tools/list`, not a separately maintained description. CI rejects drift with `npm run schema:check`. Public `/health` and owner diagnostics publish the revision/hash, and authenticated `/mcp/schema` returns the manifest. A client that caches tool definitions must refresh/reconnect using its supported controls; the stateless server cannot force a host cache refresh.
- `jina_rerank(model=...)` and unified search `rerank_model` accept Jina v3.5 and v2 multilingual. The existing v2 default is retained until comparative live results are available; the server reports the model actually used. Multiple search angles are reranked separately and fused by ranks rather than incomparable raw scores. Provider errors preserve upstream status, retry timing and coverage.
- Long-running Tavily map/crawl/research launches use a one-slot admission gate (with its own 32-deep queue) inside the existing four-tool bound, leaving capacity for interactive searches. This is not a daily/credit cap. Research launches are correctly marked mutating and non-idempotent.
- Once Tavily or Jina has at least ten observations, routing orders the broad indexes by observed success rate and latency in the reported `routing.providers` list. This is reporting order only: all routed providers are dispatched concurrently and merged ranking does not depend on it. A configured provider is never silently dropped, and latency is not equated with relevance. Cache keys include release and configured reranker. `--baseline` with `--check` rejects any metric decrease against a supplied immutable baseline.

### Persistent research and passage evidence (v1.10.0)
- Start research with `research_start` (query, optional language and translated angles; `request_key` is optional and derived from the arguments when omitted), then call `research_next` with the returned job_id, following `next_call`. A duplicate key returns the same session; stale revisions never repeat a committed step. The single `research_session` tool (actions start, advance, status, cancel, delete) remains with `TOOL_PROFILE=extended`.
- Each advance executes one search or original-source inspection, then checkpoints SQLite state. Status never performs provider work. Cancellation prevents late writes; it does not guarantee immediate upstream abort. Delete explicitly removes the session. Sessions expire seven days after creation, with lazy cleanup. The existing owner authorization and provider/network gates remain in effect.
- Search planning uses localized primary-source and conflicting-evidence angles, then prioritizes distinct source hosts. Host count and matching terms are coverage signals, not verified independence or truth. No LLM-generated conclusions, automatic background work, or extra inference provider.
- `verify_passages` selects overlapping relevant excerpts across the extracted source, with offsets and a text SHA-256. It reports normalized quotation presence (case-insensitive, with curly quotes and dashes folded), extraction truncation, method and suspicious content flags. Unsegmented Chinese, Japanese and Korean text is matched by overlapping character bigrams; other scripts use whole words. Retrieved content is untrusted. Common prompt-injection indicators are quarantined; this is heuristic, not a complete injection defense.
- Direct HTML/text retrieval falls back to Jina Reader for PDFs or insufficient direct text. Table structure and full PDF coverage are not guaranteed. Read `evidence_next_offset` to page through results.
- **PDF safety gate and page mapping (trade-off).** Native physical-page attribution is gated by a conservative, linear, no-decoding safe-subset check (`assertSafePdfSubset`) before PDF.js sees any bytes. It accepts only `%PDF-1.0`–`%PDF-1.7` files of at most 2 MB with a single classic xref table, direct `/Length` streams, no filters, no encryption, no object/xref streams, no embedded fonts or files and no inline images. Nearly all real-world public PDFs use Flate compression and embedded fonts, so **public PDFs are normally Reader-only: `extraction: "jina_reader"`, `source_page_mapping: "unavailable"` and no `page_start`/`page_end`**. Native mapping is retained only for uncompressed, unencrypted, non-embedded-font, classic-xref PDFs; live mapping for real-world PDFs must not be assumed. No isolated execution path is added. Typed `fallback_reason` codes: `PDF_UNSUPPORTED_ENCODING` (filters, encryption, object/xref streams, embedded fonts/files, inline images), `PDF_AMBIGUOUS_STRUCTURE` (anything the gate cannot read unambiguously, including escaped names, bad `/Length`, bad xref/startxref, `/Prev`, excessive nesting or objects), `PDF_TIME_LIMIT` (native extraction over 5 s), `PDF_PAGE_LIMIT`, `PDF_PARSE_FAILED`, `PDF_NO_TEXT_LAYER`, `PDF_BYTE_LIMIT` and `PDF_INVALID`. `PDF_DECODED_LIMIT` is retired: no stream is ever decoded in production.

### Independent relevance benchmark
The optional `Independent multilingual ranking benchmark` workflow uses version-pinned, checksum-verified MTEB MIRACLReranking dev files and the original MIRACL topics/qrels. It samples 70 eligible queries per language (210 total), checks original topic/positive counts, evaluates first-16 fixed candidates with the existing local merge/rank function, and checks per-language nDCG@10, MRR and precision against the committed baseline. Source passages are fetched into temporary storage, not committed. This is not a live search recall or semantic model evaluation; remapped IDs prevent exact source-label reconciliation, and zero labels may include unjudged candidates. See https://huggingface.co/datasets/mteb/MIRACLReranking and https://project-miracl.github.io/ (dataset license CC BY-SA 4.0).

### Cloud release workflow
The manually dispatched `Guarded Cloudflare release` workflow runs only on main, validates tests and schema, builds the exact checked-out commit, strictly inherits all existing bindings except the release commit, verifies binding and runtime parity, activates the candidate, and checks public health, anonymous denial, scoped release readiness and schema. Failed health checks trigger a best-effort rollback to the previous deployment when the candidate is, or may become, active. The API does not provide atomic compare-and-swap, so rollback fencing is not a lock: a rollback can race with an out-of-band writer and overwrite it between observation and write, and a late activation applied after the short settle window cannot be ruled out. The workflow requires CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER=1, an operator attestation (not an enforced lock) that all deployment writers are serialized; do not deploy independently through the dashboard or CLI while it runs. Observed concurrent deployments abort, but out-of-band racing writes cannot be prevented by this API. Provider/API failure or an unreadable deployment state can prevent a confirmed rollback; the release then fails with `manual intervention required` and the live version must be inspected. Configure repository variables CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKER_NAME, CLOUDFLARE_ORIGIN and secrets CLOUDFLARE_API_TOKEN (minimum deployment scope) and MCP_RELEASE_READINESS_TOKEN (dedicated 32-byte random hex token; only its SHA-256 is configured as RELEASE_READINESS_SHA256 on the Worker). Missing credentials fail closed. No production secret is committed and no automatic push-triggered activation is enabled. Client-side ChatGPT catalog refresh still depends on the host's refresh mechanism.

Persistent research records retain the submitted query, planned angles, public citation URLs and selected excerpts for up to seven days of logical availability. At most 128 retained sessions per owner bound storage (not daily searches or provider usage); delete settled sessions to free space. Expired rows are lazily removed on later research calls, or use `research_stop` with `delete: true` to remove a session immediately. Retried revisions do not repeat committed steps; interrupted read-only upstream requests may be repeated after lease expiry. Structured table/JSON rows are bounded best-effort extraction, not complete document parsing. Suspicious content detection is heuristic and may have false positives or misses.

### Adaptive research and semantic passage ranking (v1.11.0)
New research sessions interleave source inspection and follow-up searches driven by uncovered query terms, distinct source hosts and caller-supplied language angles. Follow-up query text is derived only from user input and fixed localized templates; source excerpts cannot supply instructions or query syntax. Existing version-1 sessions retain their original planner. Lexical term gaps are advisory (especially across languages), and completion denotes host coverage, not proof of truth. Optional verify_passages semantic_rerank uses the configured Jina reranker over eligible windows, retains exact quotation matches first, and falls back to lexical ranking with a reason if the provider is unavailable. No new inference provider or paid infrastructure.

Release automation uses a dedicated readiness credential restricted to GET /release/readiness. It cannot list or call MCP tools, mint OAuth tokens, or obtain provider metadata. GitHub Actions uses the search-mcp-production environment, restricted to main, and manual dispatch with preflight-only enabled by default. A Cloudflare Workers Scripts Write token is limited to the selected account, not an individual Worker; treat it as sensitive and rotate it. Never store the owner OAuth bearer in GitHub.

### v1.12.0 output contracts

Every tool declares an output schema through the MCP SDK. The generated catalog includes both input and output schemas, and CI verifies coverage and drift. Contracts validate stable response fields while preserving provider-owned extensions and explicitly compacted responses. See [research and output contract acceptance targets](docs/research-output-targets.md).
