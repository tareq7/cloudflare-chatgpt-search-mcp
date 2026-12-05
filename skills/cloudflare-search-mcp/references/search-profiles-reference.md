# Search profiles and parameters reference (v1.14.0)

There are no named search "profiles" to select. `web_search`, `deep_search`, and `search_and_verify` classify each query into a routing category and choose providers automatically; callers shape results with the parameters below. The earlier `multi_search` tool and its profiles are retired. Since v1.14.0, `search` is a different, simpler tool: up to 10 `{id, title, url, text}` results for ChatGPT deep research, read with `fetch`. (`TOOL_PROFILE` is a server setting that chooses which tools are listed; see the README.)

## Routing categories (automatic)

| Category | Triggered by | Providers added to broad indexes | `suggested_tools` hints |
| --- | --- | --- | --- |
| regulatory | "federal register", "CFR", "proposed rule", "executive order", AR/FR equivalents | federal_register | `federal_register_search` |
| scholarly | "DOI", "Crossref", "systematic review", "meta-analysis", "journal article", "arxiv", "openalex", "pubmed", AR/FR equivalents | crossref | `scholarly_search`, `crossref_verify` |
| repository | "github", "repository", "repo", AR/FR equivalents | github | `github_search`, `tech_registry_search` |
| news | `topic: "news"` or news words (news, breaking, actualites, Arabic equivalents) | gdelt | `gdelt_news` |
| finance | `topic: "finance"` or 10-K/10-Q/8-K/20-F/SEC/EDGAR/LEI/annual report terms | none | `sec_edgar_search`, `world_bank_indicator` |
| technical | docs, documentation, API, SDK, reference, CVE/GHSA, RFC, npm, PyPI | none | `tech_registry_search`, `github_search` |
| general | anything else | none | none |

Broad indexes are Tavily (when `TAVILY_API_KEY` is set and `TAVILY_ENABLED` is not `"0"`) and Jina (when `JINA_API_KEY` is set). All routed providers run concurrently. If no `providers` list is given and a query returns no usable results, the keyless YOU.COM endpoint is tried. The response's `routing` field reports `category`, `providers`, `reason`, and optional `suggested_tools`.

## web_search, deep_search, and search_and_verify parameters

`web_search` takes `query` (1-500 characters); `deep_search` takes `queries` (1-4 distinct angles); `search_and_verify` takes `query` or `queries` plus `verify_top` (1-3, default 2), `max_passages` (1-5), optional `quote` and `semantic_rerank`. It searches at least 10 candidates, reads likely primary sources first (the domain of a known authority the query names, such as iana.org or sec.gov, then government, intergovernmental and academic domains) and replaces a source that fails or is too slow with the next candidate; each verified source reports `selection.reasons`. All other parameters below are shared and optional.

| Parameter | Values | Effect |
| --- | --- | --- |
| `providers` | any of `tavily`, `jina`, `you_free`, `github`, `gdelt`, `crossref`, `federal_register` | Overrides routing; disables the automatic YOU.COM fallback |
| `topic` | `general`, `news`, `finance` | Passed to Tavily; `news` also routes GDELT and requests publication dates |
| `time_range` | `day`, `week`, `month`, `year` | Relative recency for Tavily and Jina; sets the GDELT timespan (default 7d) |
| `start_date`, `end_date` | `YYYY-MM-DD`, not in the future, start not after end | Explicit publication-date window; results without a single provider-reported date in range are excluded |
| `require_published_date` | boolean | Exclude results without a provider-reported publication date |
| `include_domains`, `exclude_domains` | up to 10 domains each | Forwarded upstream (Tavily native; `site:`/`-site:` on Jina/You.com) and enforced post-merge |
| `filetype` | `pdf`, `html`, `json`, `xml`, `txt` | Forwarded upstream (`filetype:`) and enforced post-merge |
| `latency_budget_ms` | 2000-55000 | Soft cutoff that returns already-completed provider groups early with `partial: true` |
| `diversify_by_site` | boolean | Apply `max_per_domain` per registrable `independence_unit` instead of raw hostname |
| `language` | two-letter code | Passed to Tavily and Jina, and as a source-language filter to GDELT |
| `jina_country` | two-letter country code | Jina country (`gl`) |
| `expansion_languages` | 1-3 of `ar`, `en`, `fr` | Add curated term variants; at most four query variants run in total |
| `query_translations` | up to 3 `{query, language, original_query}` | Caller-supplied translations used as extra angles |
| `limit` | 1-20, default 10 | Final result count (larger values are capped at 20 with a warning) |
| `max_per_domain` | 1-10, default 3 | Per-host (or per-site with `diversify_by_site`) cap |
| `max_chars_per_result` | 200-1500, default 1000 | Excerpt length |
| `content_dedup` | boolean, default on | Merge mirrored content while keeping all source URLs |
| `rerank`, `rerank_model` | boolean; `jina-reranker-v3.5` or `jina-reranker-v2-base-multilingual` | Jina reranking per query angle, fused by rank |
| `verify_claims`, `claims` | boolean; claim objects (subject, metric, value, unit, time, source_url, quote) | Flag corroboration and conflict candidates; never asserts truth |
| `fresh` | boolean | Bypass supported caches (remote Worker) |
| `detail` | `brief` (default), `full` | `brief`: url, title, excerpt, date and source kind per result, plus safety flags. `full`: also ranking, provider, routing and mirror metadata |

