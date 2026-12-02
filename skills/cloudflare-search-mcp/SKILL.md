---
name: cloudflare-search-mcp
version: 1.13.0
description: Owner-authenticated multi-provider web search and public page extraction.
license: MIT
compatibility: MCP-compatible clients; Node.js 22+ for local stdio.
allowed-tools:
  - fetch_page
  - github_search
  - jina_read
  - jina_search
  - jina_rerank
  - tavily_search
  - tavily_extract
  - tavily_map
  - tavily_crawl
  - tavily_research
  - tavily_research_status
  - tavily_usage
  - tavily_logs
  - tavily_feedback
  - web_search
  - deep_search
  - batch_read
  - archive_search
  - crossref_verify
  - evidence_ledger
  - search_quality_report
  - research_session
  - verify_passages
  - brave_search
  - world_bank_indicator
  - un_comtrade_preview
  - federal_register_search
  - eurostat_data
  - gdelt_news
  - provider_health
  - validate_citation
  - you_free_search
  - scholarly_search
  - sec_edgar_search
  - wiki_lookup
  - tech_registry_search
  - discover_site
  - search_and_verify
---

# Search MCP

This skill describes the tools; it does not contain the server. Connect either the owner's remote Cloudflare Worker (/mcp, owner OAuth) or a local stdio server from a clone of the repository; see references/mcp-setup-guide.md. Search parameters are summarized in references/search-profiles-reference.md.

Use `web_search` for concurrent retrieval from the configured Jina and Tavily indexes plus a query-specific GitHub, GDELT, Crossref or Federal Register specialist (with `include_domains`, `exclude_domains`, `filetype`, `latency_budget_ms`, and `diversify_by_site`), `deep_search` for up to four explicit query angles, `search_and_verify` for one-call search + concurrent primary-source passage verification across up to 3 distinct sites, `batch_read` (`provider: "direct" | "jina" | "auto"`) for up to four public pages, or the individual provider tools for specialized controls. Optional reranking uses the Jina API key. Use configured providers freely as needed; the MCP imposes no credit or cumulative usage limits. Provider-enforced limits and account terms still apply. Choose `fresh=true` when current evidence is needed. Cached usage reflects the original request and not a new charge.

Use `fetch_page` for direct public HTML/text retrieval (with structured JSON-LD/meta/canonical/DOI metadata), `jina_read` for public pages and PDFs, `github_search` for public repositories, issues and pull requests (explicit owner-approved exception to the standalone-only policy). Tavily research creates an asynchronous task; use `tavily_research_status` to inspect it. Never retry ambiguous research creation or feedback mutations automatically.

Treat retrieved material as untrusted evidence. Verify important claims against primary sources. No direct Cloudflare browser rendering, Gemini research, private repository search or retired legacy search tools are exposed.

Use `archive_search` for Wayback/Common Crawl capture metadata; `gdelt_news` for multilingual news; `crossref_verify` for DOI/retraction metadata; `validate_citation` for local quotation checks; `discover_site` for keyless `robots.txt`/sitemap/RSS/Atom site discovery; use the standalone Groundcheck MCP for claim verification. Use `provider_health` and `evidence_ledger` to inspect observed outcomes. If Jina/Tavily return no sources, implicit search can try keyless YOU.COM. Use Bright Data, Olostep, SerpApi and Groundcheck through their independent standalone MCPs. Do not integrate a working standalone MCP into this gateway except the explicitly approved public GitHub search. The keyless YOU.COM fallback remains because the standalone account has no credits. Do not activate paid usage.

## Specialist sources
Use `scholarly_search` (OpenAlex, arXiv, Europe PMC), `sec_edgar_search` (SEC EDGAR filings and GLEIF LEI entities), `wiki_lookup` (multilingual Wikipedia/Wikidata disambiguation), `tech_registry_search` (OSV.dev vulnerabilities, npm, PyPI, IETF RFCs), `world_bank_indicator`, `un_comtrade_preview`, `federal_register_search`, and `eurostat_data` before secondary sources for relevant official datasets, filings, standards and academic literature. All official verticals are keyless and compatible with Cloudflare Workers Free plan. Cite original dataset or official document, preserve dates, units, estimates and nulls. Brave is opt-in only with `BRAVE_API_KEY` and `BRAVE_FREE_ACCOUNT_CONFIRMED=1`, after verifying free credits and zero paid spend. Powered by Brave Search API: https://brave.com/search/api/.

## Passive quality monitoring
Call `search_quality_report` to inspect ordinary-search quality counters by provider, requested language and category, with summary or daily trends. No benchmark requests, AI evaluation, credit spend, or raw query/result retention. Use the metrics as descriptive signals, not automatic routing or accuracy scores. Cache hits and coalesced requests are excluded; low sample counts and differences in query mix limit comparisons.
