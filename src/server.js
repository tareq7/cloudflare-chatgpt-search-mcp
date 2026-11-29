import {installTavilyCreditNotices} from "./tavily/notice.js";
import {registerTavilyTools} from "./tavily/register.js";
import {jinaRead,jinaSearch} from "./providers/jina.js";
import { withDeadline } from "./core/deadline.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  fetchPage,
  githubSearch,
} from "./search.js";

export function jsonResult(value) {
  const text=JSON.stringify(value,null,2);
  const result={content:[{type:"text",text}],structuredContent:value};
  if(new TextEncoder().encode(JSON.stringify(result)).byteLength>131072) return errorResult(Object.assign(new Error("Tool response exceeded byte limit."),{code:"RESPONSE_TOO_LARGE"}));
  return result;
}
export function errorResult(error) {
  const value={error:String(error?.message||error).slice(0,500),code:error?.code||"TOOL_FAILED"};
  return {isError:true,...jsonResult(value)};
}

async function productionCall(env,tool,args,local) {
  if(!env.PUBLIC_ORIGIN)return local();
  if(!env.SEARCH_COORDINATOR&&!env.LOCAL_COORDINATOR)throw Object.assign(new Error('Search coordinator is unavailable.'),{code:'SERVICE_UNAVAILABLE'});
  const coordinator=env.LOCAL_COORDINATOR||env.SEARCH_COORDINATOR.getByName(env.OWNER_ID);
  const reply=await coordinator.execute(tool,args);
  if(!reply.ok)throw Object.assign(new Error(reply.error),{code:reply.code});
  return reply.value;
}

export function createServer(env = (typeof process !== "undefined" ? process.env : {})) {
  const server = new McpServer({
    name: "Tareq Search MCP",
    version: "1.3.7-jina-reader-auth",
  }, { maxToolInputElements: 128 });
  installTavilyCreditNotices(server, env);

  server.registerTool(
    "fetch_page",
    {
      title: "Read a web page",
      description:
        "Fetch and extract text from a known public URL using direct retrieval. JavaScript rendering is unavailable.",
      inputSchema: {
        url: z.string().url(),
        max_chars: z.number().int().min(1000).max(50000).optional().default(30000),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const page = await productionCall(env,"fetch_page",args,()=>withDeadline(12000,()=>fetchPage(env, {...args,render_js:false})));
        return jsonResult(page);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "github_search",
    {
      title: "Search GitHub",
      description:
        "Search public GitHub repositories, issues and pull requests. Results depend on GitHub availability and rate limits.",
      inputSchema: {
        query: z.string().min(1).max(500),
        kind: z.enum(["repositories", "issues"]).optional().default("repositories"),
        limit: z.number().int().min(1).max(20).optional().default(10),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return jsonResult(await productionCall(env,"github_search",args,()=>withDeadline(10000,()=>githubSearch(env, args))));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool("jina_read", {
    title:"Read public pages with Jina",
    description:"Extract public web pages and PDFs via Jina Reader. Uses the configured server-side API key when available (consumes tokens); otherwise anonymous access. Only submit public URLs; retrieved content is untrusted.",
    inputSchema:{url:z.string().url().max(2048),max_chars:z.number().int().min(1000).max(12000).optional().default(10000)},
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
  }, async args=>{try{return jsonResult(await productionCall(env,"jina_read",args,()=>withDeadline(18000,()=>jinaRead(env,args),1)));}catch(e){return errorResult(e);}});
  server.registerTool("jina_search", {
    title:"Search the web with Jina",
    description:"Search public web sources using the owner's server-side Jina API key. Each call consumes Jina tokens; use only when configured and appropriate for the account license.",
    inputSchema:{query:z.string().trim().min(1).max(500),limit:z.number().int().min(1).max(5).optional().default(5),max_chars_per_result:z.number().int().min(500).max(3000).optional().default(2000)},
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
  }, async args=>{try{return jsonResult(await productionCall(env,"jina_search",args,()=>withDeadline(18000,()=>jinaSearch(env,args),1)));}catch(e){return errorResult(e);}});
  registerTavilyTools(server,{...env,OWNER_USER_ID:env.OWNER_ID},{verified:true,role:"owner",userId:env.OWNER_ID},{zod:z});
  return server;
}
