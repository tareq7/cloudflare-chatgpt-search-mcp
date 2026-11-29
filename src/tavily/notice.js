/*
 * Non-blocking shared Tavily credit notices.
 * Persistence: existing OWNER-PROTECTED OAUTH_KV binding. No credential data
 * is written; alert records include only status, message and a timestamp.
 * Unlike MCP notifications, tool-result text is visible to any conversation
 * that actually invokes this MCP. There is no out-of-band push capability.
 */
const KEY = "mcp:tavily:credit-alert:v1";
const TTL_SECONDS = 7 * 86400;
const SPEND_TOOLS = new Set(["tavily_search", "tavily_extract", "tavily_map", "tavily_crawl", "tavily_research"]);

export function quotaWarning(status) {
  if (status === 432) return {
    code: "TAVILY_CREDITS_EXHAUSTED",
    message: "⚠️ Tavily refused a request (HTTP 432): plan or API-key credit limit reached. The MCP will not block further attempts, but Tavily may reject them until credits become available. Check Tavily billing/usage; add-on credit status is not available from the Usage API.",
    source: "Tavily HTTP response",
  };
  if (status === 433) return {
    code: "TAVILY_PAYGO_LIMIT_REACHED",
    message: "⚠️ Tavily refused a request (HTTP 433): its pay-as-you-go limit was reached. No billing setting was changed by this MCP. Inspect the Tavily dashboard; further attempts remain permitted by the MCP.",
    source: "Tavily HTTP response",
  };
  return null;
}

export function monthlyNotice(value) {
  const a = value && value.account;
  if (!a || !Number.isFinite(a.plan_limit) || !Number.isFinite(a.plan_usage) || a.plan_limit <= 0) return null;
  if (a.plan_usage < a.plan_limit) return null;
  return {
    code: "TAVILY_MONTHLY_PLAN_EXHAUSTED",
    message: "⚠️ Tavily monthly plan allotment is fully used (" + a.plan_usage + "/" + a.plan_limit + "). Additional promotional credits might remain available. This MCP will not restrict requests, and the Usage API does not confirm the add-on balance.",
    source: "Tavily Usage API",
  };
}

export function addNoticeToResult(original, warning) {
  if (!warning || !original || typeof original !== "object") return original;
  const clean = {
    code: String(warning.code || "TAVILY_CREDIT_NOTICE").slice(0, 70),
    message: String(warning.message || "").slice(0, 560),
    source: String(warning.source || "Tavily").slice(0, 80),
  };
  const result = { ...original };
  const oldContent = Array.isArray(original.content) ? original.content : [];
  result.content = [...oldContent, { type: "text", text: clean.message }];
  if (original.structuredContent && typeof original.structuredContent === "object" && !Array.isArray(original.structuredContent)) {
    result.structuredContent = { ...original.structuredContent, tavily_credit_warning: clean };
  }
  return result;
}

// Called before existing AND Tavily tools are registered. All tool outputs,
// regardless of which conversation invokes them, include a shared warning
// when Tavily has previously reported exhausted credits. Storage/usage checks
// must NEVER prevent an otherwise valid tool call or its response.
export function installTavilyCreditNotices(server, env) {
  if (!server || typeof server.registerTool !== "function") throw new Error("Invalid MCP server");
  const register = server.registerTool.bind(server);
  server.registerTool = (name, spec, handler) => register(name, spec, async (...args) => {
    const result = await handler(...args);
    const status = result && result.structuredContent && result.structuredContent.tavily_http_status;
    const currentWarning = quotaWarning(status);
    if (currentWarning && env && env.OAUTH_KV) {
      try {
        await env.OAUTH_KV.put(KEY, JSON.stringify({ ...currentWarning, observed_at: Date.now() }), { expirationTtl: TTL_SECONDS });
      } catch { /* never block tools on monitoring storage */ }
    }
    // A successful credit-spending call proves that a prior rejection
    // is no longer a general account-wide obstacle. Do not clear on GET
    // research status or feedback: those may work with zero credits.
    if (!result?.isError && !["hit","coalesced"].includes(result?.structuredContent?.cache?.status) && SPEND_TOOLS.has(name) && env?.OAUTH_KV) {
      try { await env.OAUTH_KV.delete(KEY); } catch {}
    }
    let savedWarning = null;
    if (!currentWarning && env?.OAUTH_KV) {
      try {
        const raw = await env.OAUTH_KV.get(KEY, "json");
        if (raw && (raw.code === "TAVILY_CREDITS_EXHAUSTED" || raw.code === "TAVILY_PAYGO_LIMIT_REACHED")) savedWarning = raw;
      } catch { /* no blocking on KV outages */ }
    }
    const usageWarning = name === "tavily_usage" && !result?.isError ? monthlyNotice(result.structuredContent) : null;
    return addNoticeToResult(result, currentWarning || savedWarning || usageWarning);
  });
  return server;
}
