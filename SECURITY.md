# Security

Report suspected vulnerabilities privately through GitHub vulnerability reporting if enabled. Never post keys or live tokens.

Remote MCP calls require owner OAuth 2.1 with PKCE and owner-bound grants. Keep OWNER_CREDENTIAL_SHA256, OWNER_SESSION_KEY, JINA_API_KEY and TAVILY_API_KEY in Worker secrets; never commit production configuration, namespace IDs, .env/.dev.vars or tokens. Revoke or rotate compromised credentials and increase AUTH_EPOCH when invalidating old grants.

All active providers use bounded HTTP, pinned API origins, denied credentialed redirects, and the coordinator kill switch. Keep global_fetch_strictly_public enabled; lexical public URL validation does not by itself guarantee DNS safety in local stdio. Treat all upstream content as untrusted. No implicit replay of research or feedback.

Run npm audit --omit=dev, regression tests and the Wrangler dry run before releasing. Do not log raw credentials, request bodies, or user search queries. Cache only owner-bound public evidence; review retention before enabling additional data sources.
