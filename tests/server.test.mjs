import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import {TOOL_NAMES,ALL_TOOL_NAMES,PROVIDER_TOOL_NAMES,ADMIN_TOOL_NAMES} from "../src/catalog.js";
import { createServer, jsonResult, errorResult, listedToolNames, SERVER_INSTRUCTIONS } from "../src/server.js";
import {catalogState,expectedToolNames} from "../src/tool-profiles.js";

test("createServer instantiates McpServer with all required agent tools", () => {
  const server = createServer({});
  assert.ok(server, "server instance created");
  assert.equal(server.server._serverInfo.name, "Tareq Search MCP");
  assert.equal(server.server._serverInfo.version, "1.15.0");

  // Verify jsonResult helper
  const jsonOut = jsonResult({ status: "ok" });
  assert.equal(jsonOut.content[0].type, "text");
  assert.ok(jsonOut.content[0].text.includes('"status":"ok"'));

  // Verify errorResult helper
  const errOut = errorResult(new Error("Test failure"));
  assert.equal(errOut.isError, true);
  assert.ok(errOut.content[0].text.includes("Test failure"));
});

test("createServer registers the 25 core tools by default, main tools first", () => {
  const server = createServer({});
  const toolNames = Object.keys(server._registeredTools);
  assert.deepEqual(toolNames,[...TOOL_NAMES]);
  assert.deepEqual([...toolNames].sort(), [
    "archive_search",
    "batch_read",
    "crossref_verify",
    "deep_search",
    "discover_site",
    "eurostat_data",
    "federal_register_search",
    "fetch",
    "fetch_page",
    "gdelt_news",
    "github_search",
    "research_next",
    "research_start",
    "research_status",
    "research_stop",
    "scholarly_search",
    "search",
    "search_and_verify",
    "sec_edgar_search",
    "tech_registry_search",
    "un_comtrade_preview",
    "verify_passages",
    "web_search",
    "wiki_lookup",
    "world_bank_indicator",
  ]);
  assert.match(server.server._instructions||"", /web_search \(default\)/);
  assert.equal(server.server._instructions, SERVER_INSTRUCTIONS);
});

test("TOOL_PROFILE extended adds configured provider tools; full adds admin tools", () => {
  const keys={TAVILY_API_KEY:"k",JINA_API_KEY:"k",BRAVE_API_KEY:"k",BRAVE_FREE_ACCOUNT_CONFIRMED:"1"};
  assert.deepEqual(Object.keys(createServer({...keys,TOOL_PROFILE:"extended"})._registeredTools),[...TOOL_NAMES,...PROVIDER_TOOL_NAMES]);
  assert.deepEqual(Object.keys(createServer({...keys,TOOL_PROFILE:"full"})._registeredTools),[...ALL_TOOL_NAMES]);
  // Unknown profile values fall back to core.
  assert.deepEqual(listedToolNames({...keys,TOOL_PROFILE:"everything"}),[...TOOL_NAMES]);
  // Unconfigured providers stay hidden: no keys means no Tavily, Jina search/rerank or Brave tools.
  const bare=listedToolNames({TOOL_PROFILE:"full"});
  for(const name of ["tavily_search","tavily_usage","jina_search","jina_rerank","brave_search"])assert.equal(bare.includes(name),false,name);
  for(const name of ["jina_read","you_free_search","research_session","validate_citation","provider_health","evidence_ledger","search_quality_report"])assert.equal(bare.includes(name),true,name);
  // TAVILY_ENABLED=0 hides Tavily even with a key; Brave needs the free-account confirmation.
  assert.equal(listedToolNames({...keys,TOOL_PROFILE:"full",TAVILY_ENABLED:"0"}).some(n=>n.startsWith("tavily_")),false);
  assert.equal(listedToolNames({TOOL_PROFILE:"extended",BRAVE_API_KEY:"k"}).includes("brave_search"),false);
  assert.equal(ADMIN_TOOL_NAMES.some(n=>listedToolNames({...keys,TOOL_PROFILE:"extended"}).includes(n)),false);
});

test("for every profile and provider combination, createServer registers exactly the listed tools", () => {
  const providerEnv={tavily:{TAVILY_API_KEY:"k"},jina:{JINA_API_KEY:"k"},brave:{BRAVE_API_KEY:"k",BRAVE_FREE_ACCOUNT_CONFIRMED:"1"}};
  for(const profile of [undefined,"core","extended","full"])for(let mask=0;mask<8;mask++){
    const flags={tavily:!!(mask&1),jina:!!(mask&2),brave:!!(mask&4)};
    const env={...(profile?{TOOL_PROFILE:profile}:{}),...Object.entries(flags).reduce((a,[k,on])=>on?{...a,...providerEnv[k]}:a,{})};
    const registered=Object.keys(createServer(env)._registeredTools);
    assert.deepEqual(registered,listedToolNames(env),JSON.stringify(env));
    assert.deepEqual(catalogState(env),{tool_profile:profile||"core",tool_providers:flags,listed_tools:registered,listed_tool_count:registered.length,sec_contact_configured:false});
    assert.deepEqual(expectedToolNames(profile||"core",flags),registered);
  }
});

test("SKILL.md frontmatter matches every tool createServer can register (TOOL_PROFILE=full)", () => {
  const server = createServer({TOOL_PROFILE:"full",TAVILY_API_KEY:"k",JINA_API_KEY:"k",BRAVE_API_KEY:"k",BRAVE_FREE_ACCOUNT_CONFIRMED:"1"});
  const registered = Object.keys(server._registeredTools);

  const skillPath = resolve("skills/cloudflare-search-mcp/SKILL.md");
  const content = readFileSync(skillPath, "utf-8");
  const match = content.match(/allowed-tools:\r?\n([\s\S]*?)(?:\r?\n\w|$)/);
  assert.ok(match, "allowed-tools found in SKILL.md");

  assert.deepEqual(match[1].split(/\r?\n/).map(l=>l.trim()).filter(l=>l.startsWith("- ")).map(l=>l.slice(2)).sort(),registered.sort());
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
      url: "https://example.com/", max_chars: 1000,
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
 const calls=[];const server=createServer({PUBLIC_ORIGIN:'https://example.com',OWNER_ID:'owner',SEARCH_COORDINATOR:{getByName(owner){assert.equal(owner,'owner');return{async execute(tool,args){calls.push(tool);return{ok:true,value:{content:'Ã¦Â¼Â¢'.repeat(50000)}};}};}}});
 const result=await server._registeredTools.fetch_page.handler({url:'https://example.com',max_chars:50000});
 assert.deepEqual(calls,['fetch_page']);assert.equal(result.isError,true);assert.equal(result.structuredContent.code,'RESPONSE_TOO_LARGE');assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength<131072);
});

test('reduced tool schemas exclude unavailable modes', () => {
 const tools=createServer({TOOL_PROFILE:'full'})._registeredTools;
 for(const name of ['bright_data_search','olostep_search','groundcheck_claim','multi_search','serpapi_search'])assert.equal(name in tools,false);
 assert.equal('render_js' in tools.fetch_page.inputSchema.shape,false);
});

test("catalogState reports whether SEC filings can be searched", () => {
  assert.equal(catalogState({SEC_CONTACT_EMAIL:"research@search-owner.dev"}).sec_contact_configured,true);
  assert.equal(catalogState({SEC_CONTACT_EMAIL:"me@example.com"}).sec_contact_configured,false);
});
