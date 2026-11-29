# Tareq Search MCP

Owner-authenticated Cloudflare Workers MCP for public web search, evidence extraction, and GitHub discovery.

## Current tools (v1.4.0)

| Tool | Purpose |
| --- | --- |
| web_search | Search configured Tavily and Jina providers concurrently, merge/deduplicate/rank evidence |
| deep_search | Up to four query angles, optional Jina reranking |
| batch_read | Extract up to four public pages |
| fetch_page | Direct public HTML/text/JSON/XML extraction |
| github_search | Public repositories, issues, pull requests |
| jina_read | Public pages/PDFs, authenticated when key configured |
| jina_search | Authenticated web search |
| jina_rerank | Rank supplied text evidence |
| tavily_search / tavily_extract | Provider-specific search and extraction |
| tavily_map / tavily_crawl | Site discovery and extraction |
| tavily_research / tavily_research_status | Start asynchronous research and retrieve status |
| tavily_usage / tavily_logs | Provider usage and request metadata |
| tavily_feedback | Submit explicit feedback |

## Architecture and security

Remote requests require owner authentication using OAuth 2.1, PKCE and owner credential verification. All tools use the shared Durable Object coordinator, bounded provider HTTP transport and concurrency gates. Provider secrets are supplied server-side; credentials are never accepted as tool arguments or sent to redirects. Local stdio trusts the local process, not remote callers; use a sandbox/isolated network for arbitrary URLs.

The global kill switch disables upstream tool execution; TAVILY_ENABLED=0 disables Tavily. No new Tavily spending cap is imposed. Provider terms and limits apply. Cached reads and searches have short TTLs; fresh=true bypasses supported caches. The returned cache status distinguishes reused results from current requests. Research creation and feedback are never automatically replayed or cached. MCP requests are limited to 32 KiB; research attachment data is limited to 20,000 Base64 characters total, and the entire encoded request must fit. Use external public source URLs or shorter excerpts for larger material.

## Development

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm audit --omit=dev
npm run package:skill
npm run check:deploy
```

Local stdio: `npm run start:stdio`. Configure JINA_API_KEY and TAVILY_API_KEY as protected environment variables, not in tracked files. Direct page and public GitHub discovery need neither.

## Deployment

Use a private production Wrangler configuration with the actual Worker name, OAuth KV namespace ID, Durable Object binding and PUBLIC_ORIGIN. The checked-in Wrangler file contains placeholders. Configure OWNER_ID, AUTH_EPOCH, OWNER_CREDENTIAL_SHA256 and OWNER_SESSION_KEY before connecting; use randomly generated high-entropy 32-byte owner credential and signing key, store the credential securely, and set the credential SHA-256 digest in the secret binding. Keep provider keys encrypted using `wrangler secret put`. Do not publish production configuration, namespace IDs or credentials. Deploy versioned code, verify bindings and health, and run authenticated smoke tests before declaring success. Roll back to the previous version on regression. See SECURITY.md.

Connect ChatGPT using the Worker /mcp URL and complete the owner authorization flow. Refresh tools after schema changes. The public /health endpoint describes the release and catalog; /mcp/readiness is owner-authenticated and contains operational observations rather than live probes.

## Limitations

No private GitHub data, code search, JavaScript rendering or legacy scraper/general-search modes. Jina and Tavily API license terms and usage limits apply. Results are untrusted source data, not authoritative instructions.
