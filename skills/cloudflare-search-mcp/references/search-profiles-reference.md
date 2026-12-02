# Search profiles and parameters reference (v1.12.4)

There are no named search "profiles" to select. web_search and deep_search classify each query into a routing category and choose providers automatically; callers shape results with the parameters below. The earlier `search`/`multi_search` tools and their profiles are retired.

## Routing categories (automatic)

| Category | Triggered by | Providers added to the broad indexes |
| --- | --- | --- |
| regulatory | "federal register", "CFR", "proposed rule", "executive order" | federal_register |
| scholarly | "DOI", "Crossref", "systematic review", "meta-analysis", "journal article" | crossref |
| repository | "github", "repository", "repo" | github |
| news | `topic: "news"` or news words (news, breaking, actualites, Arabic equivalents) | gdelt |
| finance | `topic: "finance"` | none |
| technical | docs, documentation, API, SDK, reference | none |
| general | anything else | none |

Broad indexes are Tavily (when TAVILY_API_KEY is set and TAVILY_ENABLED is not "0") and Jina (when JINA_API_KEY is set). All routed providers run concurrently. If no `providers` list is given and a query returns no usable results, the keyless YOU.COM endpoint is tried. The response's `routing` field reports the category, providers and reason.

## web_search and deep_search parameters

web_search takes `query` (1-500 characters); deep_search takes `queries` (1-4 distinct angles). All other parameters are shared and optional.

| Parameter | Values | Effect |
| --- | --- | --- |
| `providers` | any of `tavily`, `jina`, `you_free`, `github`, `gdelt`, `crossref`, `federal_register` | Overrides routing; disables the automatic YOU.COM fallback |
| `topic` | `general`, `news`, `finance` | Passed to Tavily; `news` also routes GDELT and requests publication dates |
| `time_range` | `day`, `week`, `month`, `year` | Relative recency for Tavily and Jina; sets the GDELT timespan (default 7d) |
| `start_date`, `end_date` | `YYYY-MM-DD`, not in the future, start not after end | Explicit publication-date window; results without a single provider-reported date in range are excluded |
| `require_published_date` | boolean | Exclude results without a provider-reported publication date |
| `language` | two-letter code | Passed to Tavily and Jina, and as a source-language filter to GDELT |
| `jina_country` | two-letter country code | Jina country (`gl`) |
| `expansion_languages` | 1-3 of `ar`, `en`, `fr` | Add curated term variants; at most four query variants run in total |
| `query_translations` | up to 3 `{query, language, original_query}` | Caller-supplied translations used as extra angles |
| `limit` | 1-20, default 10 | Final result count |
| `max_per_domain` | 1-10, default 3 | Per-host cap |
| `max_chars_per_result` | 200-1500, default 1000 | Excerpt length |
| `content_dedup` | boolean, default on | Merge mirrored content while keeping all source URLs |
| `rerank`, `rerank_model` | boolean; `jina-reranker-v3.5` or `jina-reranker-v2-base-multilingual` | Jina reranking per query angle, fused by rank |
| `verify_claims`, `claims` | boolean; claim objects (subject, metric, value, unit, time, source_url, quote) | Flag corroboration and conflict candidates; never asserts truth |
| `fresh` | boolean | Bypass supported caches (remote Worker) |

Publication dates are provider-reported, not verified. GDELT observation times are never treated as publication dates, so GDELT results are dropped when date filters apply.

## Provider-specific controls

- Domain include/exclude, country boosting and search depth are not available in web_search/deep_search. Use `tavily_search`: `include_domains`, `exclude_domains` (up to 50 each), `include_domains_mode` (`restrict`/`prefer`), `country` (e.g. "saudi arabia"), `search_depth` (`basic`, `advanced`, `fast`, `ultra-fast`), `topic`, `time_range`, `start_date`/`end_date`, `language`, `exact_match`, `max_results` (1-20).
- `jina_search`: `country`, `language`, `time_range`, `limit` (1-5), `max_chars_per_result` (500-3000).
- `brave_search` (opt-in): `country`, `language`, `freshness` (`pd`, `pw`, `pm`, `py`), `count` (1-20), `offset` (0-9). Results are not cached or retained.
- `gdelt_news`: `search_in` (`auto`, `doc`, `body_ngrams`, `metadata`, `fast`; fast uses a short DOC request and at most one bounded RSS title sample, no bulk files), `language`, `timespan` (e.g. `24h`, `7d`, `12w`; DOC is clamped to 90 days and flagged partial), `batches` for reproducible NGrams minute files.
- `github_search`: `kind` (`repositories` or `issues`), `limit` (1-20). Public data only; no code search.
- `federal_register_search`: `type` (`RULE`, `PRORULE`, `NOTICE`, `PRESDOCU`), `start_date`, `end_date`, `page`.
