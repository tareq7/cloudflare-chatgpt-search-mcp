/**
 * Tavily API client — isolated, security-hardened, owner-only.
 *
 * This file MUST NOT be imported by the historical unauthenticated src/index.js.
 * It is designed to be called only from owner-authenticated live code that has
 * proven the caller identity (OAuth, allowlist, etc.) before exposing MCP tools.
 *
 * Endpoints implemented (2026-11-02 verified):
 *   POST https://api.tavily.com/search
 *   POST https://api.tavily.com/extract
 *   POST https://api.tavily.com/map
 *   POST https://api.tavily.com/crawl
 *   POST https://api.tavily.com/research  (async, returns pending + request_id)
 *   GET  https://api.tavily.com/research/{request_id}
 *   GET  https://api.tavily.com/usage   (10 req / 10 min)
 *   POST https://api.tavily.com/logs
 *   POST https://api.tavily.com/feedback
 *
 * Key handling: Bearer header only from env.TAVILY_API_KEY. Never in URL, logs,
 * git, or test output. Fail-closed if missing.
 *
 * Pricing reference (docs.tavily.com/documentation/api-credits):
 *   Search basic/fast/ultra-fast 1c, advanced 2c.
 *   Extract basic 1c per 5 successes, advanced 2c per 5.
 *   Map 1c per 10 pages, 2c per 10 with instructions.
 *   Crawl = map + extract.
 *   Research mini 4-110c, pro 15-250c.
 *
 * Rate limits (docs.tavily.com/documentation/rate-limits):
 *   Dev 100/min, Prod 1000/min; crawl 100/min, research create 20/min, usage 10/10min.
 *
 * Security: SSRF checks for extract/map/crawl inputs; fixed origin; bounded
 * timeouts; 128 KiB output truncation preserving JSON validity.
 */

export const TAVILY_ORIGIN = "https://api.tavily.com";
export const TAVILY_API_BASE = TAVILY_ORIGIN;
export const MAX_OUTPUT_BYTES = 128 * 1024; // 131072
export const MAX_FETCH_BYTES = 2_000_000;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_RESEARCH_INPUT_CHARS = 12_000;
export const MAX_SEARCH_RESULTS = 20;
export const MAX_EXTRACT_URLS = 20;
export const MAX_MAP_CRAWL_LIMIT = 100;
export const MAX_DEPTH = 5;
export const DEFAULT_DEPTH = 1;
export const MAX_BREADTH = 500;
export const RESEARCH_MODELS = ["mini", "pro", "auto"];
export const SEARCH_DEPTHS = ["basic", "advanced", "fast", "ultra-fast"];
export const SEARCH_TOPICS = ["general", "news", "finance"];
export const EXTRACT_DEPTHS = ["basic", "advanced"];
export const CRAWL_FORMATS = ["markdown", "text"];
export const CITATION_FORMATS = ["numbered", "mla", "apa", "chicago"];
export const OUTPUT_LENGTHS = ["short", "standard", "long"];
export const LOG_ENDPOINTS = ["search", "extract", "map", "crawl", "research"];

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function getApiKey(env) {
  const key = env?.TAVILY_API_KEY;
  if (!key || typeof key !== "string" || !key.trim()) {
    throw new Error(
      "Tavily API key not configured. Set TAVILY_API_KEY as a Worker secret; request blocked without credentials."
    );
  }
  return key.trim();
}

function buildHeaders(env) {
  const key = getApiKey(env);
  // Never accept user-supplied Authorization; fixed origin; strict JSON.
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// SSRF / URL validation -----------------------------------------------------

const RESERVED_TLDS = new Set([
  "test",
  "example",
  "invalid",
  "localhost",
]);
const RESERVED_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".home",
  ".corp",
  ".localdomain",
  ".intranet",
];

function isIPv4Literal(host) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
}

function isPrivateIPv4(host) {
  const parts = host.split(".").map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isReservedHostname(hostname) {
  const h = hostname.toLowerCase();
  if (!h) return true;
  if (h === "localhost" || h === "metadata" || h === "metadata.google.internal") return true;
  if (h.endsWith(".metadata.google.internal")) return true;
  if (h.includes(":")) return true; // IPv6 literal incl. bracketed handled via URL.hostname
  if (isIPv4Literal(h)) return true; // per task: reject IP literals for extract/map/crawl
  const dot = h.lastIndexOf(".");
  if (dot !== -1) {
    const tld = h.slice(dot + 1);
    if (RESERVED_TLDS.has(tld)) return true;
  }
  for (const s of RESERVED_SUFFIXES) {
    if (h.endsWith(s)) return true;
  }
  // cloud metadata & link-local
  if (h === "::1" || h === "0.0.0.0") return true;
  return false;
}

function isForbiddenHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isReservedHostname(h)) return true;
  if (isIPv4Literal(h) && isPrivateIPv4(h)) return true;
  // also block private ranges that accidentally look like non-IP literals? handled above
  if (isIPv4Literal(h)) return true; // task: reject all IP literals for those endpoints
  if (h.includes(":")) return true; // IPv6
  return false;
}

/**
 * Validate a single public HTTPS URL for SSRF-sensitive endpoints.
 * Rejects:
 *  - non-https
 *  - URL with embedded credentials (username/password)
 *  - private/loopback/link-local/metadata hosts
 *  - reserved/internal DNS names
 *  - IP literals (all, per task for extract/map/crawl)
 */
