import {SPECIALIZED} from '../providers/specialized.js';

// Per-tool request budget [deadline ms, max upstream requests]. The deadline covers the
// coordinator queue wait and the run. One table for the coordinator (which enforces it) and the
// front Worker (which passes it to a remote coordinator as plain data, src/server.js).
export const TOOL_BUDGETS=Object.freeze({...Object.fromEntries(Object.keys(SPECIALIZED).map(n=>[n,[45000,12]])),discover_site:[30000,8],search:[55000,32],fetch:[45000,8],archive_search:[55000,24],gdelt_news:[50000,24],fetch_page:[12000,6],github_search:[10000,1],jina_read:[18000,1],jina_search:[18000,1],jina_rerank:[18000,1],web_search:[55000,32],deep_search:[55000,48],batch_read:[55000,24],verify_passages:[45000,8],search_and_verify:[50000,24],tavily_search:[65000,1],tavily_extract:[65000,1],tavily_map:[160000,1],tavily_crawl:[160000,1],tavily_research:[20000,1],tavily_research_status:[20000,1],tavily_usage:[12000,1],tavily_logs:[20000,1],tavily_feedback:[20000,1]});
// One research_session call (a start, a status read, or an advance of up to 3 steps) is one
// request: its nested tool calls share this deadline instead of each getting a fresh budget.
export const RESEARCH_REQUEST_MS=60000;
// Owner-scoped reads answered from coordinator storage (provider_health and similar).
export const DIRECT_REQUEST_MS=15000;
export function requestBudgetMs(tool){
 if(tool==='research_session')return RESEARCH_REQUEST_MS;
 return Object.hasOwn(TOOL_BUDGETS,tool)?TOOL_BUDGETS[tool][0]:DIRECT_REQUEST_MS;
}
