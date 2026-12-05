# Search MCP setup guide (v1.14.0)

The skill package contains only instructions and example configurations. The MCP server itself lives in the repository https://github.com/tareq7/cloudflare-chatgpt-search-mcp. There are two ways to connect.

## 1. Remote Cloudflare Worker (owner OAuth)

Use this when the owner has deployed the Worker.

1. Deploy from the repository with a private Wrangler configuration (Worker name, OAuth KV namespace, `SEARCH_COORDINATOR` Durable Object binding, `PUBLIC_ORIGIN`). The checked-in `wrangler.jsonc` contains placeholders only.
2. Configure the owner secrets: `OWNER_ID`, `AUTH_EPOCH` (2 or higher), `OWNER_CREDENTIAL_SHA256` and `OWNER_SESSION_KEY`. Generate a random 32-byte credential as 64 lowercase hex characters, keep it private, and store the SHA-256 of that hex text as `OWNER_CREDENTIAL_SHA256`. `OWNER_SESSION_KEY` is a separate random 64-hex-character key.
3. Add optional provider secrets with `wrangler secret put`: `JINA_API_KEY`, `TAVILY_API_KEY`, and for Brave `BRAVE_API_KEY`. Set the non-secret flag `BRAVE_FREE_ACCOUNT_CONFIRMED` to `1` in the private Wrangler variables or bindings only when the Brave free account is confirmed. Tavily is used only when `TAVILY_ENABLED` is not `"0"` (the checked-in template sets `"0"`). For SEC EDGAR filings, set `SEC_CONTACT_EMAIL` to a real contact address (SEC requires one in the User-Agent); without it only GLEIF entity lookups work.
4. Check `GET https://<your-worker>/health`; it returns the version and tool catalog without authentication. The server lists 25 core tools by default; set the `TOOL_PROFILE` var to `extended` (adds configured provider-specific tools) or `full` (also owner diagnostics; recommended for the ChatGPT connector). `/health` reports `tool_profile`; owner-authenticated `/mcp/schema` lists the exact tool names (`listed_tools`) to compare with what the client shows.
5. In ChatGPT, add a connector with the MCP URL `https://<your-worker>/mcp`. ChatGPT starts OAuth 2.1 with PKCE; the Worker's `/authorize` page asks for the owner credential, then issues an owner-bound grant with the `search:read` scope.
6. Refresh the connector's tools after schema changes. Authenticated `GET /mcp/schema` returns the current manifest.

The authorization endpoint only accepts ChatGPT's OAuth client metadata documents (`https://chatgpt.com/oauth/.../client.json`). Other MCP clients cannot complete the remote OAuth flow; use local stdio for them.

## 2. Local stdio (requires a repository clone)

```sh
git clone https://github.com/tareq7/cloudflare-chatgpt-search-mcp.git
cd cloudflare-chatgpt-search-mcp
npm ci --ignore-scripts --no-audit --no-fund
node scripts/stdio-server.mjs   # or: npm run start:stdio
```

Point your client at the absolute path of `scripts/stdio-server.mjs` in the clone. The example files in `../examples/` use the placeholder `/path/to/cloudflare-chatgpt-search-mcp/scripts/stdio-server.mjs`; replace it with your path. Requires Node.js 22 or later.

- Claude Code: `claude mcp add tareq-search -- node /path/to/cloudflare-chatgpt-search-mcp/scripts/stdio-server.mjs`, or use `examples/claude-mcp.json`.
- Cursor: `.cursor/mcp.json`, see `examples/cursor-mcp.json`.
- VS Code / GitHub Copilot: `.vscode/mcp.json`, see `examples/vscode-mcp.json`.

Provider keys are read from the process environment (`JINA_API_KEY`, `TAVILY_API_KEY`, `BRAVE_API_KEY` + `BRAVE_FREE_ACCOUNT_CONFIRMED=1`, `SEC_CONTACT_EMAIL`), and so is `TOOL_PROFILE`. Set them through your client's protected environment settings, not in tracked files. Direct page extraction, GitHub, YOU.COM and the public data tools need no key.

Local stdio differences:
- The stdio server passes its entire process environment to the server; launch it with only the variables it needs.
- There is no owner coordinator: the research tools (`research_start` and the others) are unavailable, and `provider_health`, `evidence_ledger` and `search_quality_report` return empty placeholders. Caching and admission queues are not applied.
- URL validation is lexical and does not resolve DNS, so a public host name that resolves to a private address is not blocked. Run stdio in a sandbox or isolated network when reading arbitrary URLs.