export function validatePublicHttpsUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new Error(`Invalid URL: ${String(raw).slice(0, 120)}`);
  }
  if (u.protocol !== "https:") {
    throw new Error(`Only https:// URLs are allowed: ${u.protocol}//${u.hostname}`);
  }
  if (u.username || u.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const hostname = u.hostname.toLowerCase();
  if (!hostname || !hostname.includes(".")) {
    // allow punycode etc but require dot for public
    throw new Error(`URL hostname must be a public DNS name: ${hostname || "(empty)"}`);
  }
  if (isForbiddenHost(hostname)) {
    throw new Error(
      `Blocked private/reserved/internal host: ${hostname}. Use a public https:// DNS name.`
    );
  }
  // Additional check: hostname with port? Allow default 443 only; non-standard ports often internal
  if (u.port && u.port !== "443" && u.port !== "") {
    // Not strictly blocked per docs, but conservative: allow but note; we allow 443 only for safety
    // However Tavily itself may need to fetch any port; we keep permissive but bounded.
    // For now, reject non-443 explicit ports to avoid internal service probing.
    throw new Error(`Explicit non-443 ports are not allowed: ${u.hostname}:${u.port}`);
  }
  if (u.search && u.search.length > 4000) {
    throw new Error("URL query string too long.");
  }
  return u.toString();
}

export function validatePublicHttpsUrlList(urls) {
  const list = Array.isArray(urls) ? urls : [urls];
  if (!list.length) throw new Error("URL list must contain at least one URL.");
  if (list.length > MAX_EXTRACT_URLS) {
    throw new Error(`URL list exceeds maximum of ${MAX_EXTRACT_URLS} URLs.`);
  }
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error("Each URL must be a non-empty string.");
    }
    out.push(validatePublicHttpsUrl(raw.trim()));
  }
  // Fail closed if any invalid: we already throw on first invalid, no partial.
  return out;
}

// Error sanitization --------------------------------------------------------

const STATUS_MESSAGES = {
  400: "Bad request — check parameters (400).",
  401: "Unauthorized — Tavily API key missing or invalid (401). Verify TAVILY_API_KEY secret.",
  403: "Forbidden — URL or feature not available for this key/plan (403).",
  404: "Not found — research task not found (404). Verify request_id.",
  413: "Payload too large — request body exceeds 256 KiB (413). Reduce input size.",
  422: "Validation failed — check field formats (422).",
  429: "Rate limited — too many requests (429). Retry after the Retry-After header.",
  432: "Plan limit exceeded — key or plan usage cap reached (432). Check usage and plan limits.",
  433: "Tavily pay-as-you-go limit reached (433); check the Tavily account dashboard. This MCP does not enable paid billing.",
  434: "Flex tier capacity exceeded — live fetch temporarily unavailable (434). Omit max_age_hours or retry shortly.",
  500: "Tavily internal error (500). Try again or contact support with request_id.",
  502: "Bad gateway (502).",
  503: "Service unavailable (503).",
  504: "Gateway timeout (504).",
};

function extractTavilyDetail(bodyText) {
  // Try to parse Tavily error detail without leaking secrets.
  try {
    const obj = JSON.parse(bodyText);
    const detail = obj?.detail;
    if (typeof detail === "string") return detail.slice(0, 600);
    if (detail?.error && typeof detail.error === "string") return String(detail.error).slice(0, 600);
    if (Array.isArray(detail) && detail[0]?.msg) {
      return detail.map((d) => `${(d.loc || []).join(".")}: ${d.msg}`).join("; ").slice(0, 800);
    }
    if (obj?.error && typeof obj.error === "string") return obj.error.slice(0, 600);
  } catch {}
  return "";
}

function sanitizedHttpError(status, bodyText, retryAfter) {
  const base = STATUS_MESSAGES[status] || `Tavily request failed (HTTP ${status}).`;
  const detail = extractTavilyDetail(bodyText);
  const retry = retryAfter ? ` Retry-After: ${retryAfter}s.` : "";
  // Never include Authorization header, key, or raw URL secrets in message.
  const msg = detail ? `${base} Detail: ${detail}${retry}` : `${base}${retry}`;
  const err = new Error(msg);
  err.status = status;
  if (retryAfter) err.retryAfter = retryAfter;
  return err;
}

// Cloudflare Workers does not support RequestInit.redirect="error".
 // Manual mode must be used so Authorization is NEVER forwarded to a
 // redirect destination. Do not expose the Location header in errors.
function rejectUpstreamRedirect(response) {
  if (response.status >= 300 && response.status < 400) {
    const err = new Error("Tavily upstream redirect rejected (HTTP " + response.status + "); no credentials forwarded.");
    err.code = "UPSTREAM_REDIRECT_REJECTED";
    // No response headers or redirect URL included.
    throw err;
  }
}

// Fetch with bounds ---------------------------------------------------------

