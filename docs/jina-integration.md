# Jina integration (v1.4.1)

Use JINA_API_KEY as an encrypted Worker secret. Reader uses the key when present and anonymous access only when no key is configured. Search and reranking require the key. Authenticated requests consume provider tokens; no local token or request ceiling applies. Provider terms and enforced limits still apply.

- jina_read: public URL, max_chars, fresh, token_budget, engine (direct/browser), respond_with (markdown/text/html), target_selector.
- jina_search: query, limit, max_chars_per_result, fresh, optional country/language and time_range. Limit is forwarded upstream.
- jina_rerank: query, documents, optional top_n. Returns validated source indices and relevance scores; document echoes are omitted.
- web_search / deep_search: combine Jina and Tavily, deduplicate URLs, annotate source provenance, optionally rerank.

All upstream origins are pinned, credentials are sent only via the Authorization header, redirects are denied, output and deadlines are bounded. Cache keys are owner-bound; fresh=true bypasses the supported caches. Publication dates are provider-reported, not independently verified. No provider secrets or production configuration are tracked.
