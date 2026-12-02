// Routing chooses only existing integrated providers; standalone MCPs stay separate.
import {secConfigured} from '../providers/open-sources.js';
export const VULNERABILITY_ID=/\b(?:CVE-\d{4}-\d{4,}|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\b/i;
// Free specialists added to the broad indexes, at most two per query. Each
// matches a clear signal in the query so ordinary searches stay at the same
// number of outside requests (the Workers Free plan allows 50 per call).
export function specialistsFor(query,category,{dateRestricted=false}={}){
 const raw=String(query),s=raw.toLowerCase().trim(),out=[];
 const add=p=>{if(!out.includes(p)&&out.length<2)out.push(p);};
 if(VULNERABILITY_ID.test(raw))add('osv');
 if(category==='regulatory')add('federal_register');
 if(category==='scholarly'){add('crossref');add('openalex');}
 if(/\barxiv\b|\bpreprints?\b|\bpeer[- ]reviewed\b|\bcitations?\b|\b(?:research )?papers?\b|\bstud(?:y|ies)\b|دراسة|دراسات|بحث علمي|\barticles? scientifiques?\b|\b[ée]tudes? scientifiques?\b/.test(s))add('openalex');
 if(category==='repository')add('github');
 if(category==='news'&&!dateRestricted)add('gdelt');
 if(/\b(?:10-k|10-q|8-k|20-f|s-1|annual report|sec filings?|edgar|proxy statement)\b/.test(s)||category==='finance'&&/\b(?:revenue|net income|earnings|quarterly results|guidance|dividends?|shareholders?)\b/.test(s))add('sec_edgar');
 if(category==='technical'&&/\b(?:error|exception|stack ?trace|traceback|how (?:do|to)|not working|fails?|failing|bug|typeerror|undefined is not)\b/.test(s))add('stackexchange');
 if(/\b(?:hacker news|show hn|ask hn)\b/.test(s))add('hackernews');
 if(/^(?:what|who) (?:is|was|are|were)\b|\bdefinition of\b|^define\b|\bhistory of\b|\bbiography\b|\bwikipedia\b|^ما (?:هو|هي)(?:\s|$)|^من (?:هو|هي)(?:\s|$)|^qu['\u2019]est[- ]ce que?\b|^qui (?:est|était)\b/.test(s))add('wikipedia');
 return out;
}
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
 const available={tavily:!!env.TAVILY_API_KEY&&env.TAVILY_ENABLED!=='0',jina:!!env.JINA_API_KEY,you_free:true,github:true,gdelt:true,crossref:true,federal_register:true,openalex:true,wikipedia:true,sec_edgar:secConfigured(env),hackernews:true,stackexchange:true,osv:true};
 const categories=queries.map(query=>classifyQuery(query,args.topic));
 const dateRestricted=!!(args.require_published_date||args.start_date||args.end_date);
 const specialists=queries.map((query,i)=>specialistsFor(query,categories[i],{dateRestricted}).filter(p=>available[p]));
 const broad=['tavily','jina'].filter(p=>available[p]);
 // Only reorder dispatch; do not silently drop a configured provider.
 const healthScore=p=>{const r=observations[p];return r&&r.samples>=10?((r.successes+1)/(r.samples+2))/(1+Math.max(0,r.mean_latency_ms||0)/15000):0.5;};
 broad.sort((a,b)=>healthScore(b)-healthScore(a));
 const query_providers=categories.map((category,i)=>args.providers?[...new Set(args.providers)]:[...broad,...specialists[i]]);
 const chosen=[...new Set(query_providers.flat())],category=new Set(categories).size===1?categories[0]:'mixed';
 return {category,providers:chosen,query_providers,available,explicit:!!args.providers,reason:args.providers?'caller_selected':broad.length?(specialists.some(x=>x.length)?'broad_indexes_plus_query_specialist':'configured_broad_indexes'):(chosen.length?'query_specialist':'keyless_fallback'),fallback:'you_free',health_adaptation:'provider circuits admit recovery probes on ordinary traffic'};
}