async function readBodyLimited(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Tavily response exceeded ${maxBytes} bytes (content-length ${declared}).`);
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    const len = new TextEncoder().encode(text).byteLength;
    if (len > maxBytes) throw new Error(`Tavily response exceeded ${maxBytes} bytes.`);
    return text;
  }
  const reader = response.body.getReader();
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Tavily response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    combined.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(combined);
}

async function tavilyFetch(env, path, { method = "POST", body, timeoutMs = DEFAULT_TIMEOUT_MS, queryString = "" } = {}) {
  if (!path.startsWith("/")) throw new Error("Internal: path must start with /");
  if (path.includes("://") || path.includes("@")) throw new Error("Internal: invalid path");
  const url = `${TAVILY_API_BASE}${path}${queryString}`;
  // Enforce fixed origin: never allow caller to override host/auth.
  if (!url.startsWith(TAVILY_ORIGIN + "/")) throw new Error("Internal: bad Tavily origin");

  const headers = buildHeaders(env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: controller.signal,
    });

    rejectUpstreamRedirect(response);
    // Read body bounded, including error bodies, but never log headers with secrets.
    const retryAfter = response.headers.get("retry-after");
    const retrySecs = retryAfter ? Number(retryAfter) : undefined;
    const bodyText = await readBodyLimited(response, MAX_FETCH_BYTES);

    if (!response.ok) {
      throw sanitizedHttpError(response.status, bodyText, Number.isFinite(retrySecs) ? retrySecs : undefined);
    }

    let json;
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new Error("Tavily returned non-JSON response.");
    }
    return json;
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      throw new Error(`Tavily request timed out after ${timeoutMs} ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Output truncation ---------------------------------------------------------

/**
 * Truncate output to 128 KiB while preserving JSON validity and critical
 * fields (request_id, status, response_time, usage, etc.).
 * Strategy: stringify, if over budget, truncate longest string fields.
 */
/**
 * Compact a large Tavily response without discarding search hits or sources.
 *
 * Priorities: identifiers, usage and status, compact results with titles/URLs,
 * cited source URLs and citations, then excerpts. Never rewrite URLs. The
 * supplied maxBytes applies to the *serialized structured response*; the MCP
 * wrapper produces the same compact value as text and structuredContent.
 */
export function truncateOutput(value, maxBytes = MAX_OUTPUT_BYTES) {
  const encoder = new TextEncoder();
  const size = (obj) => encoder.encode(JSON.stringify(obj)).byteLength;
  const originalJson = JSON.stringify(value);
  if (encoder.encode(originalJson).byteLength <= maxBytes) return value;

  const root = JSON.parse(originalJson);
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const primary = new Set(["request_id", "requestId", "status", "usage", "response_time", "query", "base_url", "model", "created_at", "updated_at", "completed_at", "error", "total_count"]);
  const sourceArrays = new Set(["citations", "sources", "references", "links", "results", "failed_results", "images"]);
  const textFields = new Set(["raw_content", "content", "snippet", "description", "text", "body", "markdown", "html", "answer", "response", "report", "output", "summary", "abstract"]);
  const urlKeys = new Set(["url", "href", "link", "source_url", "image_url", "favicon", "uri"]);
  const clip = (s, limit) => {
    if (s.length <= limit) return s;
    let start = s.slice(0, Math.max(0, limit - 23));
    // Do not split a UTF-16 surrogate pair.
    if (/[\uD800-\uDBFF]$/.test(start)) start = start.slice(0, -1);
    return start + " …[excerpt shortened]";
  };

  const originals = {};
  if (isObj(root)) {
    for (const k of Object.keys(root)) {
      if (Array.isArray(root[k])) originals[k] = root[k].length;
    }
  }

  const shorten = (item, key = "", depth = 0, inEntry = false) => {
    if (typeof item === "string") {
      if (urlKeys.has(key) || /^https?:\/\//i.test(item) && item.length < 4096) return item;
      if (key === "request_id" || key === "requestId" || key === "id" || key === "status") return item;
      if (key === "raw_content" || key === "html") return clip(item, inEntry ? 450 : 1000);
      if (["answer", "response", "report", "output"].includes(key)) return clip(item, inEntry ? 3000 : 16000);
      if (key === "content" || key === "text" || key === "markdown") return clip(item, inEntry ? 900 : 14000);
      if (key === "snippet" || key === "description" || key === "summary" || key === "abstract") return clip(item, inEntry ? 650 : 1200);
      if (key === "title" || key === "name") return clip(item, 450);
      // Citation text and unfamiliar fields may still contain useful context.
      return clip(item, 1400);
    }
    if (Array.isArray(item)) return item.map((v) => shorten(v, key, depth + 1, true));
    if (!isObj(item)) return item;
    const out = {};
    const hasShortContent = typeof item.content === "string" && item.content.length ||
      typeof item.snippet === "string" && item.snippet.length;
    for (const [k, v] of Object.entries(item)) {
      // Prefer the already-extracted snippet to repeated, very long raw HTML.
      if (k === "raw_content" && hasShortContent) continue;
      if (k === "base64" || k === "data_uri") continue;
      out[k] = shorten(v, k, depth + 1, inEntry || depth > 0);
    }
    return out;
  };

  let compact = shorten(root);
  // Explain the compaction without replacing the actual response content.
  if (!isObj(compact)) compact = { results: compact };
  compact.truncated = true;
  compact._note = "Content shortened to fit MCP output size; retained results, URLs and citations where space permits.";
  const summary = {};
  for (const [k, total] of Object.entries(originals)) {
    if (sourceArrays.has(k)) summary[k] = { total, returned: Array.isArray(compact[k]) ? compact[k].length : 0 };
  }
  if (Object.keys(summary).length) compact._output_summary = summary;

  const fields = [];
  const visit = (node, parent = null, key = null, depth = 0) => {
    if (depth > 24 || node == null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i], node, i, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string" && textFields.has(k) && !urlKeys.has(k)) {
        fields.push({ parent: node, key: k, length: v.length });
      } else if (v && typeof v === "object") visit(v, node, k, depth + 1);
    }
  };
  // Shrink the longest verbose fields first, without touching citation URLs.
  for (const threshold of [2000, 600, 180]) {
    if (size(compact) <= maxBytes) break;
    fields.length = 0;
    visit(compact);
    fields.sort((a, b) => b.length - a.length);
    // Compute exact JSON string-scalar byte savings; avoid re-encoding the
    // entire multi-megabyte response for every individual field.
    let currentBytes = size(compact);
    for (const field of fields) {
      if (currentBytes <= maxBytes) break;
      const str = field.parent[field.key];
      if (typeof str !== "string" || str.length <= threshold) continue;
      const next = clip(str, threshold);
      currentBytes -= encoder.encode(JSON.stringify(str)).byteLength -
        encoder.encode(JSON.stringify(next)).byteLength;
      field.parent[field.key] = next;
    }
  }

  // If record cardinality alone exceeds the budget, retain as many complete
  // compact entries as fit. Keep citations and result URLs; do not return only
  // a count/metadata object.
  const arrays = [];
  const gather = (obj, depth = 0) => {
    if (!isObj(obj) || depth > 3) return;
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v) && v.length) arrays.push({ parent: obj, key: k, value: v });
      else if (isObj(v)) gather(v, depth + 1);
    }
  };
  gather(compact);
  const dropPriority = {
    images: 0, follow_up_questions: 1, failed_results: 2,
    links: 3, references: 4, sources: 5, citations: 6, results: 7,
  };
  arrays.sort((a, b) => (dropPriority[a.key] ?? 4) - (dropPriority[b.key] ?? 4));
  // Retain the largest fitting prefix with logarithmic rather than O(n²)
  // repeated stringification: thousands of results are a valid API response.
  const keepPrefix = (entry, count, original) => {
    entry.value.splice(0, entry.value.length, ...original.slice(0, count));
    if (compact._output_summary && compact._output_summary[entry.key]) {
      compact._output_summary[entry.key].returned = count;
    }
  };
  for (const relaxed of [false, true]) {
    if (size(compact) <= maxBytes) break;
    for (const entry of arrays) {
      if (size(compact) <= maxBytes) break;
      if (!entry.value.length) continue;
      const original = entry.value.slice();
      const minimum = relaxed
        ? (["results", "citations", "sources", "references"].includes(entry.key) ? 1 : 0)
        : (entry.key === "results" ? Math.min(3, original.length)
          : ["citations", "sources", "references"].includes(entry.key) ? Math.min(3, original.length) : 0);
      if (original.length <= minimum) continue;
      keepPrefix(entry, minimum, original);
      if (size(compact) > maxBytes) continue;
      let low = minimum, high = original.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        keepPrefix(entry, mid, original);
        if (size(compact) <= maxBytes) low = mid;
        else high = mid - 1;
      }
      keepPrefix(entry, low, original);
    }
  }
  // Final fallback: remove verbose fields only, not preserved URLs/citations.
  if (size(compact) > maxBytes) {
    fields.length = 0;
    visit(compact);
    fields.sort((a, b) => b.length - a.length);
    for (const field of fields) {
      if (size(compact) <= maxBytes) break;
      if (typeof field.parent[field.key] === "string") delete field.parent[field.key];
    }
  }
  if (size(compact) > maxBytes) {
    // Pathological record sizes: choose first compact result/citation, not
    // metadata-only, and never emit invalid partial JSON.
    const fallback = {};
    for (const k of ["request_id", "status", "usage", "query", "response_time"]) {
      if (compact[k] !== undefined) fallback[k] = compact[k];
    }
    for (const k of ["results", "citations", "sources", "references"]) {
      if (!Array.isArray(compact[k]) || !compact[k].length) continue;
      const first = compact[k][0];
      fallback[k] = [isObj(first) ? Object.fromEntries(Object.entries(first).filter(([n]) => ["url","title","id","score","source","href","link","citation"].includes(n))) : first];
    }
    fallback.truncated = true;
    fallback._note = "Size limit reached; retained source identifiers where possible.";
    if (size(fallback) <= maxBytes) return fallback;
    // Extremely long single URL: a safe valid JSON envelope, not an invalid
    // sliced JSON string. A 40 KB URL cannot itself be faithfully included.
    return { truncated: true, _note: "Single source identifier exceeds output size.", request_id: compact.request_id };
  }
  return compact;
}

