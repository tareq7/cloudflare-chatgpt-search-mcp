import {youSearch} from './specialized.js';
import {jinaSearch,jinaRead,jinaRerank} from './jina.js';
import {tavilySearch,truncateOutput} from '../tavily/client.js';
import {fetchPage} from '../search.js';
import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';

const safeError=(e)=>({code:e?.code||'PROVIDER_FAILED',message:'Provider or source request failed.',...(Number.isInteger(e?.status)?{http_status:e.status}:{}),...(e?.retryAfter?{retry_after:String(e.retryAfter).slice(0,100)}:{})});
export function canonicalSource(raw){
 const u=new URL(publicUrl(raw));
 for(const k of [...u.searchParams.keys()])if(/^utm_/i.test(k)||['fbclid','gclid','msclkid'].includes(k.toLowerCase()))u.searchParams.delete(k);
 return u.href;
}
function publishedDay(raw){
 if(typeof raw!=='string'||!raw)return null;
 const day=raw.match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:$|T| )/)?.[1];
 if(!day)return null;
 const date=new Date(day+'T00:00:00Z');
 return Number.isFinite(date.valueOf())&&date.toISOString().slice(0,10)===day&&day<=new Date().toISOString().slice(0,10)?day:null;
}
function sourceKind(host){
 if(/(^|\.)gov(?:\.[a-z]{2})?$/.test(host))return 'government_domain';
 if(/(^|\.)(?:edu|ac)(?:\.[a-z]{2})?$/.test(host))return 'academic_domain';
 if(host==='github.com'||host.endsWith('.github.com'))return 'repository_platform';
 return 'other_domain';
}
export function mergeEvidence(groups,limit=10,maxPerDomain=3,maxChars=1000,filters={}){
 const entries=new Map();const slashAliases=new Map();
 for(const {provider,query,results} of [...groups].sort((a,b)=>a.provider.localeCompare(b.provider)||a.query.localeCompare(b.query))){
  const scored=new Set();
  for(let i=0;i<(results||[]).length;i++){
   const r=results[i];let url;try{url=canonicalSource(r.url);}catch{continue;}
   const content=String(r.content||r.snippet||'').slice(0,maxChars);
   const parsed=new URL(url),title=String(r.title||'').slice(0,300),normalizedTitle=title.trim().replace(/\s+/g,' ').toLowerCase();
   // A non-root single trailing slash may be a routing alias. Require corroborating
   // title metadata and retain each original source URL; do not rewrite citation URLs.
   const slashKey=parsed.pathname!=='/'&&!parsed.pathname.endsWith('//')&&normalizedTitle
     ?JSON.stringify([parsed.origin,parsed.pathname.replace(/\/$/,''),parsed.search,normalizedTitle]):null;
   let e=entries.get(url);
   if(!e&&slashKey)e=slashAliases.get(slashKey);
   if(!e){e={url,title,content,providers:[],queries:[],rank_score:0,source_kind:sourceKind(parsed.hostname),publication_dates:[]};}
   if(e.url!==url){e.alternate_urls??=[];if(!e.alternate_urls.includes(url))e.alternate_urls.push(url);}
   entries.set(url,e);
   if(slashKey&&!slashAliases.has(slashKey))slashAliases.set(slashKey,e);
   if(!e.providers.includes(provider))e.providers.push(provider);
   if(!e.queries.includes(query))e.queries.push(query);
   if(content.length>e.content.length)e.content=content;
   const day=publishedDay(r.published_date);
   if(day&&!e.publication_dates.some(d=>d.provider===provider&&d.date===day))e.publication_dates.push({provider,date:day});
   if(!scored.has(e)){e.rank_score+=1/(60+i+1);scored.add(e);}
  }
 }
 const counts=new Map(),out=[];
 for(const e of [...new Set(entries.values())].sort((a,b)=>b.rank_score-a.rank_score||a.url.localeCompare(b.url))){
  const host=new URL(e.url).hostname.replace(/^www\./,'');if((counts.get(host)||0)>=maxPerDomain)continue;
  const dates=[...new Set(e.publication_dates.map(x=>x.date))];
  const publication_status=dates.length===1?'provider_reported':dates.length>1?'conflicting':'unknown';
  const published_date=dates.length===1?dates[0]:null;
  if((filters.require_published_date||filters.start_date||filters.end_date)&&!published_date)continue;
  if(published_date&&(filters.start_date&&published_date<filters.start_date||filters.end_date&&published_date>filters.end_date))continue;
  e.publication_status=publication_status;e.published_date=published_date;
  counts.set(host,(counts.get(host)||0)+1);out.push({...e,rank_score:Number(e.rank_score.toFixed(6))});if(out.length>=limit)break;
 }
 return out;
}
async function runSearch(env,queries,args){
 if(args.start_date&&!publishedDay(args.start_date)||args.end_date&&!publishedDay(args.end_date)||args.start_date&&args.end_date&&args.start_date>args.end_date)throw failure('INVALID_DATE_RANGE','Specify a valid non-future YYYY-MM-DD date range.');
 const retrieved_at=new Date().toISOString();
 const available={tavily:!!env.TAVILY_API_KEY&&env.TAVILY_ENABLED!=='0',jina:!!env.JINA_API_KEY};
 const providers=[...new Set(args.providers||Object.keys(available).filter(p=>available[p]))];
 const errors=[],groups=[];const pending=new Map();
 const run=currentRun();let reported=false;
 const report=()=>{if(reported)return;reported=true;try{run?.observeQuality?.(groups,[...errors,...[...pending.values()].map(p=>({...p,code:'DEADLINE_EXCEEDED',elapsed_ms:Date.now()-p.started}))]);}catch{/* Monitoring cannot affect search. */}};
 for(const p of providers)if(!available[p])errors.push({provider:p,code:'PROVIDER_NOT_CONFIGURED'});
 const jobs=queries.flatMap(query=>providers.filter(p=>available[p]).map(async provider=>{
  const id=provider+":"+query,started=Date.now();pending.set(id,{provider,query,started});
  try{
   const result=provider==='jina'?await jinaSearch(env,{query,limit:Math.min(args.limit||10,5),max_chars_per_result:Math.max(500,args.max_chars_per_result||1000),country:args.jina_country,language:args.language,time_range:args.time_range}):await tavilySearch(env,{query,topic:args.topic||'general',search_depth:'basic',max_results:Math.min(args.limit||10,20),include_answer:false,auto_parameters:false,include_usage:true,include_published_date:args.topic==='news'||!!args.require_published_date||!!args.start_date||!!args.end_date,language:args.language,time_range:args.time_range,start_date:args.start_date,end_date:args.end_date});
   groups.push({provider,query,results:result.results||[],elapsed_ms:Date.now()-started,partial:!!result.partial,...(result.usage?{usage:result.usage}:{})});
  }catch(e){errors.push({provider,query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}
 }));
 if(!jobs.length&&args.providers){report();throw failure('PROVIDER_NOT_CONFIGURED','Configure at least one requested provider.');}
 if(run)run.onDeadline=()=>{report();return truncateOutput({queries,results:mergeEvidence(groups,args.limit||10,args.max_per_domain||3,args.max_chars_per_result||1000,args),retrieved_at,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors:[...errors,...[...pending.values()].map(({provider,query})=>({provider,query,code:'DEADLINE_EXCEEDED'})),{code:'DEADLINE_EXCEEDED'}],partial:true,reranked:false},40000);};
 await Promise.all(jobs);
 if(!args.providers&&!groups.some(g=>g.results.length)){for(const query of queries){const started=Date.now(),id='you_free:'+query;pending.set(id,{provider:'you_free',query,started});try{const r=await youSearch(env,{query,limit:args.limit});groups.push({provider:'you_free',query,results:r.results,elapsed_ms:Date.now()-started,partial:!!r.partial});}catch(e){errors.push({provider:'you_free',query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}}}
 report();
 if(!groups.length) return {queries,retrieved_at,results:[],providers:[],errors,partial:true,reranked:false};
 let results=mergeEvidence(groups,args.limit||10,args.max_per_domain||3,args.max_chars_per_result||1000,args);
 let reranked=false;
 if(args.rerank&&results.length){
  try{
   const selected=results.slice(0,16),ranking=await jinaRerank(env,{query:queries.join(' ').slice(0,500),documents:selected.map(r=>(r.title+'\n'+r.content).slice(0,1500)),top_n:selected.length});
   const seen=new Set(ranking.results.map(r=>r.index));
   results=[...ranking.results.map(r=>({...selected[r.index],relevance_score:r.relevance_score})),...selected.filter((_,i)=>!seen.has(i)),...results.slice(16)];reranked=true;
  }catch(e){errors.push({provider:'jina-rerank',...safeError(e)});}
 }
 return truncateOutput({queries,retrieved_at,results,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors,partial:errors.length>0,reranked},40000);
}
export function webSearch(env,args){return runSearch(env,[args.query],args);}
export function deepSearch(env,args){return runSearch(env,[...new Set(args.queries)],args);}
export async function batchRead(env,{urls,provider='direct',max_chars=3000}){
 const unique=[...new Set(urls)],errors=[],completed=[];const run=currentRun();if(run)run.onDeadline=()=>truncateOutput({provider,results:[...completed],errors:[...errors,{code:"DEADLINE_EXCEEDED"}],partial:true},40000);
 const reads=await Promise.all(unique.map(async url=>{try{const result=await (provider==='jina'?jinaRead(env,{url,max_chars}):fetchPage(env,{url,max_chars,render_js:false}));completed.push(result);return result;}catch(e){errors.push({url,...safeError(e)});return null;}}));
 return truncateOutput({provider,results:reads.filter(Boolean),errors,partial:errors.length>0},40000);
}
