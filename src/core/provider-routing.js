// Routing chooses only existing integrated providers; standalone MCPs stay separate.
export function classifyQuery(query,topic){
 const s=String(query).toLowerCase();
 if(/\b(?:federal register|cfr|proposed rules?|executive orders?)\b/.test(s))return 'regulatory';
 if(/\b(?:doi|crossref|systematic reviews?|meta-analys(?:is|es)|journal articles?)\b/.test(s))return 'scholarly';
 if(/github|repository|\brepo\b/.test(s))return 'repository';
 if(topic==='news'||/\b(?:news|breaking|actualit[eé]s)\b|أخبار|اخبار|عاجل/.test(s))return 'news';
 if(topic==='finance')return 'finance';
 if(/\b(?:docs|documentation|api|sdk|reference)\b|توثيق/.test(s))return 'technical';
 return 'general';
}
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
 return {category,providers:chosen,query_providers,available,explicit:!!args.providers,reason:args.providers?'caller_selected':broad.length?(categories.some(specialist)?'broad_indexes_plus_query_specialist':'configured_broad_indexes'):(chosen.length?'query_specialist':'keyless_fallback'),fallback:'you_free',health_adaptation:'provider circuits admit recovery probes on ordinary traffic'};
}