// Validation helpers ---------------------------------------------------------

function assertString(v, name, min = 1, max = 12000) {
  if (typeof v !== "string") throw new Error(`${name} must be a string.`);
  const s = v.trim();
  if (s.length < min) throw new Error(`${name} must be at least ${min} characters.`);
  if (s.length > max) throw new Error(`${name} must be at most ${max} characters.`);
  return s;
}

function assertInt(v, name, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be integer ${min}..${max}.`);
  return n;
}

function assertEnum(v, name, allowed) {
  if (!allowed.includes(v)) throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  return v;
}

function validateDateString(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Date must be YYYY-MM-DD: ${s}`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${s}`);
  return s;
}

function sanitizeDomainList(list, max = 20, name = "domains") {
  if (list == null) return undefined;
  if (!Array.isArray(list)) throw new Error(`${name} must be an array.`);
  if (list.length > max) throw new Error(`${name} exceeds max ${max} entries.`);
  const out = [];
  for (const d of list) {
    if (typeof d !== "string" || !d.trim()) throw new Error(`${name} entries must be non-empty strings.`);
    const s = d.trim().slice(0, 253);
    // Basic domain/host sanity; allow domains like sec.gov, not URLs
    if (s.includes("://") || s.includes("/")) throw new Error(`${name} entry must be a domain, not URL: ${s}`);
    out.push(s.toLowerCase());
  }
  return out;
}

function sanitizeRegexList(list, max = 20, name = "patterns") {
  if (list == null) return undefined;
  if (!Array.isArray(list)) throw new Error(`${name} must be an array of regex strings.`);
  if (list.length > max) throw new Error(`${name} exceeds max ${max}.`);
  const out = [];
  for (const p of list) {
    if (typeof p !== "string" || !p.trim()) throw new Error(`${name} entries must be non-empty strings.`);
    if (p.length > 500) throw new Error(`${name} pattern too long: ${p.slice(0, 60)}`);
    // Validate regex compiles
    try { new RegExp(p); } catch { throw new Error(`Invalid regex pattern: ${p}`); }
    out.push(p);
  }
  return out;
}

// Usage API convenience cache only; NOT a spend guard.
// The owner explicitly requested unrestricted credit consumption.
let cachedUsage = null;
let cachedUsageAt = 0;
const USAGE_CACHE_TTL_MS = 8 * 60_000;

export async function getUsageCached(env, opts = {}) {
  const now = Date.now();
  if (cachedUsage && now - cachedUsageAt < USAGE_CACHE_TTL_MS && !opts.force) {
    return cachedUsage;
  }
  const data = await tavilyUsage(env, {}, { timeoutMs: 8000 });
  cachedUsage = data;
  cachedUsageAt = now;
  return data;
}

export function clearUsageCacheForTests() {
  cachedUsage = null;
  cachedUsageAt = 0;
}

// All Tavily operations are allowed regardless of credit usage or usage API availability.
// Vendor-enforced rejection is still possible. No internal spending ceiling is applied.
async function creditGuardIfNeeded(_env, _operation) {
  return;
}

// ---------------------------------------------------------------------------
// Public API functions (called by register.js tools)
// ---------------------------------------------------------------------------

export async function tavilySearch(env, params = {}, opts = {}) {
  const query = assertString(params.query, "query", 1, MAX_RESEARCH_INPUT_CHARS);
  const search_depth = params.search_depth ? assertEnum(params.search_depth, "search_depth", SEARCH_DEPTHS) : undefined;
  const topic = params.topic ? assertEnum(params.topic, "topic", SEARCH_TOPICS) : undefined;
  const max_results = params.max_results != null ? assertInt(params.max_results, "max_results", 1, MAX_SEARCH_RESULTS) : undefined;
  const chunks_per_source = params.chunks_per_source != null ? assertInt(params.chunks_per_source, "chunks_per_source", 1, 3) : undefined;

  // Optional filters — only include if provided
  const body = {
    query,
    ...(search_depth ? { search_depth } : {}),
    ...(topic ? { topic } : {}),
    ...(max_results != null ? { max_results } : {}),
    ...(chunks_per_source != null ? { chunks_per_source } : {}),
    include_usage: params.include_usage !== false, // default true for metering
  };

  if (params.time_range != null) {
    assertEnum(params.time_range, "time_range", ["day", "week", "month", "year", "d", "w", "m", "y"]);
    body.time_range = params.time_range;
  }
  if (params.start_date) body.start_date = validateDateString(params.start_date);
  if (params.end_date) body.end_date = validateDateString(params.end_date);
  if (params.include_published_date != null) body.include_published_date = Boolean(params.include_published_date);
  if (params.filter_by_published_date != null) body.filter_by_published_date = Boolean(params.filter_by_published_date);
  if (params.max_age_hours != null) body.max_age_hours = assertInt(params.max_age_hours, "max_age_hours", -1, 720);
  if (params.include_answer != null) {
    const v = params.include_answer;
    if (typeof v === "boolean") body.include_answer = v;
    else if (["basic", "advanced"].includes(v)) body.include_answer = v;
    else throw new Error("include_answer must be boolean or 'basic'/'advanced'");
  }
  if (params.include_raw_content != null) {
    const v = params.include_raw_content;
    if (typeof v === "boolean") body.include_raw_content = v;
    else if (["markdown", "text"].includes(v)) body.include_raw_content = v;
    else throw new Error("include_raw_content must be boolean or 'markdown'/'text'");
  }
  if (params.include_images != null) body.include_images = Boolean(params.include_images);
  if (params.include_image_descriptions != null) body.include_image_descriptions = Boolean(params.include_image_descriptions);
  if (params.include_favicon != null) body.include_favicon = Boolean(params.include_favicon);
  if (params.include_domains) body.include_domains = sanitizeDomainList(params.include_domains, 50, "include_domains");
  if (params.exclude_domains) body.exclude_domains = sanitizeDomainList(params.exclude_domains, 50, "exclude_domains");
  if (params.include_domains_mode) {
    assertEnum(params.include_domains_mode, "include_domains_mode", ["restrict", "prefer"]);
    body.include_domains_mode = params.include_domains_mode;
  }
  if (params.country) {
    if (typeof params.country !== "string") throw new Error("country must be string");
    body.country = params.country.trim().toLowerCase().slice(0, 80);
  }
  if (params.language) {
    if (typeof params.language !== "string") throw new Error("language must be string");
    body.language = params.language.trim().slice(0, 20).toLowerCase();
  }
  if (params.filter_by_language != null) body.filter_by_language = Boolean(params.filter_by_language);
  if (params.auto_parameters != null) body.auto_parameters = Boolean(params.auto_parameters);
  if (params.exact_match != null) body.exact_match = Boolean(params.exact_match);
  if (params.safe_search != null) body.safe_search = Boolean(params.safe_search);
  if (params.include_usage != null) body.include_usage = Boolean(params.include_usage);

  const timeoutMs = params.timeout != null ? Math.min(60_000, Math.max(1000, Number(params.timeout) * 1000 || DEFAULT_TIMEOUT_MS)) : DEFAULT_TIMEOUT_MS;

  const res = await tavilyFetch(env, "/search", { method: "POST", body, timeoutMs, queryString: "" });
  // Preserve request_id, usage, answer, images etc.
  return truncateOutput(res);
}

export async function tavilyExtract(env, params = {}, opts = {}) {
  if (!params.urls) throw new Error("urls is required (1-20 public https:// URLs).");
  // Reject non-HTTPS/private etc; if any invalid, fail whole batch
  const urls = validatePublicHttpsUrlList(params.urls);

  const body = {
    urls: urls.length === 1 && typeof params.urls === "string" ? urls[0] : urls,
    include_usage: params.include_usage !== false,
  };
  if (params.query != null) body.query = assertString(params.query, "query", 1, 4000);
  if (params.chunks_per_source != null) body.chunks_per_source = assertInt(params.chunks_per_source, "chunks_per_source", 1, 5);
  if (params.extract_depth) {
    assertEnum(params.extract_depth, "extract_depth", EXTRACT_DEPTHS);
    body.extract_depth = params.extract_depth;
  }
  if (params.include_images != null) body.include_images = Boolean(params.include_images);
  if (params.include_favicon != null) body.include_favicon = Boolean(params.include_favicon);
  if (params.format) {
    assertEnum(params.format, "format", CRAWL_FORMATS);
    body.format = params.format;
  }
  if (params.timeout != null) body.timeout = Math.min(60, Math.max(1, Number(params.timeout) || 10));
  if (params.include_usage != null) body.include_usage = Boolean(params.include_usage);

  const timeoutMs = body.timeout ? body.timeout * 1000 + 5000 : 35_000;

  const res = await tavilyFetch(env, "/extract", { method: "POST", body, timeoutMs });
  // Partial successes: preserve both results and failed_results even on 200
  return truncateOutput(res);
}

export async function tavilyMap(env, params = {}, opts = {}) {
  if (!params.url) throw new Error("url is required (public https:// URL).");
  const url = validatePublicHttpsUrl(params.url);

  const body = {
    url,
    include_usage: params.include_usage !== false,
  };
  if (params.instructions != null) {
    body.instructions = assertString(params.instructions, "instructions", 1, 4000);
  }
  if (params.max_depth != null) body.max_depth = assertInt(params.max_depth, "max_depth", 1, MAX_DEPTH);
  else body.max_depth = DEFAULT_DEPTH;
  if (body.max_depth > 3 && env?.TAVILY_STRICT_DEPTH !== "1") {
    // Allow up to 5 but caller should be aware; we don't block, just pass.
  }
  if (params.max_breadth != null) body.max_breadth = assertInt(params.max_breadth, "max_breadth", 1, MAX_BREADTH);
  if (params.limit != null) body.limit = assertInt(params.limit, "limit", 1, MAX_MAP_CRAWL_LIMIT);
  if (params.select_paths) body.select_paths = sanitizeRegexList(params.select_paths, 20, "select_paths");
  if (params.select_domains) body.select_domains = sanitizeRegexList(params.select_domains, 20, "select_domains");
  if (params.exclude_paths) body.exclude_paths = sanitizeRegexList(params.exclude_paths, 20, "exclude_paths");
  if (params.exclude_domains) body.exclude_domains = sanitizeRegexList(params.exclude_domains, 20, "exclude_domains");
  if (params.allow_external != null) body.allow_external = Boolean(params.allow_external);
  if (params.timeout != null) body.timeout = Math.min(150, Math.max(10, Number(params.timeout) || 150));
  if (params.include_usage != null) body.include_usage = Boolean(params.include_usage);

  await creditGuardIfNeeded(env, "map");

  const timeoutMs = (body.timeout || 150) * 1000 + 5000;

  const res = await tavilyFetch(env, "/map", { method: "POST", body, timeoutMs });
  return truncateOutput(res);
}

export async function tavilyCrawl(env, params = {}, opts = {}) {
  if (!params.url) throw new Error("url is required (public https:// URL).");
  const url = validatePublicHttpsUrl(params.url);

  const body = {
    url,
    include_usage: params.include_usage !== false,
  };
  if (params.instructions != null) body.instructions = assertString(params.instructions, "instructions", 1, 4000);
  if (params.chunks_per_source != null) body.chunks_per_source = assertInt(params.chunks_per_source, "chunks_per_source", 1, 5);
  if (params.max_depth != null) body.max_depth = assertInt(params.max_depth, "max_depth", 1, MAX_DEPTH);
  else body.max_depth = DEFAULT_DEPTH;
  if (params.max_breadth != null) body.max_breadth = assertInt(params.max_breadth, "max_breadth", 1, MAX_BREADTH);
  if (params.limit != null) body.limit = assertInt(params.limit, "limit", 1, MAX_MAP_CRAWL_LIMIT);
  if (params.select_paths) body.select_paths = sanitizeRegexList(params.select_paths, 20, "select_paths");
  if (params.select_domains) body.select_domains = sanitizeRegexList(params.select_domains, 20, "select_domains");
  if (params.exclude_paths) body.exclude_paths = sanitizeRegexList(params.exclude_paths, 20, "exclude_paths");
  if (params.exclude_domains) body.exclude_domains = sanitizeRegexList(params.exclude_domains, 20, "exclude_domains");
  if (params.allow_external != null) body.allow_external = Boolean(params.allow_external);
  if (params.include_images != null) body.include_images = Boolean(params.include_images);
  if (params.extract_depth) {
    assertEnum(params.extract_depth, "extract_depth", EXTRACT_DEPTHS);
    body.extract_depth = params.extract_depth;
  }
  if (params.format) {
    assertEnum(params.format, "format", CRAWL_FORMATS);
    body.format = params.format;
  }
  if (params.include_favicon != null) body.include_favicon = Boolean(params.include_favicon);
  if (params.timeout != null) body.timeout = Math.min(150, Math.max(10, Number(params.timeout) || 150));
  if (params.include_usage != null) body.include_usage = Boolean(params.include_usage);

  await creditGuardIfNeeded(env, "crawl");

  const timeoutMs = (body.timeout || 150) * 1000 + 5000;
  const res = await tavilyFetch(env, "/crawl", { method: "POST", body, timeoutMs });
  return truncateOutput(res);
}

export async function tavilyResearch(env, params = {}, opts = {}) {
  const input = assertString(params.input, "input", 1, MAX_RESEARCH_INPUT_CHARS);
  const body = { input, stream: false };
  if (params.model) {
    assertEnum(params.model, "model", RESEARCH_MODELS);
    body.model = params.model;
  }
  if (params.stream === true) {
    throw new Error("Streaming research is not supported; use async pending + GET status.");
  }
  if (params.citation_format) {
    assertEnum(params.citation_format, "citation_format", CITATION_FORMATS);
    body.citation_format = params.citation_format;
  }
  if (params.include_domains) body.include_domains = sanitizeDomainList(params.include_domains, 20, "include_domains");
  if (params.exclude_domains) body.exclude_domains = sanitizeDomainList(params.exclude_domains, 20, "exclude_domains");
  if (params.output_length) {
    assertEnum(params.output_length, "output_length", OUTPUT_LENGTHS);
    body.output_length = params.output_length;
  }
  if (params.output_schema) {
    if (typeof params.output_schema !== "object" || !params.output_schema.properties) {
      throw new Error("output_schema must be an object with 'properties'.");
    }
    // Bounded: JSON stringified length < 8000
    const schemaStr = JSON.stringify(params.output_schema);
    if (schemaStr.length > 8000) throw new Error("output_schema too large.");
    body.output_schema = params.output_schema;
  }
  if (params.files) {
    if (!Array.isArray(params.files)) throw new Error("files must be an array.");
    if (params.files.length > 5) throw new Error("files max 5 entries.");
    const out = [];
    let totalWords = 0;
    for (const f of params.files) {
      if (!f || typeof f.name !== "string" || typeof f.data !== "string") {
        throw new Error("Each file must have {name, data} strings.");
      }
      if (!/\.(txt|md|json)$/i.test(f.name)) throw new Error(`Unsupported file type: ${f.name} (allowed .txt/.md/.json)`);
      if (f.name.length > 200) throw new Error("Filename too long.");
      // data is base64; check size: rough 80k words ~ 400k chars; we bound base64 length 600k
      if (f.data.length > 600_000) throw new Error(`File too large: ${f.name}`);
      // Estimate words: base64 length * 0.75 bytes / 5 chars per word; enforce per-file and combined 80k
      const estWords = Math.floor((f.data.length * 0.75) / 5);
      if (estWords > 80_000) throw new Error(`File exceeds 80,000 words limit: ${f.name}`);
      totalWords += estWords;
      if (totalWords > 80_000) throw new Error("Combined files exceed 80,000 words limit.");
      out.push({ name: f.name, data: f.data, type: "base64" });
    }
    body.files = out;
  }

  await creditGuardIfNeeded(env, "research");

  const res = await tavilyFetch(env, "/research", { method: "POST", body, timeoutMs: DEFAULT_TIMEOUT_MS });
  // Research POST returns 201 with request_id/status pending; NO auto-retry, no polling
  // Preserve request_id/status at all costs
  return truncateOutput(res);
}

export async function tavilyResearchStatus(env, params = {}, opts = {}) {
  if (!params.request_id) throw new Error("request_id is required.");
  const rid = String(params.request_id).trim();
  if (!/^[a-f0-9\-]{20,100}$/i.test(rid)) {
    throw new Error("Invalid request_id format.");
  }
  const qs = params.include_usage === false ? "" : "?include_usage=true";
  // Strict path: encode request_id but do not allow slashes
  if (rid.includes("/") || rid.includes("..")) throw new Error("Invalid request_id.");
  const res = await tavilyFetch(env, `/research/${encodeURIComponent(rid)}`, {
    method: "GET",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    queryString: qs,
  });
  return truncateOutput(res);
}

export async function tavilyUsage(env, params = {}, opts = {}) {
  // GET /usage, optional X-Project-ID header
  const headers = buildHeaders(env);
  if (params.project_id) {
    if (typeof params.project_id !== "string" || !params.project_id.trim()) {
      throw new Error("project_id must be a non-empty string.");
    }
    headers["X-Project-ID"] = params.project_id.trim().slice(0, 200);
  }
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs || 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${TAVILY_API_BASE}/usage`;
    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    rejectUpstreamRedirect(response);
    const bodyText = await readBodyLimited(response, MAX_FETCH_BYTES);
    if (!response.ok) {
      throw sanitizedHttpError(response.status, bodyText, response.headers.get("retry-after") ? Number(response.headers.get("retry-after")) : undefined);
    }
    let json;
    try { json = JSON.parse(bodyText); } catch { throw new Error("Usage returned non-JSON."); }
    // Safely return account+key plan/limits; never log raw key.
    return truncateOutput(json);
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) throw new Error(`Usage request timed out after ${timeoutMs} ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function tavilyLogs(env, params = {}, opts = {}) {
  const body = {};
  if (params.limit != null) body.limit = assertInt(params.limit, "limit", 1, 100); // bounded to 100 for MCP (API allows 10000)
  if (params.start_date) body.start_date = validateDateString(params.start_date);
  if (params.end_date) body.end_date = validateDateString(params.end_date);
  if (params.endpoints) {
    if (!Array.isArray(params.endpoints)) throw new Error("endpoints must be array.");
    for (const e of params.endpoints) assertEnum(e, "endpoint", LOG_ENDPOINTS);
    body.endpoints = params.endpoints;
  }
  if (params.project_id) {
    if (typeof params.project_id !== "string") throw new Error("project_id must be string");
    body.project_id = params.project_id.trim().slice(0, 200);
  }
  if (params.filter_by_api_key != null) body.filter_by_api_key = Boolean(params.filter_by_api_key);

  // Bounded: avoid large log dumps
  const res = await tavilyFetch(env, "/logs", { method: "POST", body, timeoutMs: DEFAULT_TIMEOUT_MS });
  // Logs never include input/output per Tavily, but we must not output sensitive body fields
  // Ensure we don't leak api_key (masked already as ****abcd) but we preserve.
  return truncateOutput(res);
}

export async function tavilyFeedback(env, params = {}, opts = {}) {
  if (!params.request_id && !params.session_id) {
    throw new Error("Either request_id or session_id is required.");
  }
  const body = {};
  if (params.request_id) {
    if (typeof params.request_id !== "string" || params.request_id.length > 200 || !params.request_id.trim()) {
      throw new Error("request_id must be string 1..200 chars.");
    }
    body.request_id = params.request_id.trim();
  }
  if (params.session_id) {
    if (typeof params.session_id !== "string" || params.session_id.length > 200 || !params.session_id.trim()) {
      throw new Error("session_id must be string 1..200 chars.");
    }
    body.session_id = params.session_id.trim();
  }
  if (params.agent_score != null) {
    const v = params.agent_score;
    if (typeof v === "number" || typeof v === "string") body.agent_score = v;
    else throw new Error("agent_score must be number or string.");
    if (typeof v === "string" && v.length > 64) throw new Error("agent_score string too long.");
  }
  if (params.human_score != null) {
    const v = params.human_score;
    if (typeof v === "number" || typeof v === "string") body.human_score = v;
    else throw new Error("human_score must be number or string.");
    if (typeof v === "string" && v.length > 64) throw new Error("human_score string too long.");
  }
  if (params.comment != null) {
    if (typeof params.comment !== "string") throw new Error("comment must be string.");
    if (params.comment.length > 10_000) throw new Error("comment exceeds 10,000 chars.");
    body.comment = params.comment;
  }
  // Preserve only documented optional arrays with bounds
  if (params.extra_scores) {
    if (!Array.isArray(params.extra_scores) || params.extra_scores.length > 50) throw new Error("extra_scores max 50");
    body.extra_scores = params.extra_scores;
  }
  if (params.used_ids) {
    if (!Array.isArray(params.used_ids) || params.used_ids.length > 100) throw new Error("used_ids max 100");
    body.used_ids = params.used_ids;
  }
  if (params.used_urls) {
    if (!Array.isArray(params.used_urls) || params.used_urls.length > 100) throw new Error("used_urls max 100");
    body.used_urls = params.used_urls;
  }
  if (params.used_citations) {
    if (!Array.isArray(params.used_citations) || params.used_citations.length > 100) throw new Error("used_citations max 100");
    body.used_citations = params.used_citations;
  }
  if (params.urls_scores) {
    if (!Array.isArray(params.urls_scores) || params.urls_scores.length > 100) throw new Error("urls_scores max 100");
    body.urls_scores = params.urls_scores;
  }
  if (params.response_delivered) {
    if (typeof params.response_delivered !== "string" || params.response_delivered.length > 50_000) throw new Error("response_delivered max 50k chars");
    body.response_delivered = params.response_delivered;
  }

  const res = await tavilyFetch(env, "/feedback", { method: "POST", body, timeoutMs: DEFAULT_TIMEOUT_MS });
  return truncateOutput(res);
}

// Expose internal for tests
export const __test = {
  validatePublicHttpsUrl,
  validatePublicHttpsUrlList,
  isForbiddenHost,
  truncateOutput,
  extractTavilyDetail,
  sanitizedHttpError,
  clearUsageCacheForTests,
};
