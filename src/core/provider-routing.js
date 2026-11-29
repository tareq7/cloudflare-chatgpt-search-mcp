// Routing chooses only existing integrated providers; standalone MCPs stay separate.
export function classifyQuery(query,topic){
 const s=String(query).toLowerCase();
 if(/\b(?:federal register|cfr|proposed rule|executive order)\b/.test(s))return 'regulatory';
 if(/\b(?:doi|crossref|systematic review|meta-analysis|journal article)\b/.test(s))return 'scholarly';
 if(/github|repository|\brepo\b/.test(s))return 'repository';
 if(topic==='news'||/\b(?:news|latest|breaking|actualit[eé]s)\b|أخبار|اخبار|عاجل/.test(s))return 'news';
 if(topic==='finance')return 'finance';
 if(/\b(?:docs|documentation|api|sdk|reference)\b|توثيق/.test(s))return 'technical';
 return 'general';
}
export function routeProviders(env,queries,args={}){
 const available={tavily:!!env.TAVILY_API_KEY&&env.TAVILY_ENABLED!=='0',jina:!!env.JINA_API_KEY,you_free:true,github:true,gdelt:true,crossref:true,federal_register:true};
 const category=classifyQuery(queries.join(' '),args.topic);
 const specialized={repository:'github',news:'gdelt',scholarly:'crossref',regulatory:'federal_register'}[category];
 // Respect caller selection. Specialists supplement the broad index rather than
 // interpreting every query as a dataset-specific search.
 const chosen=args.providers?[...new Set(args.providers)]:[...Object.keys(available).filter(p=>['tavily','jina'].includes(p)&&available[p]),...(specialized?[specialized]:[])];
 return {category,providers:chosen,available,explicit:!!args.providers,reason:args.providers?'caller_selected':specialized?'broad_indexes_plus_query_specialist':'configured_broad_indexes',fallback:'you_free',health_adaptation:'provider circuits admit recovery probes on ordinary traffic'};
}
