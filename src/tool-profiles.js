// Which tools a server lists, from TOOL_PROFILE and the configured providers.
// createServer registers exactly listedToolNames(env); readiness endpoints and
// the release checks report and verify the same list.
import {TOOL_NAMES,PROVIDER_TOOL_NAMES,ADMIN_TOOL_NAMES,ALL_TOOL_NAMES,TOOL_PROFILES,toolProfile} from './catalog.js';
import {braveConfigured} from './providers/official.js';
import {secConfigured} from './providers/verticals.js';

// Providers that decide whether their tools are listed.
export function toolProviders(env={}){
 return {tavily:!!env.TAVILY_API_KEY&&env.TAVILY_ENABLED!=='0',jina:!!env.JINA_API_KEY,brave:braveConfigured(env)};
}
const PROVIDER_OF=name=>name.startsWith('tavily_')?'tavily':name==='jina_search'||name==='jina_rerank'?'jina':name==='brave_search'?'brave':null;

// The exact tool names, in catalog order, for a profile and provider flags.
// Unknown profiles fall back to core, as TOOL_PROFILE does.
export function expectedToolNames(profile,providers){
 const p=TOOL_PROFILES.includes(profile)?profile:'core',flags=providers&&typeof providers==='object'?providers:{};
 const extra=[...(p==='core'?[]:PROVIDER_TOOL_NAMES),...(p==='full'?ADMIN_TOOL_NAMES:[])];
 const listed=new Set([...TOOL_NAMES,...extra.filter(n=>{const provider=PROVIDER_OF(n);return !provider||flags[provider]===true;})]);
 return ALL_TOOL_NAMES.filter(n=>listed.has(n));
}
export const listedToolNames=(env={})=>expectedToolNames(toolProfile(env),toolProviders(env));
// The catalog description shared by /mcp/schema, readiness and provider_health.
// sec_contact_configured: whether sec_edgar_search can search filings (SEC_CONTACT_EMAIL).
export function catalogState(env={}){
 const listed=listedToolNames(env);
 return {tool_profile:toolProfile(env),tool_providers:toolProviders(env),listed_tools:listed,listed_tool_count:listed.length,sec_contact_configured:secConfigured(env)};
}
