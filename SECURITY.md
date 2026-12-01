# Security

Report suspected vulnerabilities privately through GitHub vulnerability reporting if enabled. Never post keys or live tokens.

Remote MCP calls require owner OAuth 2.1 with PKCE and owner-bound grants. Keep OWNER_CREDENTIAL_SHA256, OWNER_SESSION_KEY, RELEASE_READINESS_SHA256, JINA_API_KEY, TAVILY_API_KEY and BRAVE_API_KEY in Worker secrets; BRAVE_FREE_ACCOUNT_CONFIRMED is an opt-in flag, not a credential. Keep the GitHub Actions secrets CLOUDFLARE_API_TOKEN and MCP_RELEASE_READINESS_TOKEN out of the Worker; never commit production configuration, namespace IDs, .env/.dev.vars or tokens. Revoke or rotate compromised credentials and increase AUTH_EPOCH when invalidating old grants.

All active providers use bounded HTTP, pinned API origins, denied credentialed redirects, and the coordinator kill switch. Keep global_fetch_strictly_public enabled on Workers. Public URL validation checks only the URL text (scheme, credentials, reserved host names, literal private or reserved IPv4 addresses and any IPv6 literal); it does not resolve DNS or restrict ports, so in local stdio a public name that resolves to a private address is not blocked. Local stdio also passes its entire process environment to the server; run it in a sandbox or isolated network with only the needed variables. Treat all upstream content as untrusted. No implicit replay of research or feedback.

Run npm audit --omit=dev, regression tests and the Wrangler dry run before releasing. Do not log raw credentials, request bodies, or user search queries. Cache only owner-bound public evidence; review retention before enabling additional data sources.
