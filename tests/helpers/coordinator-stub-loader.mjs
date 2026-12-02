// Test-only module loader: replaces Workers runtime and bundler-only packages
// with inert stubs so coordinator SQL/telemetry logic can run under plain Node
// with node:sqlite. Scenarios using it must avoid paths that need real HTML
// parsing or MCP transport behaviour (those are covered by Miniflare tests).
const STUB=`const deep=()=>{const f=function(){return p;};const p=new Proxy(f,{get:(t,k)=>k==='then'?undefined:k===Symbol.toPrimitive?()=>'':p,apply:()=>p,construct:()=>p});return p;};
export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}
export const load=deep(),z=deep();export class McpServer{registerTool(){}}
export const createMcpHandler=()=>async()=>new Response('stub transport');
export class OAuthError extends Error{};export default class{};`;
const STUBBED=/^(cloudflare:workers|cheerio|zod|agents\/mcp\/server|@modelcontextprotocol\/server|@cloudflare\/workers-oauth-provider)$/;
export async function resolve(spec,ctx,next){return STUBBED.test(spec)?{url:'stub:'+spec,shortCircuit:true}:next(spec,ctx);}
export async function load(url,ctx,next){return url.startsWith('stub:')?{format:'module',source:STUB,shortCircuit:true}:next(url,ctx);}
