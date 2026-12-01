# Examples

## Client configuration files

`claude-mcp.json`, `cursor-mcp.json` and `vscode-mcp.json` launch the local stdio server. They require a clone of https://github.com/tareq7/cloudflare-chatgpt-search-mcp with dependencies installed (`npm ci`); the skill package does not contain the server. Replace the placeholder `/path/to/cloudflare-chatgpt-search-mcp` with the absolute path of your clone. Remote Worker connections use owner OAuth and are supported from ChatGPT only; see `../references/mcp-setup-guide.md`.

## Tool calls

- web_search: query="Cloudflare Workers documentation", limit=5
- web_search: query="EU AI Act implementation news", topic="news", time_range="month"
- deep_search: queries=["Cloudflare Workers limits", "Durable Objects limits"], providers=["tavily","jina"]
- batch_read: urls=["https://developers.cloudflare.com/workers/"], provider="direct"
- verify_passages: url="https://developers.cloudflare.com/workers/platform/limits/", query="CPU time limit"
- jina_rerank: query="official API limits", documents=["Documentation excerpt", "Unrelated example"], top_n=1
