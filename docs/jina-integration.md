# Jina integration (current as of v1.11.1)

Use JINA_API_KEY as an encrypted Worker secret. Reader uses the key when present and anonymous access only when no key is configured. Search and reranking require the key. Authenticated requests consume provider tokens; no local token or request ceiling applies. Provider terms and enforced limits still apply.

- jina_read: public URL, max_chars (1,000-12,000), fresh, token_budget, engine (direct/browser), respond_with (markdown/text/html), target_selector.
- jina_search: query, limit (at most 5, forwarded upstream), max_chars_per_result (up to 3,000), fresh, optional country/language and time_range (day/week/month/year).
- jina_rerank: query, up to 16 documents, optional top_n and model (`jina-reranker-v3.5` or `jina-reranker-v2-base-multilingual`). The default is v2 multilingual unless the JINA_RERANK_MODEL variable selects another supported model; the response reports the model used. Returns validated source indices and relevance scores; document echoes are omitted.
- web_search / deep_search: Jina is one of the routed broad indexes alongside Tavily (when enabled), plus query-specific specialists and the keyless YOU.COM fallback. Results are deduplicated with source provenance; `rerank=true` reranks each query angle separately with Jina and fuses the ranks.
- verify_passages: `semantic_rerank=true` ranks eligible passages with the Jina reranker and falls back to lexical ranking with a reason when Jina is unavailable. PDFs or insufficient direct text fall back to Jina Reader.

Upstream errors are typed: 401/403 authentication failure, 402 exhausted token allowance, and 429 rate limit with the upstream Retry-After preserved.

All upstream origins are pinned, credentials are sent only via the Authorization header, redirects are denied, output and deadlines are bounded. Cache keys are owner-bound; fresh=true bypasses the supported caches. Publication dates are provider-reported, not independently verified. No provider secrets or production configuration are tracked.
