import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import {TOOL_NAMES} from "../src/catalog.js";
import { createServer, jsonResult, errorResult } from "../src/server.js";

test("createServer instantiates McpServer with all required agent tools", () => {
  const server = createServer({});
  assert.ok(server, "server instance created");
  assert.equal(server.server._serverInfo.name, "Tareq Search MCP");
  assert.equal(server.server._serverInfo.version, "1.7.0");

  // Verify jsonResult helper
  const jsonOut = jsonResult({ status: "ok" });
  assert.equal(jsonOut.content[0].type, "text");
  assert.ok(jsonOut.content[0].text.includes('"status":"ok"'));

  // Verify errorResult helper
  const errOut = errorResult(new Error("Test failure"));
  assert.equal(errOut.isError, true);
  assert.ok(errOut.content[0].text.includes("Test failure"));
});

test("createServer registers all thirty-three production tools", () => {
  const server = createServer({});
  const toolNames = Object.keys(server._registeredTools).sort();
  assert.deepEqual(toolNames,[...TOOL_NAMES].sort());
  assert.deepEqual(toolNames, [
    "archive_search",
    "batch_read",
    "brave_search",
    "bright_data_search",
    "crossref_verify",
    "deep_search",
    "eurostat_data",
    "evidence_ledger",
    "federal_register_search",
    "fetch_page",
    "gdelt_news",
    "github_search",
    "groundcheck_claim",
    "jina_read",
    "jina_rerank",
    "jina_search",
    "olostep_search",
    "provider_health",
    "search_quality_report",
    "tavily_crawl",
    "tavily_extract",
    "tavily_feedback",
    "tavily_logs",
    "tavily_map",
    "tavily_research",
    "tavily_research_status",
    "tavily_search",
    "tavily_usage",
    "un_comtrade_preview",
    "validate_citation",
    "web_search",
    "world_bank_indicator",
    "you_free_search",
  ]);
});

test("SKILL.md frontmatter matches registered tools in createServer", () => {
  const server = createServer({});
  const registered = Object.keys(server._registeredTools);

  const skillPath = resolve("skills/cloudflare-search-mcp/SKILL.md");
  const content = readFileSync(skillPath, "utf-8");
  const match = content.match(/allowed-tools:\r?\n([\s\S]*?)(?:\r?\n\w|$)/);
  assert.ok(match, "allowed-tools found in SKILL.md");

  for (const name of registered) {
    assert.ok(
      match[1].includes(`- ${name}`),
      `SKILL.md allowed-tools must include '${name}'`,
    );
  }
});

test("skills directory documentation does not contain broken tool names", () => {
  const skillDir = resolve("skills/cloudflare-search-mcp");
  const invalidPatterns = [
    /\bfetchPage\s*\(/,
    /\bmultiSearch\s*\(/,
    /\bsearchWeb\s*\(/,
    /\bgithubSearch\s*\(/,
  ];

  function checkDir(dir) {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        checkDir(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const text = readFileSync(fullPath, "utf-8");
        for (const pat of invalidPatterns) {
          assert.equal(
            pat.test(text),
            false,
            `File ${entry.name} contains invalid tool call matching ${pat}`,
          );
        }
      }
    }
  }

  checkDir(skillDir);
});

test("fetch_page includes structured content and preserves text for MCP clients", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html><body><main>Reliable extraction payload</main></body></html>", {
    status: 200, headers: { "content-type": "text/html" },
  });
  try {
    const server = createServer({});
    const result = await server._registeredTools.fetch_page.handler({
      url: "https://example.com/", render_js: false, max_chars: 1000,
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.renderer, "direct-fetch");
    assert.match(result.structuredContent.content, /Reliable extraction payload/);
    assert.equal(JSON.parse(result.content[0].text).content, result.structuredContent.content);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('production tools use the owner coordinator and preserve response byte rejection',async()=>{
 const calls=[];const server=createServer({PUBLIC_ORIGIN:'https://example.com',OWNER_ID:'owner',SEARCH_COORDINATOR:{getByName(owner){assert.equal(owner,'owner');return{async execute(tool,args){calls.push(tool);return{ok:true,value:{content:'æ¼¢'.repeat(50000)}};}};}}});
 const result=await server._registeredTools.fetch_page.handler({url:'https://example.com',max_chars:50000});
 assert.deepEqual(calls,['fetch_page']);assert.equal(result.isError,true);assert.equal(result.structuredContent.code,'RESPONSE_TOO_LARGE');assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength<131072);
});

test('reduced tool schemas exclude unavailable modes', () => {
 const tools=createServer({})._registeredTools;
 assert.equal(tools.github_search.inputSchema.shape.kind.safeParse('code').success,false);
 assert.equal(tools.github_search.inputSchema.shape.kind.safeParse('repositories').success,true);
 assert.equal(tools.github_search.inputSchema.shape.kind.safeParse('issues').success,true);
 assert.equal('render_js' in tools.fetch_page.inputSchema.shape,false);
});
