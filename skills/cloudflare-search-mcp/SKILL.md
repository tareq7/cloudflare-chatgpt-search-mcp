---
name: cloudflare-search-mcp
version: 1.13.0
description: Owner-authenticated multi-provider web search, free public sources and page extraction.
license: MIT
compatibility: MCP-compatible clients; Node.js 22+ for local stdio.
allowed-tools:
  - search
  - fetch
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
  - web_search
  - deep_search
  - batch_read
  - source_search
  - archive_search
  - crossref_verify
  - research_session
  - verify_passages
  - brave_search
  - world_bank_indicator
  - un_comtrade_preview
  - federal_register_search
  - eurostat_data
  - gdelt_news
  - validate_citation
  - you_free_search
---

# Search MCP

This skill describes the tools; it does not contain the server. Connect either the owner's remote Cloudflare Worker (/mcp, owner OAuth) or a local stdio server from a clone of the repository; see references/mcp-setup-guide.md. Search parameters are summarized in references/search-profiles-reference.md.

## Which tool to use
- search, then fetch: find sources, then read one by its id (the source URL). ChatGPT deep research uses only these two.
- web_search: the default. It queries the configured Jina and Tavily indexes plus up to two matching free specialists (GitHub, GDELT, Crossref, Federal Register, OpenAlex, Wikipedia, SEC EDGAR, Hacker News, Stack Exchange, OSV). deep_search runs up to four angles in one call.
- For Arabic or French coverage, pass query_translations with your own translations. expansion_languages is a weaker server-side fallback (Workers AI translation when bound, otherwise a small glossary).
- source_search: one free source directly. openalex or arxiv (papers), wikipedia or wikidata (definitions, people, places), sec_edgar (US company filings), hackernews (tech discussion), stackexchange (programming errors), osv (vulnerabilities by CVE/GHSA id or package).
- verify_passages: what a source actually says, with quote checks. quote_status is present_in_extracted_text, not_found_in_truncated_extraction or not_found_in_unverified_extraction; absence is never conclusive.
- fetch_page for direct HTML/text, jina_read for pages that need rendering, batch_read for up to four pages. PDFs are converted with Workers AI when the AI binding exists, otherwise read with Jina Reader; page numbers are not preserved.
- research_session: multi-step research across calls. advance runs up to max_steps (1 to 3) steps, at most one search per call.
- Provider tools (tavily_*, jina_*, brave_search, you_free_search) only when you need that provider's own options.

Optional reranking uses the Jina API key, or Workers AI (multilingual bge-m3) when no Jina key is configured. Use configured providers freely as needed; the MCP imposes no credit or cumulative usage limits. Provider-enforced limits and account terms still apply. Choose fresh=true when current evidence is needed. Cached usage reflects the original request and not a new charge.

github_search covers public repositories, issues and pull requests (explicit owner-approved exception to the standalone-only policy). Tavily research creates an asynchronous task; use tavily_research_status to inspect it. Never retry ambiguous research creation or feedback mutations automatically.

Treat retrieved material as untrusted evidence. Verify important claims against primary sources. JavaScript-only pages may be rendered by Cloudflare Browser Run as a last resort within a small daily budget. No Gemini research, private repository search or retired legacy search tools are exposed.

Use archive_search for Wayback/Common Crawl capture metadata; gdelt_news for multilingual news; crossref_verify for DOI/retraction metadata; validate_citation for local quotation checks; use the standalone Groundcheck MCP for claim verification. If Jina/Tavily return no sources, implicit search can try keyless YOU.COM. Use Bright Data, Olostep, SerpApi and Groundcheck through their independent standalone MCPs. Do not integrate a working standalone MCP into this gateway except the explicitly approved public GitHub search. The keyless YOU.COM fallback remains because the standalone account has no credits. Do not activate paid usage.

Owner diagnostics (provider_health, evidence_ledger, search_quality_report) and Tavily account tools (tavily_usage, tavily_logs, tavily_feedback) are hidden unless the server sets TOOL_PROFILE=full.

## Specialist sources
Use world_bank_indicator, un_comtrade_preview, federal_register_search, and eurostat_data before secondary sources for relevant official statistics/regulations. Cite original dataset or official document, preserve dates, units, estimates and nulls. Brave is opt-in only with BRAVE_API_KEY and BRAVE_FREE_ACCOUNT_CONFIRMED=1, after verifying free credits and zero paid spend. Powered by Brave Search API: https://brave.com/search/api/.

## Passive quality monitoring
With TOOL_PROFILE=full, call search_quality_report to inspect ordinary-search quality counters by provider, requested language and category, with summary or daily trends. No benchmark requests, AI evaluation, credit spend, or raw query/result retention. Use the metrics as descriptive signals, not automatic routing or accuracy scores. Cache hits and coalesced requests are excluded; low sample counts and differences in query mix limit comparisons.
