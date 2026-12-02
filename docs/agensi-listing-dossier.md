# Agensi.io Marketplace Listing Dossier: Cloudflare Search MCP

This dossier contains the listing collateral, product positioning, listing card layout, and metadata for publishing **Cloudflare Search MCP** on [Agensi.io](https://agensi.io). It describes the v1.11.1 server and its 32 registered tools; keep it in sync with `src/catalog.js` and the README.

---

## 1. Listing Metadata

| Field | Value |
|---|---|
| **Skill Name** | `cloudflare-search-mcp` |
| **Listing Title** | Cloudflare Search MCP — Evidence-First Web Research for AI Agents |
| **Short Tagline / Hook** | Multi-provider web search, page extraction, archives and official statistics with provenance, deduplication and quotation checks. |
| **Category** | Developer Tools / Research & Web |
| **Price** | Free skill (MIT). Some providers need your own API keys and may bill you under their terms. |
| **License** | MIT |
| **Author / Creator** | Tareq Naji |
| **Compatible Agents** | Local stdio: any MCP client that can launch a Node.js 22+ command (Claude Code, Cursor, VS Code / GitHub Copilot, Codex CLI, Windsurf, Roo Code). Remote Worker: ChatGPT (the owner OAuth flow accepts only ChatGPT's client metadata documents). |
| **Keywords / Tags** | `mcp`, `web-search`, `deep-research`, `tavily`, `jina`, `github-search`, `web-archive`, `gdelt`, `open-data`, `cloudflare` |
| **Submission Archive** | `dist/cloudflare-search-mcp-skill.zip`, generated locally by `npm run package:skill` (`dist/` is gitignored and not committed) |

---

## 2. Agensi Listing Card Specification (1920 × 1080)

Agensi.io creators utilize a 1920×1080 presentation card on their listing page. Here is the layout specification:

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│  CLOUDFLARE SEARCH MCP                                                                 │
│  Evidence-first web research for AI agents                                             │
├────────────────────────────────────────────────────────────────────────────────────────┤
│                                                                                        │
│   MULTI-PROVIDER SEARCH          SPECIALIST SOURCES             OWNER-SCOPED & BOUNDED │
│   Tavily + Jina indexes,         Wayback, Common Crawl, GDELT,  Owner OAuth on the     │
│   query-specific specialists,    Crossref, Federal Register,    Worker, bounded HTTP,  │
│   keyless YOU.COM fallback.      World Bank, Eurostat, Comtrade. untrusted-text flags. │
│                                                                                        │
├────────────────────────────────────────────────────────────────────────────────────────┤
│  SUPPORTED RUNTIMES:                                                                   │
│  Local stdio: [Claude Code] [Cursor] [GitHub Copilot] [Codex] [Windsurf]               │
│  Remote Worker: [ChatGPT]                                                              │
│                                                                                        │
│  HOW IT WORKS:                                                                         │
│  1. Install the skill; clone the server repository for local stdio                     │
│  2. Agent chooses web_search, deep_search, batch_read, fetch_page or a specialist tool │
│  3. Results carry source URLs, providers and dates; verify before relying on them      │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Marketplace Listing Body (Sales Copy)

### Headline
**Give your AI agents multi-provider, multi-angle web research that keeps source provenance and flags what it could not verify.**

### The Problem
Raw search MCPs return unranked snippets with little provenance, and they rarely tell the agent *when* to decompose a question, read the primary source, or treat page text as untrusted. Agents then cite mirrors, stale pages or prompt-injected content.

### The Solution: Cloudflare Search MCP Skill
**Cloudflare Search MCP** pairs a Model Context Protocol server with an **Agent Skill** (`SKILL.md`) that tells agents which tool to use and how to treat retrieved evidence.

Provider stack (each is optional unless noted):
1. **Tavily** (API key; paid plans and credits apply) — search, extract, map, crawl and asynchronous research.
2. **Jina** (API key for search and reranking; Reader also works anonymously) — search, Reader extraction (including upstream rendering) and multilingual reranking.
3. **YOU.COM free endpoint** (keyless) — fallback when the routed indexes return nothing.
4. **Brave Search API** (opt-in; requires an owner-confirmed free-credit account and `BRAVE_API_KEY`) — independent index; responses are not cached or retained.
5. **GitHub public search API** — public repositories, issues and pull requests.
6. **Public data sources** (no key) — Wayback Machine, Common Crawl, GDELT, Crossref, US Federal Register, World Bank, Eurostat and the UN Comtrade public preview.
7. **Direct page extraction (`fetch_page`)** — public HTML/text/JSON/XML with charset detection; no JavaScript rendering.

### Key Capabilities
- **`web_search`**: Concurrently queries configured Tavily/Jina indexes plus a query-specific specialist, merges and deduplicates URLs and mirrored content, filters by topic, language, time range or publication date, and can flag corroborating or conflicting claims.
- **`deep_search`**: Runs up to four distinct query angles (optionally expanded across Arabic, English and French) with optional Jina reranking.
- **`batch_read` / `fetch_page` / `jina_read`**: Read up to four public pages at once, a single page directly, or PDFs and rendered pages through Jina Reader.
- **`verify_passages` / `validate_citation`**: Select relevant passages from the original source and check exact quotation presence.
- **`research_session`** (remote Worker only): Persistent, resumable owner-scoped research with step-by-step advances.
- **`archive_search`, `gdelt_news`, `crossref_verify`**: Historical captures, multilingual news and DOI/retraction metadata, with partial coverage reported explicitly.
- **`github_search`**: Public repositories, issues and pull requests (no code search).
- **Official data and regulations**: `world_bank_indicator`, `eurostat_data`, `un_comtrade_preview`, `federal_register_search`.

All 29 default-profile tools are listed in `SKILL.md` `allowed-tools`.

### Installation

Local stdio requires a clone of the server repository; the skill ZIP contains only `SKILL.md`, references and example configs.

```bash
git clone https://github.com/tareq7/cloudflare-chatgpt-search-mcp.git
cd cloudflare-chatgpt-search-mcp
npm ci --ignore-scripts --no-audit --no-fund
```

#### In Claude Code:
```bash
claude mcp add tareq-search -- node /path/to/cloudflare-chatgpt-search-mcp/scripts/stdio-server.mjs
```

#### In Cursor (`.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "tareq-search": {
      "command": "node",
      "args": ["/path/to/cloudflare-chatgpt-search-mcp/scripts/stdio-server.mjs"]
    }
  }
}
```

Provide `JINA_API_KEY` / `TAVILY_API_KEY` through the client's protected environment settings if you want those providers. Direct page extraction, GitHub, YOU.COM and the public data sources need no key.

#### In ChatGPT:
Deploy your own Cloudflare Worker, then connect ChatGPT to its `/mcp` URL and complete the owner OAuth 2.1 + PKCE authorization flow.

---

## 4. Agensi 8-Point Security Verification

Status of the skill package against Agensi's automated security standard:
- **1. Valid Structure**: `SKILL.md` YAML frontmatter and folder hierarchy are checked by `npm run package:skill`.
- **2. Safe Types**: The skill ZIP contains only Markdown and JSON. The server itself (not in the ZIP) is ESM Node.js.
- **3. No Destructive Commands**: The skill contains no shell commands beyond the documented install/launch steps.
- **4. No Hardcoded Secrets**: The packager scans every packaged file for common token patterns; templates use placeholders only.
- **5. Environment Access**: The local stdio server passes its **entire** process environment to the server and reads the provider variables it needs. Launch it with only the variables you intend to share.
- **6. Network Access**: Provider tools connect to pinned, documented API origins. `fetch_page`, `batch_read`, `verify_passages` and `validate_citation` fetch caller-supplied public URLs. URL validation is lexical (scheme, credentials, reserved host names, literal private IPs); on Cloudflare Workers `global_fetch_strictly_public` blocks private destinations, but local stdio does not resolve DNS, so a public name pointing at a private address is not blocked. Run stdio in a sandbox or isolated network when reading arbitrary URLs.
- **7. Prompt Injection Handling**: Retrieved text is labelled untrusted and common injection indicators are quarantined heuristically; this is not a complete defense.
- **8. No Third-Party Telemetry**: No analytics or telemetry is sent to third parties. On the Worker, owner-scoped provider observations, quality counters and an evidence ledger are stored in the owner's Durable Object.

---

## 5. Pricing & Go-To-Market Strategy

- **Recommendation**: Launch as a **Free Community Skill** on Agensi.io.
- **Rationale**:
  - The skill and server are MIT-licensed and free; users bring their own provider keys where needed and are billed only by those providers.
  - A universal local-stdio skill complements the ChatGPT-hosted Worker deployment.
  - Generates inbound interest for custom search MCP deployments and consulting.
