# Jina integration (1.3.7-jina-reader-auth)

The owner-authenticated Worker retains public page extraction, GitHub search, and all nine Tavily tools. Jina adds two tools:

- `jina_read`: public HTTP(S) pages and PDFs; authenticated Reader when the Worker secret is configured; anonymous when absent. Authenticated calls consume tokens. Inputs: `url`, optional `max_chars` (1,000?12,000).
- `jina_search`: authenticated Jina Search, up to five results. Inputs: `query`, optional `limit` (1?5), `max_chars_per_result` (500?3,000). Each search consumes Jina tokens.

Set `JINA_API_KEY` as an encrypted Worker secret, for example using the documented interactive `wrangler secret put JINA_API_KEY --config <production-config>` command or the Cloudflare dashboard. Never store it in the repository or send it as an MCP argument. The Worker adds the upstream Authorization header itself. For local stdio, provide the key through a protected environment variable.

The Jina client pins credentialed upstream origins, disallows redirects, rejects reserved URL destinations, bounds response size and time, and returns sanitized errors. Existing owner OAuth, global disable switch, Durable Object admission control, and Tavily settings are unchanged. New Jina tools use existing global admission limits and 100 requests/day each; these are operational limits, not a guarantee about Jina's token allowance. Search fails closed without its key. Review provider licensing before commercial use.

## Release provenance

The live 1.3.5 release was recovered from its published Worker bundle and source map. The three Tavily modules and direct-page partial-response behavior are reconciled into source alongside the new Jina provider. This makes the source buildable again without committing production bundles, credentials, or operational logs.

Validate with `npm ci --ignore-scripts --no-audit --no-fund`, `npm run check`, `npm test`, and `npm run check:deploy`. Refresh the ChatGPT MCP tool catalog after deployment.
