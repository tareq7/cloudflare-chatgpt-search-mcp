/**
 * Tavily MCP tool registration — owner-authenticated only.
 *
 * DO NOT import this from the historical insecure src/index.js (auto OAuth).
 * This module requires a caller-proven OWNER context. It performs no auth itself;
 * it assumes the caller has already verified the Cloudflare Worker env and user
 * identity (e.g., OAuth allowlist, Workers OAuth Provider, or explicit OWNER
 * check). If ownerContext is not verified, registration is refused.
 *
 * Usage (in live reduced/owner-authenticated Worker):
 *
 *   import { registerTavilyTools } from "./tavily/register.js";
 *
 *   function createServer(env, ownerContext) {
 *     const server = new McpServer({ name, version });
 *     // ... existing 4 tools ...
 *     // Only after verifying caller identity:
 *     if (isOwner(ownerContext, env)) {
 *       registerTavilyTools(server, env, ownerContext, { zod: z });
 *     }
 *     return server;
 *   }
 *
 *   function isOwner(ctx, env) {
 *     // Example: check env.OWNER_USER_ID === ctx.userId && ctx.verified === true
 *     // plus optional allowlist. NEVER trust client-supplied role without verification.
 *     return ctx && ctx.verified === true && ctx.role === "owner" && ctx.userId === env.OWNER_USER_ID;
 *   }
 *
 * No public routes are added here; this only registers tools onto an existing
 * McpServer instance. Existing authenticated tools remain unchanged.
 */

import {
  tavilySearch,
  tavilyExtract,
  tavilyMap,
  tavilyCrawl,
  tavilyResearch,
  tavilyResearchStatus,
  tavilyUsage,
  tavilyLogs,
  tavilyFeedback,
  truncateOutput,
} from "./client.js";

// Zod is optional: use if available, otherwise fall back to plain JSON schema descriptors.
// We deliberately avoid a static `import "zod"` so that running without node_modules still works.
// When bundling for Workers, the deploy step will include zod if present in package.json.
let z = null;
function ensureZod() {
  if (z) return z;
  // Try global (Workers may provide via import map / bundler external)
  try {
    // @ts-ignore
    if (typeof globalThis !== "undefined" && globalThis.__zod) {
      z = globalThis.__zod;
      return z;
    }
  } catch {}
  // Try Node require if available
  try {
    // eslint-disable-next-line no-undef
    const req = typeof require !== "undefined" ? require : null;
    if (req) {
      const mod = req("zod");
      z = mod.z || mod.default || mod;
      return z;
    }
  } catch {}
  // Try dynamic import via eval to avoid static failure (best-effort)
  // We cannot await here, so we leave z as null and use fallback schemas.
  return null;
}

function assertOwnerContext(ownerContext, env) {
  if (!ownerContext || ownerContext.verified !== true) {
    throw new Error(
      "Tavily registration denied: caller-proven OWNER context required. Do not register on unauthenticated workers."
    );
  }
  // Role is mandatory: must be owner/admin; bare verified without role is insufficient
  if (!ownerContext.role || !["owner", "admin"].includes(ownerContext.role)) {
    throw new Error("Tavily registration denied: role must be owner/admin (got " + String(ownerContext.role) + ").");
  }
  // If env.OWNER_USER_ID is configured, enforce userId match (stronger guarantee)
  if (env && env.OWNER_USER_ID && ownerContext.userId !== env.OWNER_USER_ID) {
    throw new Error("Tavily registration denied: verified userId mismatch or missing owner identity.");
  }
  // If caller passes isOwner flag, require strict true
  if (ownerContext.isOwner === false) {
    throw new Error("Tavily registration denied: isOwner=false.");
  }
}

function jsonResult(value) {
  // MCP protocol serializes both content and structuredContent. Bound their
  // combined size, not just the Tavily response's individual JSON size.
  const compact = truncateOutput(value, 40000);
  return {
    content: [{ type: "text", text: JSON.stringify(compact) }],
    structuredContent: compact,
  };
}

function errorResult(error) {
  // Sanitized: never include env, key, or raw request body secrets
  const msg = String(error?.message || error).slice(0, 2000);
  // Ensure we don't leak bearer tokens if accidentally in message
  const sanitized = msg.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/tvly-[A-Za-z0-9_-]+/g, "tvly-[redacted]");
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: sanitized }, null, 2) }],
    structuredContent: { error: sanitized, code:error?.code||"TAVILY_FAILED", ...(Number.isInteger(error?.status)?{tavily_http_status:error.status}:{}) },
  };
}

