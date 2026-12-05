// Routing chooses only existing integrated providers; standalone MCPs stay separate.
export function classifyQuery(query,topic){
 const s=String(query).toLowerCase();
 if(/\b(?:federal register|cfr|proposed rules?|executive orders?)\b|مرسوم|لائحة تنفيذية|décret|règlement officiel/.test(s))return 'regulatory';
 if(/\b(?:doi|crossref|systematic reviews?|meta-analys(?:is|es)|journal articles?|arxiv|openalex|pubmed|preprint)\b|دراسة علمية|بحث أكاديمي|أبحاث محكمة|ورقة علمية|revue systématique|article scientifique/.test(s))return 'scholarly';
 if(/github|repository|\brepo\b|مستودع برمجي|dépôt git/.test(s))return 'repository';
 if(topic==='news'||/\b(?:news|breaking|actualit[eé]s)\b|أخبار|اخبار|عاجل/.test(s))return 'news';
 if(topic==='finance'||/\b(?:10-k|10-q|8-k|20-f|sec filing|edgar|lei code|annual report)\b|تقرير سنوي|القوائم المالية|rapport annuel/.test(s))return 'finance';
 if(/\b(?:docs|documentation|api|sdk|reference|cve-\d{4}-\d+|ghsa-|rfc\s*-?\s*\d+|npm package|pypi)\b|توثيق/.test(s))return 'technical';
 return 'general';
}
const SUGGESTED_TOOLS=Object.freeze({
 scholarly:['scholarly_search','crossref_verify'],
 finance:['sec_edgar_search','world_bank_indicator'],
 regulatory:['federal_register_search'],
 technical:['tech_registry_search','github_search'],
 repository:['github_search','tech_registry_search'],
 news:['gdelt_news'],
 general:[],
});
export function routeProviders(env,queries,args={},observations={}){
 const available={tavily:!!env.TAVILY_API_KEY&&env.TAVILY_ENABLED!=='0',jina:!!env.JINA_API_KEY,you_free:true,github:true,gdelt:true,crossref:true,federal_register:true};
 const categories=queries.map(query=>classifyQuery(query,args.topic));
 const dateRestricted=!!(args.require_published_date||args.start_date||args.end_date);
 const specialist=category=>category==='news'&&dateRestricted?undefined:({repository:'github',news:'gdelt',scholarly:'crossref',regulatory:'federal_register'})[category];
 const broad=['tavily','jina'].filter(p=>available[p]);
 // Only reorder dispatch; do not silently drop a configured provider.
 const healthScore=p=>{const r=observations[p];return r&&r.samples>=10?((r.successes+1)/(r.samples+2))/(1+Math.max(0,r.mean_latency_ms||0)/15000):0.5;};
 broad.sort((a,b)=>healthScore(b)-healthScore(a));
 const query_providers=categories.map(category=>args.providers?[...new Set(args.providers)]:[...broad,...(specialist(category)?[specialist(category)]:[])]);
 const chosen=[...new Set(query_providers.flat())],category=new Set(categories).size===1?categories[0]:'mixed';
 const suggested_tools=[...new Set(categories.flatMap(c=>SUGGESTED_TOOLS[c]||[]))];
 return {category,providers:chosen,query_providers,available,explicit:!!args.providers,reason:args.providers?'caller_selected':broad.length?(categories.some(specialist)?'broad_indexes_plus_query_specialist':'configured_broad_indexes'):(chosen.length?'query_specialist':'keyless_fallback'),fallback:'you_free',suggested_tools,health_adaptation:'provider circuits admit recovery probes on ordinary traffic'};
}
