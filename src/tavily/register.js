import {TOOL_OUTPUT_SCHEMAS} from '../output-schema.js';
import {MAX_RESEARCH_FILE_COUNT,MAX_RESEARCH_BASE64_CHARS,RESEARCH_ATTACHMENT_DESCRIPTION} from "./attachments.js";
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
    structuredContent: { error: sanitized, code:error?.code||"TAVILY_FAILED", ...(Number.isInteger(error?.status)?{tavily_http_status:error.status}:{}),...(error?.retryAfter?{retry_after:String(error.retryAfter).slice(0,100)}:{}) },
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
  if(typeof execute!=="function")throw new Error("Tavily registration requires an execution boundary.");
  // ctx is the MCP handler context: its request signal cancels the call (src/server.js).
  const invoke = (name,fn,args,ctx) => execute(name,args,()=>fn(env,args),ctx);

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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_search,
      title: "Tavily Search",
      description:
        "Live web search with general/news/finance topics, depth, country, dates, domains, language, optional answer, raw text and images. Use freely as needed; select advanced search when research warrants it. Fresh=true bypasses cache.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_search",tavilySearch,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_extract,
      title: "Tavily Extract",
      description:
        "Extract readable content from 1-20 public HTTPS URLs with optional query relevance, depth and markdown/text format. Preserves partial results and failed URLs. Use for comprehensive source retrieval; fresh=true bypasses cache.",
      inputSchema: useZod
        ? {
            fresh: zod.boolean().optional().describe("Bypass cached results"),
            urls: zod.union([zod.string().url(), zod.array(zod.string().url()).min(1).max(20)]).describe("1-20 public https:// URLs; any invalid fails closed"),
            query: zod.string().min(1).max(4000).optional(),
            chunks_per_source: zod.number().int().min(1).max(5).optional().describe("Requires query; defaults to 3 when a query is supplied"),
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_extract",tavilyExtract,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_map,
      title: "Tavily Map",
      description:
        "Discover public website URLs via structured traversal with depth, breadth, path/domain filters and optional instructions. Use to locate documentation, category pages or related sources. Provider timeout can be specified.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_map",tavilyMap,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_crawl,
      title: "Tavily Crawl",
      description:
        "Discover and extract public website content in one operation with depth, page limits, domain/path filters, instructions and extraction format. Use for comprehensive site research; provider timeout can be specified.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_crawl",tavilyCrawl,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_research,
      title: "Tavily Research (async launch)",
      description:
        "Start asynchronous Tavily Research using mini, pro or auto models. Supports domain filters, citation formats, structured output and optional .txt/.md/.json attachments (20,000 Base64 characters combined; total request 32 KiB). Save request_id and use tavily_research_status; do not blindly retry ambiguous launches.",
      inputSchema: useZod
        ? {
            input: zod.string().min(1).max(12000).describe("Research task/question (≤12000 chars)"),
            model: zod.enum(["mini", "pro", "auto"]).optional().default("auto"),
            citation_format: zod.enum(["numbered", "mla", "apa", "chicago"]).optional(),
            include_domains: zod.array(zod.string().min(1).max(253)).max(20).optional(),
            exclude_domains: zod.array(zod.string().min(1).max(253)).max(20).optional(),
            output_length: zod.enum(["short", "standard", "long"]).optional(),
            output_schema: zod.object({ properties: zod.record(zod.any()), required: zod.array(zod.string()).optional() }).passthrough().optional(),
            files: zod.array(zod.object({ name: zod.string().min(1).max(200), data: zod.string().min(1).max(MAX_RESEARCH_BASE64_CHARS), type: zod.enum(["base64"]).optional().default("base64") })).max(MAX_RESEARCH_FILE_COUNT).optional().describe(RESEARCH_ATTACHMENT_DESCRIPTION),
          }
        : {
            input: { type: "string" },
            model: { type: "string", enum: ["mini", "pro", "auto"] },
          },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_research",tavilyResearch,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_research_status,
      title: "Tavily Research Status",
      description:
        "Retrieve the current status and results of a Tavily Research task by request_id. Poll appropriately until completed or failed; preserves request ID, citations and status. Use for finishing previously launched research.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_research_status",tavilyResearchStatus,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_usage,
      title: "Tavily Usage",
      description:
        "Inspect provider-reported account/key usage and plan metadata on demand. Informational only, never a prerequisite to use other tools. No local credit or cumulative usage ceiling; fresh=true bypasses cache.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_usage",tavilyUsage,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_logs,
      title: "Tavily Logs",
      description:
        "Retrieve provider request metadata filtered by dates, endpoint, project or key, up to 100 entries. Useful for diagnostics and verifying execution; no raw request/response bodies or full API keys.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_logs",tavilyLogs,args,ctx);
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
      outputSchema:TOOL_OUTPUT_SCHEMAS.tavily_feedback,
      title: "Tavily Feedback",
      description:
        "Submit explicit user-authorized relevance feedback for a Tavily search or research request/session. This changes the provider feedback store; do not send speculative or duplicate feedback.",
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
    async (args, ctx) => {
      try {
        const result = await invoke("tavily_feedback",tavilyFeedback,args,ctx);
        return jsonResult(result);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  return server;
}
