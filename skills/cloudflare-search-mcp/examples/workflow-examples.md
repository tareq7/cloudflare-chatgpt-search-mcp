# Examples

- web_search: query="Cloudflare Workers documentation", limit=5
- deep_search: queries=["Cloudflare Workers limits", "Durable Objects limits"], providers=["tavily","jina"]
- batch_read: urls=["https://developers.cloudflare.com/workers/"], provider="direct"
- jina_rerank: query="official API limits", documents=["Documentation excerpt", "Unrelated example"], top_n=1
