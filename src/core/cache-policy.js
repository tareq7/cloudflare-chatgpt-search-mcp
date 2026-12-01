const CACHEABLE=new Set(['search','multi_search','fetch_page','github_search','jina_read','jina_search','jina_rerank','web_search','deep_search','batch_read','tavily_search','tavily_extract','tavily_usage']);
export const cacheableTool=(tool,args={})=>!args.fresh&&CACHEABLE.has(tool);
// Check whole output before persisting; ephemeral providers must never enter storage.
export function cacheSafe(value){
 if(!value||value.partial||value.incomplete_results||value.error||value.isError||value.errors?.length||value.failed_results?.length)return false;
 const scan=(x,depth=0)=>{
  if(depth>10)return false;
  if(!x||typeof x!=='object')return true;
  if(Array.isArray(x))return x.every(v=>scan(v,depth+1));
  if(x.provider==='brave'||x.provider==='brave-search'||x.providers?.includes?.('brave'))return false;
  return Object.values(x).every(v=>scan(v,depth+1));
 };
 return scan(value);
}
export function cacheTTL(tool,args={},value={}){
 if(tool==='tavily_usage')return 60000;
 if(tool==='jina_rerank')return 21600000;
 const query=[args.query,...(args.queries||[])].filter(Boolean).join(' ').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
 const temporal=args.topic==='news'||args.mode==='news'||args.time_range||args.start_date||args.end_date||args.require_published_date||
  /\b(?:latest|today|yesterday|tonight|current|recent|now|dernier(?:e|es|s)?|aujourd|actualite(?:s)?|recent(?:e|es|s)?|actuel(?:le|les|s)?)\b/.test(query)||/(?:أحدث|احدث|آخر|اخر|اليوم|امس|أمس|حاليا|الآن|الان|حديثة|الحالية)/u.test(query);
 if(temporal)return 120000;
 if(['fetch_page','jina_read','batch_read'].includes(tool))return 300000;
 if(args.mode==='technical')return 21600000;
 return Array.isArray(value.results)&&value.results.length===0?60000:300000;
}