Publication dates are provider-reported, not verified. GDELT observation times are never treated as publication dates, so GDELT results are dropped when date filters apply.

## Specialist & keyless vertical controls

- `scholarly_search`: `source` (`auto`, `openalex`, `arxiv`, `europe_pmc`), `start_year`, `end_year` (`year_from`/`year_to` are accepted as synonyms), `open_access_only`, `limit` (1-20). Keyless.
- `sec_edgar_search` (filings need the owner's `SEC_CONTACT_EMAIL`; SEC server errors are retried once): `mode` (`filings`, `entity`, `both`), `forms` (up to 6 e.g. `10-K`, `10-Q`, `8-K`), `start_date`/`end_date`, `entity`, `limit` (1-20). Keyless SEC EDGAR + GLEIF LEI.
- `wiki_lookup`: `language` (16 supported languages incl. `en`, `ar`, `fr`), `include_wikidata` (default true), `limit` (1-10). Keyless.
- `tech_registry_search`: `registry` (`auto`, `osv`, `npm`, `pypi`, `rfc`), `ecosystem`, `version`, `limit` (1-20). Keyless.
- `discover_site`: `url`, `mode` (`auto`, `robots`, `sitemap`, `feed`), optional `query` keyword filter, `limit` (1-50). Keyless bounded site discovery.
- `batch_read`: `urls` (1-4), `provider` (`direct`, `jina`, `auto`), `max_chars` (1000-6000). `auto` tries direct first and falls back to Jina on JS shells/PDFs while refusing HTTP 401/402/403/407/451 without Reader bypass.
- `research_start`: `query`, optional `request_key` (derived from the arguments when omitted), `language`, `angles`, `max_rounds`, `max_sources`, `min_domains`, opt-in `objectives`, `stop_when_sufficient`, and `batch_reads: true` (verifies up to 2 distinct-site candidates concurrently per step). Then `research_next` with `job_id` (and optionally `expected_revision` and `max_steps` up to 3) until the status is `complete` or `exhausted`; `research_status` pages evidence with `offset`; `research_stop` cancels (`delete: true` also removes the job). The legacy `research_session` tool takes the same options with `action` (`TOOL_PROFILE=extended`).
- Provider tools below are listed with `TOOL_PROFILE=extended` when their provider is configured. They keep native count names (`max_results`, `count`, `top_n`) and also accept `limit`.
- `tavily_search`: `include_domains`/`exclude_domains` (up to 50), `include_domains_mode` (`restrict`/`prefer`), `country`, `search_depth` (`basic`, `advanced`, `fast`, `ultra-fast`), `exact_match`.
- `jina_search`: `country`, `language`, `time_range`, `limit` (1-5), `max_chars_per_result` (500-3000).
- `brave_search` (opt-in): `country`, `language`, `freshness` (`pd`, `pw`, `pm`, `py`), `count` (1-20), `offset` (0-9). Results are not cached or retained.
- `gdelt_news`: `search_in` (`auto`, `doc`, `body_ngrams`, `metadata`, `fast`), `language`, `time_range` (`day`, `week`, `month`, `year`) or `timespan` (e.g. `3d`, `12h`), `batches`.
- `github_search`: `kind` (`repositories` or `issues`), `limit` (1-20). Public data only.
- `federal_register_search`: `type` (`RULE`, `PRORULE`, `NOTICE`, `PRESDOCU`), `start_date`, `end_date`, `page`.

## Argument handling and errors

- Unknown argument names are rejected with `did_you_mean`, `accepted_arguments` and, when possible, a `suggested_call`. Common synonyms and camelCase names are renamed instead (`max_results` -> `limit`, `q` -> `query`, `lang` -> `language`, `domains` -> `include_domains`, `url` -> `id` for `fetch`).
- Values are normalized when the meaning is clear: numbers as text, out-of-range numbers (capped), dates (`2025/1/2`, `March 5, 2024`, a bare year), time ranges (`past_week`, `24h`), language names (`Arabic`, `fr-FR`), `yes`/`no`, enum case, a missing `https://`, and a single value where a list is expected. Each change is listed in `input_warnings`.
- Cross-field rules: `crossref_verify` needs `doi` or `query`; `search_and_verify` needs `query` or `queries`; `verify_passages` needs `query` or `quote`; `archive_search` takes `collection` or `collections`, not both.
- Errors have `code`, `retryable`, `hint` and, where possible, `suggested_call`.