export function registerTavilyTools(server, env, ownerContext, { zod: injectedZod, execute } = {}) {
  assertOwnerContext(ownerContext, env);
  if (!server || typeof server.registerTool !== "function") {
    throw new Error("Invalid MCP server: missing registerTool.");
  }
  if (!env || !env.TAVILY_API_KEY) {
    // We still register tools but they will fail closed with clear message on invocation.
    // Alternative: throw now to avoid exposing tools without key. We choose to allow registration
    // but tool handlers will report misconfiguration without leaking key.
    // To avoid confusion, we log a sanitized warning (no secret).
    console.warn("Tavily tools registered without TAVILY_API_KEY: calls will fail closed until secret is set.");
  }

  const zod = injectedZod || ensureZod();
  if (!zod) throw new Error("Tavily registration requires Zod: pass { zod: z } from the authenticated Worker.");
  const useZod = true;
  const invoke = (name,fn,args) => execute ? execute(name,args,()=>fn(env,args)) : fn(env,args);

  // Helper to define schemas with or without zod
  const S = {
    string: (min, max) => (useZod ? zod.string().min(min).max(max) : { type: "string", min, max }),
    int: (min, max) => (useZod ? zod.number().int().min(min).max(max) : { type: "integer", min, max }),
    enum: (vals) => (useZod ? zod.enum(vals) : { type: "string", enum: vals }),
    bool: () => (useZod ? zod.boolean() : { type: "boolean" }),
    array: (item, maxItems) => (useZod ? zod.array(item).max(maxItems) : { type: "array", items: item, maxItems }),
    optional: (schema) => (useZod ? schema.optional() : { ...schema, optional: true }),
  };

  // -------------------------------------------------------------------------
  // 1. tavily_search
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_search",
    {
      title: "Tavily Search",
      description:
        "Tavily Search with full filters: topic general/news/finance, search_depth basic/advanced/fast/ultra-fast, dates, country, domain include/exclude, language, raw content, answer, images, favicon, usage. Fixed to https://api.tavily.com/search. Uses env.TAVILY_API_KEY (Bearer). 1 credit for basic/fast/ultra-fast, 2 for advanced. Include_usage true by default for metering. Requires owner context.",
      inputSchema: useZod
        ? {
            fresh: zod.boolean().optional().describe("Bypass cached results"),
            query: zod.string().min(1).max(12000).describe("Search query (1..12000 chars)"),
            search_depth: zod.enum(["basic", "advanced", "fast", "ultra-fast"]).optional().default("basic"),
            topic: zod.enum(["general", "news", "finance"]).optional().default("general"),
            max_results: zod.number().int().min(1).max(20).optional().default(10),
            chunks_per_source: zod.number().int().min(1).max(3).optional(),
            time_range: zod.enum(["day", "week", "month", "year", "d", "w", "m", "y"]).optional(),
            start_date: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD"),
            end_date: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            include_published_date: zod.boolean().optional(),
            filter_by_published_date: zod.boolean().optional(),
            max_age_hours: zod.number().int().min(-1).max(720).optional(),
            include_answer: zod.union([zod.boolean(), zod.enum(["basic", "advanced"])]).optional(),
            include_raw_content: zod.union([zod.boolean(), zod.enum(["markdown", "text"])]).optional(),
            include_images: zod.boolean().optional(),
            include_image_descriptions: zod.boolean().optional(),
            include_favicon: zod.boolean().optional(),
            include_domains: zod.array(zod.string().min(1).max(253)).max(50).optional(),
            exclude_domains: zod.array(zod.string().min(1).max(253)).max(50).optional(),
            include_domains_mode: zod.enum(["restrict", "prefer"]).optional(),
            country: zod.string().min(2).max(80).optional().describe("Boost country, e.g., 'saudi arabia'"),
            language: zod.string().min(2).max(20).optional(),
            filter_by_language: zod.boolean().optional(),
            auto_parameters: zod.boolean().optional(),
            exact_match: zod.boolean().optional(),
            include_usage: zod.boolean().optional().default(true),
            safe_search: zod.boolean().optional(),
            timeout: zod.number().min(1).max(60).optional().describe("Seconds, bounded"),
          }
        : {
            query: { type: "string", description: "Search query" },
            search_depth: { type: "string", enum: ["basic", "advanced", "fast", "ultra-fast"] },
            topic: { type: "string", enum: ["general", "news", "finance"] },
            max_results: { type: "integer", min: 1, max: 20 },
          },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_search",tavilySearch,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 2. tavily_extract
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_extract",
    {
      title: "Tavily Extract",
      description:
        "Extract 1-20 public https:// URLs (each validated for SSRF: no private/loopback, no credentials, no IP literals, no reserved DNS). Optional query reranking, extract_depth basic/advanced (1c vs 2c per 5 successes), format markdown/text. Partial results + failed_results preserved. Fixed origin https://api.tavily.com/extract. Requires owner context.",
      inputSchema: useZod
        ? {
            fresh: zod.boolean().optional().describe("Bypass cached results"),
            urls: zod.union([zod.string().url(), zod.array(zod.string().url()).min(1).max(20)]).describe("1-20 public https:// URLs; any invalid fails closed"),
            query: zod.string().min(1).max(4000).optional(),
            chunks_per_source: zod.number().int().min(1).max(5).optional().default(3),
            extract_depth: zod.enum(["basic", "advanced"]).optional().default("basic"),
            include_images: zod.boolean().optional(),
            include_favicon: zod.boolean().optional(),
            format: zod.enum(["markdown", "text"]).optional().default("markdown"),
            timeout: zod.number().min(1).max(60).optional(),
            include_usage: zod.boolean().optional().default(true),
          }
        : {
            urls: { type: "string or array", description: "1-20 URLs" },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_extract",tavilyExtract,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 3. tavily_map
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_map",
    {
      title: "Tavily Map",
      description:
        "Tavily Map — graph traversal to generate site maps. 1c per 10 pages, 2c per 10 with instructions. Bounded: limit 1..100, max_depth 1..5 (default 1, recommended ≤3), max_breadth 1..500, regex path/domain filters. SSRF-validated URL. No internal credit-balance restrictions; Tavily provider limits still apply. https://api.tavily.com/map",
      inputSchema: useZod
        ? {
            url: zod.string().url().describe("Root https:// URL to map (SSRF-checked)"),
            instructions: zod.string().min(1).max(4000).optional().describe("Natural language instructions; when set cost 2c/10 pages"),
            max_depth: zod.number().int().min(1).max(5).optional().default(1),
            max_breadth: zod.number().int().min(1).max(500).optional(),
            limit: zod.number().int().min(1).max(100).optional().default(50),
            select_paths: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            select_domains: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            exclude_paths: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            exclude_domains: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            allow_external: zod.boolean().optional(),
            timeout: zod.number().min(10).max(150).optional(),
            include_usage: zod.boolean().optional().default(true),
          }
        : {
            url: { type: "string", description: "Root URL" },
            limit: { type: "integer", min: 1, max: 100 },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_map",tavilyMap,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 4. tavily_crawl
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_crawl",
    {
      title: "Tavily Crawl",
      description:
        "Tavily Crawl — map + extract with intelligent discovery. Cost = map + extract. Bounded depth/limit, regex selectors, instructions. Choose extract_depth basic/advanced, format markdown/text. SSRF-checked. No internal credit-balance restrictions; Tavily provider limits still apply. https://api.tavily.com/crawl",
      inputSchema: useZod
        ? {
            url: zod.string().url(),
            instructions: zod.string().min(1).max(4000).optional(),
            chunks_per_source: zod.number().int().min(1).max(5).optional(),
            max_depth: zod.number().int().min(1).max(5).optional().default(1),
            max_breadth: zod.number().int().min(1).max(500).optional(),
            limit: zod.number().int().min(1).max(100).optional().default(50),
            select_paths: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            select_domains: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            exclude_paths: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            exclude_domains: zod.array(zod.string().min(1).max(500)).max(20).optional(),
            allow_external: zod.boolean().optional(),
            include_images: zod.boolean().optional(),
            extract_depth: zod.enum(["basic", "advanced"]).optional().default("basic"),
            format: zod.enum(["markdown", "text"]).optional().default("markdown"),
            include_favicon: zod.boolean().optional(),
            timeout: zod.number().min(10).max(150).optional(),
            include_usage: zod.boolean().optional().default(true),
          }
        : {
            url: { type: "string" },
            limit: { type: "integer", min: 1, max: 100 },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_crawl",tavilyCrawl,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 5. tavily_research (async launch)
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_research",
    {
      title: "Tavily Research (async launch)",
      description:
        "Launch Tavily Research task (async). Returns pending request_id; poll via tavily_research_status. Models: mini (4-110c) target-efficient, pro (15-250c) comprehensive, auto. Supports domain include/exclude (max 20 each), output_length short/standard/long, citation_format numbered/mla/apa/chicago, output_schema, and optional files (.txt/.md/.json ≤5, ≤80k words total, base64). No auto-retry, no fanout. https://api.tavily.com/research — note: research POST is async pending, GET retrieves.",
      inputSchema: useZod
        ? {
            input: zod.string().min(1).max(12000).describe("Research task/question (≤12000 chars)"),
            model: zod.enum(["mini", "pro", "auto"]).optional().default("auto"),
            citation_format: zod.enum(["numbered", "mla", "apa", "chicago"]).optional(),
            include_domains: zod.array(zod.string().min(1).max(253)).max(20).optional(),
            exclude_domains: zod.array(zod.string().min(1).max(253)).max(20).optional(),
            output_length: zod.enum(["short", "standard", "long"]).optional(),
            output_schema: zod.object({ properties: zod.record(zod.any()), required: zod.array(zod.string()).optional() }).passthrough().optional(),
            files: zod.array(zod.object({ name: zod.string().min(1).max(200), data: zod.string().min(1).max(20000), type: zod.enum(["base64"]).optional().default("base64") })).max(5).optional().describe("Combined MCP request limit 32 KiB; bounded files only: .txt/.md/.json, base64, ≤80k words total"),
          }
        : {
            input: { type: "string" },
            model: { type: "string", enum: ["mini", "pro", "auto"] },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_research",tavilyResearch,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 6. tavily_research_status (GET strict request-id)
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_research_status",
    {
      title: "Tavily Research Status",
      description:
        "GET https://api.tavily.com/research/{request_id} — strict request_id validation, no polling loop in single call. Returns 202 pending/in_progress or 200 completed/failed. Use include_usage for credits. One call per tool invocation; caller controls polling frequency externally. Preserves request_id/status even when truncated.",
      inputSchema: useZod
        ? {
            request_id: zod.string().min(20).max(100).regex(/^[a-f0-9\-]+$/i).describe("Research request_id (UUID) from tavily_research"),
            include_usage: zod.boolean().optional().default(true),
          }
        : {
            request_id: { type: "string" },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_research_status",tavilyResearchStatus,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 7. tavily_usage (GET account+key plan/limits safely)
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_usage",
    {
      title: "Tavily Usage",
      description:
        "GET https://api.tavily.com/usage — account + key plan/limits, per-endpoint usage. Provider rate limits apply; successful usage reads may be cached. No secrets in output; returns sanitized plan/limit counters. Informational only: no internal credit limit blocks any Tavily tool. Provider errors are reported on the current request; no credit preflight or local usage ceiling.",
      inputSchema: useZod
        ? {
            fresh: zod.boolean().optional().describe("Bypass cached results"),
            project_id: zod.string().min(1).max(200).optional().describe("Optional X-Project-ID header to scope query"),
          }
        : {
            project_id: { type: "string", optional: true },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_usage",tavilyUsage,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 8. tavily_logs (POST filtered logs bounded)
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_logs",
    {
      title: "Tavily Logs",
      description:
        "POST https://api.tavily.com/logs — filtered usage logs (availability depends on Tavily account capabilities; confirmed working on the owner's Researcher plan). Bounded limit 1..100 (API allows 10000 but we cap for MCP). Never includes request/response bodies. Fields: timestamp, endpoint, depth/model, response_time, credits, masked api_key ****abcd, request_id. Filter by dates, endpoints, project_id, filter_by_api_key.",
      inputSchema: useZod
        ? {
            limit: zod.number().int().min(1).max(100).optional().default(10),
            start_date: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            end_date: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            endpoints: zod.array(zod.enum(["search", "extract", "map", "crawl", "research"])).max(5).optional(),
            project_id: zod.string().min(1).max(200).optional(),
            filter_by_api_key: zod.boolean().optional(),
          }
        : {
            limit: { type: "integer", min: 1, max: 100 },
          },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_logs",tavilyLogs,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 9. tavily_feedback (POST with request_id, score & optional comment)
  // -------------------------------------------------------------------------
  server.registerTool(
    "tavily_feedback",
    {
      title: "Tavily Feedback",
      description:
        "POST https://api.tavily.com/feedback — submit relevance feedback for a search/research request. Requires request_id or session_id (200 chars), scores, comment. Free, does not consume credits. Beta — best-effort. Marked non-readonly (mutates feedback store).",
      inputSchema: useZod
        ? {
            request_id: zod.string().min(1).max(200).optional(),
            session_id: zod.string().min(1).max(200).optional(),
            agent_score: zod.union([zod.number(), zod.string().max(64)]).optional(),
            human_score: zod.union([zod.number(), zod.string().max(64)]).optional(),
            comment: zod.string().max(10000).optional(),
            extra_scores: zod.array(zod.object({ label: zod.string().max(64), value: zod.union([zod.number(), zod.string().max(64)]) })).max(50).optional(),
            used_ids: zod.array(zod.string().max(200)).max(100).optional(),
            used_urls: zod.array(zod.string().max(2000)).max(100).optional(),
            response_delivered: zod.string().max(50000).optional(),
          }
        : {
            request_id: { type: "string" },
            comment: { type: "string" },
          },
      annotations: {
        readOnlyHint: false, // non-readonly per task: feedback mutates
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await invoke("tavily_feedback",tavilyFeedback,args);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  return server;
}
