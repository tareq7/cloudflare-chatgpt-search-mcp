const gdeltLanguageNames=new Intl.DisplayNames(['en'],{type:'language'});
import {protectEvidence,injectionIndicators,blockedEvidence} from '../core/untrusted-evidence.js';
export {blockedEvidence};
import {routeProviders} from '../core/provider-routing.js';
import {expandQueries,dedupeContent,verifyClaims} from '../core/evidence-analysis.js';
import {gdeltNews,crossrefVerify} from './specialized.js';
import {federalRegister} from './official.js';
import {youSearch} from './specialized.js';
import {openalexSearch,wikipediaSearch,secEdgarSearch,hackernewsSearch,stackexchangeSearch,osvLookup} from './open-sources.js';
import {VULNERABILITY_ID} from '../core/provider-routing.js';
import {aiRerank,aiTranslate,aiAvailable,guessQueryLanguage} from './workers-ai.js';
import {normalizeQuery,sha256Hex} from '../core/cache-keys.js';
import {VERSION} from '../catalog.js';
import {jinaSearch,jinaRead,jinaRerank} from './jina.js';
import {tavilySearch,truncateOutput} from '../tavily/client.js';
import {fetchPage,githubSearch} from '../search.js';
import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
import {utcDay} from '../core/search-quality.js';
import {sourceKind} from '../core/source-kind.js';

export const SOFT_DEADLINE_MS=12000;
const safeError=(e)=>({code:e?.code||'PROVIDER_FAILED',message:'Provider or source request failed.',...(Number.isInteger(e?.status??e?.http_status)?{http_status:e.status??e.http_status}:{}),...((e?.retryAfter??e?.retry_after)?{retry_after:String(e.retryAfter??e.retry_after).slice(0,100)}:{})});
export function canonicalSource(raw){
 const u=new URL(publicUrl(raw));
 for(const k of [...u.searchParams.keys()])if(/^utm_/i.test(k)||['fbclid','gclid','msclkid'].includes(k.toLowerCase()))u.searchParams.delete(k);
 return u.href;
}
// Provider dates normalize to a UTC day; one day of tolerance for publishers ahead of UTC.
const tomorrow=()=>new Date(Date.now()+86400000).toISOString().slice(0,10);
function publishedDay(raw){const day=utcDay(raw);return day&&day<=tomorrow()?day:null;}
const callerDay=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&publishedDay(v)===v;
function publicationMatches(published_date,filters){
 if((filters.require_published_date||filters.start_date||filters.end_date)&&!published_date)return false;
 return !published_date||!(filters.start_date&&published_date<filters.start_date||filters.end_date&&published_date>filters.end_date);
}
function crossrefDay(published){const p=published?.['date-parts']?.[0];return Array.isArray(p)&&p.length>=3?publishedDay(p.slice(0,3).map((n,i)=>String(n).padStart(i?2:4,'0')).join('-')):null;}

const STOP=new Set(['a','an','and','are','as','at','by','for','from','in','is','of','on','or','the','to','with','official','best','what','how','\u0641\u064a','\u0645\u0646','\u0639\u0644\u0649','\u0627\u0644\u0649','\u0639\u0646','\u0648','de','du','des','le','la','les','et']);
const normalizeText=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
function terms(s){return [...new Set((normalizeText(s).match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu)||[]).filter(t=>t.length>=2&&!STOP.has(t)))];}
function present(text,tokenSet,t){
 if(tokenSet.has(t))return true;
 if(t==='docs'||t==='documentation')return tokenSet.has('docs')||tokenSet.has('documentation');
 const alt=t.replace(/[._-]/g,' ');return alt!==t&&text.includes(alt)||t.length>=5&&(/^[a-z]+$/.test(t)?tokenSet.has(t+'s')||t.endsWith('s')&&tokenSet.has(t.slice(0,-1)):text.includes(t));
}
function lexicalScore(r,query){
 const q=terms(query);if(q.length<2)return 0.5;
 const title=normalizeText(r.title),content=normalizeText(r.content||r.snippet),url=normalizeText(r.url);
 const tt=new Set(terms(title)),ct=new Set(terms(content)),ut=new Set(terms(url));
 let weight=0,matched=0;
 for(const t of q){if(present(title,tt,t)){weight+=1;matched++;}else if(present(content,ct,t)){weight+=0.65;matched++;}else if(present(url,ut,t)){weight+=0.20;matched++;}}
 return Math.min(1,0.7*weight/q.length+0.3*matched/q.length);
}
export function mergeEvidence(groups,limit=10,maxPerDomain=3,maxChars=1000,filters={}){
 const entries=new Map();const slashAliases=new Map();
 for(const {provider,query,results} of [...groups].sort((a,b)=>a.provider.localeCompare(b.provider)||a.query.localeCompare(b.query))){
  const scored=new Set();
  for(let i=0;i<(results||[]).length;i++){
   const r=results[i];if(!r||blockedEvidence(r))continue;let url;try{url=canonicalSource(r.url);}catch{continue;}
   const rawContent=String(r.content||r.snippet||'');
   const content=rawContent.slice(0,filters.retain_content_for_analysis?20000:maxChars),content_truncated=!!r.truncated||rawContent.length>content.length;
   const parsed=new URL(url),title=String(r.title||'').slice(0,300),normalizedTitle=title.trim().replace(/\s+/g,' ').toLowerCase();
   // A non-root single trailing slash may be a routing alias. Require corroborating
   // title metadata and retain each original source URL; do not rewrite citation URLs.
   const slashKey=parsed.pathname!=='/'&&!parsed.pathname.endsWith('//')&&normalizedTitle
     ?JSON.stringify([parsed.origin,parsed.pathname.replace(/\/$/,''),parsed.search,normalizedTitle]):null;
   let e=entries.get(url);
   if(!e&&slashKey)e=slashAliases.get(slashKey);
   if(!e){e={url,title,content,content_truncated,providers:[],queries:[],rank_score:0,lexical_relevance:0,source_kind:sourceKind(parsed.hostname),publication_dates:[]};}
   if(e.url!==url){e.alternate_urls??=[];if(!e.alternate_urls.includes(url))e.alternate_urls.push(url);}
   entries.set(url,e);
   if(slashKey&&!slashAliases.has(slashKey))slashAliases.set(slashKey,e);
   if(!e.providers.includes(provider))e.providers.push(provider);
   if(!e.queries.includes(query))e.queries.push(query);
   if(content.length>e.content.length){e.content=content;e.content_truncated=content_truncated;}
   const day=publishedDay(r.published_date);
   if(day&&!e.publication_dates.some(d=>d.provider===provider&&d.date===day))e.publication_dates.push({provider,date:day});
   e.lexical_relevance=Math.max(e.lexical_relevance,lexicalScore({title,content,url},query));if(!scored.has(e)){e.rank_score+=1/(60+i+1);scored.add(e);}
  }
 }
 // Calibrated against MIRACL development and disjoint holdout pools: preserve
 // upstream rank more strongly instead of letting lexical overlap dominate.
 const counts=new Map(),out=[];
 for(const e of [...new Set(entries.values())].sort((a,b)=>b.rank_score*(0.45+0.70*b.lexical_relevance)-a.rank_score*(0.45+0.70*a.lexical_relevance)||a.url.localeCompare(b.url))){
  const host=new URL(e.url).hostname.replace(/^www\./,'');if((counts.get(host)||0)>=maxPerDomain)continue;
  const dates=[...new Set(e.publication_dates.map(x=>x.date))];
  const publication_status=dates.length===1?'provider_reported':dates.length>1?'conflicting':'unknown';
  const published_date=dates.length===1?dates[0]:null;
  if(!filters.defer_publication_filter&&!publicationMatches(published_date,filters))continue;
  e.publication_status=publication_status;e.published_date=published_date;
  counts.set(host,(counts.get(host)||0)+1);out.push({...e,rank_score:Number(e.rank_score.toFixed(6)),lexical_relevance:Number(e.lexical_relevance.toFixed(3))});if(out.length>=limit)break;
 }
 return out.map(protectEvidence);
}
export function reconciledCandidates(groups,args,candidateLimit){
 const dedupe=args.content_dedup!==false;
 const dateRestricted=!!(args.require_published_date||args.start_date||args.end_date);
 const reconcileAll=dedupe&&dateRestricted;
 const poolLimit=reconcileAll?Infinity:candidateLimit;
 let results=mergeEvidence(groups,poolLimit,poolLimit,args.max_chars_per_result||1000,{...args,retain_content_for_analysis:true,defer_publication_filter:reconcileAll});
 const observed=results.length;
 const uncomparedQueries=new Set();
 if(dedupe&&observed>100){
  // Date-ineligible hits must never crowd out eligible hits. Reserve the
  // bounded family comparison budget for eligible rows first, then mirrors.
  const eligible=results.filter(r=>publicationMatches(r.published_date,args));
  const selected=new Set((reconcileAll?[...eligible,...results.filter(r=>!publicationMatches(r.published_date,args))]:results).slice(0,100));
  // Excluded eligible rows are unexamined, not evidence that their angles are
  // empty. Preserve that coverage signal for the fallback admission decision.
  for(const row of eligible)if(!selected.has(row))for(const query of row.queries||[])uncomparedQueries.add(query);
  results=results.filter(r=>selected.has(r));
 }
 const truncated=dedupe&&results.length<observed;
 const before=results.length;
 if(dedupe)results=dedupeContent(results);
 const duplicates=before-results.length;
 // Reconcile observed families before filtering; report when the bounded
 // comparison pool cannot establish exhaustive mirror-date coverage.
 return {results:results.filter(r=>publicationMatches(r.published_date,args)).slice(0,candidateLimit),duplicates,truncated,observed,compared:before,uncomparedQueries:[...uncomparedQueries]};
}
function selectResults(results,args){
 const counts=new Map(),out=[];
 for(const r of results){const host=new URL(r.url).hostname.replace(/^www\./,'');if((counts.get(host)||0)>=(args.max_per_domain||3))continue;counts.set(host,(counts.get(host)||0)+1);out.push(r);if(out.length>=(args.limit||10))break;}
 return out;
}
function deadlineResults(groups,args){
 const {results}=reconciledCandidates(groups,args,Math.min(80,Math.max((args.limit||10)*4,32)));
 return selectResults(results,args).map(r=>({...r,content:r.content.slice(0,args.max_chars_per_result||1000),content_truncated:!!r.content_truncated||r.content.length>(args.max_chars_per_result||1000)}));
}
// Provider-level cache: identical provider sub-queries (same provider, normalized
// query and result-shaping arguments) reuse one upstream response for a short TTL.
const BROAD=new Set(['tavily','jina','you_free']);
const providerTtl=(provider,args)=>provider==='gdelt'||args.topic==='news'||args.time_range==='day'?120000:BROAD.has(provider)?300000:1800000;
async function providerCacheKey(provider,query,language,args){
 return 'pv1:'+await sha256Hex(['provider-cache-v1',VERSION,provider,normalizeQuery(query),language||'',args.topic||'',args.time_range||'',args.start_date||'',args.end_date||'',!!args.require_published_date,args.jina_country||'',args.limit||10,args.content_dedup!==false,!!args.verify_claims,args.max_chars_per_result||1000,!!args.providers]);
}
const cacheableRows=results=>(results||[]).slice(0,25).map(r=>r&&typeof r==='object'?{...r,...(typeof r.content==='string'?{content:r.content.slice(0,3000)}:{}),...(typeof r.snippet==='string'?{snippet:r.snippet.slice(0,3000)}:{}),...(typeof r.raw_content==='string'?{raw_content:undefined}:{})}:r);
// Workers AI translations for requested expansion languages the caller did not
// translate. Optional, cached, and never an error for the search itself.
async function machineTranslations(env,queries,args){
 const wanted=[...new Set(args.expansion_languages||[])].filter(l=>['ar','en','fr'].includes(l));
 if(!wanted.length||!aiAvailable(env))return [];
 const originals=[...new Set((queries||[]).map(q=>String(q).trim()).filter(Boolean))].slice(0,4);
 const supplied=new Set((args.query_translations||[]).map(t=>(t.original_query||'')+'\u0000'+t.language));
 const run=currentRun(),out=[];
 for(const query of originals){
  if(/["“”«»]|[:(){}]|\b(?:OR|AND|NOT)\b|(?:^|\s)[+-]\S/.test(query))continue;// operators need caller translations
  const source=guessQueryLanguage(query,args.language);
  for(const language of wanted){
   if(language===source||supplied.has(query+'\u0000'+language)||supplied.has('\u0000'+language)||out.length>=3)continue;
   const key='mt1:'+await sha256Hex([source,language,normalizeQuery(query)]);
   let translated=!args.fresh?run?.providerCache?.get(key)?.text:null;
   if(!translated){try{translated=await aiTranslate(env,{text:query,source_lang:source,target_lang:language});run?.providerCache?.set(key,{text:translated},86400000/4);}catch(e){if(run?.signal.aborted)throw e;continue;}}
   if(translated&&normalizeQuery(translated)!==normalizeQuery(query))out.push({query:translated,language,original_query:query});
  }
 }
 return out;
}
async function runSearch(env,queries,args){
 const machine_translations=await machineTranslations(env,queries,args);
 const expansion=expandQueries(queries,{...args,machine_translations});queries=expansion.queries;
 const routing=routeProviders(env,queries,args,currentRun()?.routingObservations||{});
 if(args.start_date&&!callerDay(args.start_date)||args.end_date&&!callerDay(args.end_date)||args.start_date&&args.end_date&&args.start_date>args.end_date)throw failure('INVALID_DATE_RANGE','Specify a valid non-future YYYY-MM-DD date range.');
 const retrieved_at=new Date().toISOString();
 const {available,providers}=routing;
 const errors=[],groups=[];const pending=new Map();let closed=false;const broadJobs=[];
 const specialistCoverage=[];
 const run=currentRun();let reported=false;
 const report=()=>{if(reported)return;reported=true;try{run?.observeQuality?.(groups,[...errors.filter(e=>!e.upstream_provider),...[...pending.values()].map(p=>({...p,code:'DEADLINE_EXCEEDED',elapsed_ms:Date.now()-p.started}))]);}catch{/* Monitoring cannot affect search. */}};
 for(const p of providers)if(!available[p])errors.push({provider:p,code:'PROVIDER_NOT_CONFIGURED'});
 const jobs=queries.flatMap((query,queryIndex)=>providers.filter(p=>available[p]&&routing.query_providers[queryIndex].includes(p)).map(provider=>{const job=(async()=>{
  const queryLanguage=expansion.expansions.find(x=>x.query===query)?.language||args.language;
  const id=provider+":"+query,started=Date.now();pending.set(id,{provider,query,started});
  try{
   const cacheKey=run?.providerCache?await providerCacheKey(provider,query,queryLanguage,args):null;
   const cached=cacheKey&&!args.fresh?run.providerCache.get(cacheKey):null;
   if(cached&&Array.isArray(cached.results)){if(closed)return;if(cached.coverage)specialistCoverage.push({provider,query,coverage:cached.coverage,partial:false});groups.push({provider,query,results:cached.results,elapsed_ms:0,partial:false,cached:true});return;}
   const specialist=async()=>{
    if(provider==='you_free')return youSearch(env,{query,limit:args.limit});
    if(provider==='github'){const r=await githubSearch(env,{query,kind:/\b(?:issue|bug|pull request)\b/i.test(query)?'issues':'repositories',limit:args.limit});return {...r,partial:r.incomplete_results,results:r.results.map(x=>({...x,title:x.name,content:x.description}))};}
    if(provider==='gdelt'){const r=await gdeltNews(env,{query,search_in:args.providers?'auto':'fast',limit:Math.min(args.limit||10,10),language:queryLanguage?gdeltLanguageNames.of(queryLanguage.toLowerCase()).toLowerCase():undefined,timespan:({day:'24h',week:'7d',month:'31d',year:'52w'})[args.time_range]||'7d'});return {...r,results:r.results.map(x=>({...x,content:x.description||x.matched_quadgrams?.join(' | ')||'',published_date:null}))};}
    if(provider==='crossref'){const r=await crossrefVerify(env,{query,limit:args.limit});return {...r,results:r.results.map(x=>({...x,title:x.title||'',content:(x.retraction_indicated?'Retraction indicated; inspect publisher notices. ':((x.updates||[]).length||(x.updates_to||[]).length)?'Publisher update notices present. ':'')+'DOI: '+x.doi+' '+[...(x.updates||[]),...(x.updates_to||[])].slice(0,5).map(n=>[n.type,n.DOI].filter(Boolean).join(': ')).join('; '),published_date:crossrefDay(x.published)}))};}
    if(provider==='federal_register'){const r=await federalRegister(env,{query,start_date:args.start_date,end_date:args.end_date,limit:args.limit});return {...r,results:r.results.map(x=>({...x,content:x.abstract,published_date:x.publication_date}))};}
    const plain=r=>({...r,results:r.results.map(({metadata,...x})=>x)});
    const few=Math.min(args.limit||10,8);
    if(provider==='openalex')return plain(await openalexSearch(env,{query,limit:few,start_date:args.start_date,end_date:args.end_date,arxiv_only:/\barxiv\b/i.test(query)}));
    if(provider==='wikipedia')return plain(await wikipediaSearch(env,{query,language:['ar','en','fr'].includes(queryLanguage)?queryLanguage:undefined,limit:3}));
    if(provider==='sec_edgar')return plain(await secEdgarSearch(env,{query,start_date:args.start_date,end_date:args.end_date,limit:few}));
    if(provider==='hackernews')return plain(await hackernewsSearch(env,{query:query.replace(/\b(?:hacker news|show hn|ask hn)\b/ig,' ').trim()||query,limit:few,start_date:args.start_date,end_date:args.end_date}));
    if(provider==='stackexchange')return plain(await stackexchangeSearch(env,{query,limit:few}));
    if(provider==='osv'){const id=query.match(VULNERABILITY_ID)?.[0];if(!id)return {results:[]};return plain(await osvLookup(env,{query:id}));}
    throw failure('INVALID_ARGUMENT','Unknown aggregate provider.');
   };
   const result=!['jina','tavily'].includes(provider)?await specialist():provider==='jina'?await jinaSearch(env,{query,limit:5,max_chars_per_result:args.content_dedup!==false||args.verify_claims?3000:Math.max(500,args.max_chars_per_result||1000),country:args.jina_country,language:queryLanguage,time_range:args.time_range}):await tavilySearch(env,{query,topic:args.topic||'general',search_depth:'basic',max_results:Math.min(Math.max((args.limit||10)*2,8),20),include_answer:false,auto_parameters:false,include_usage:true,include_published_date:args.topic==='news'||!!args.require_published_date||!!args.start_date||!!args.end_date,language:queryLanguage,time_range:args.time_range,start_date:args.start_date,end_date:args.end_date});
   if(closed)return;// arrived after the soft deadline; already reported as PROVIDER_SOFT_TIMEOUT
   if(cacheKey&&!result.partial&&!(result.errors||[]).length)run.providerCache.set(cacheKey,{results:cacheableRows(result.results),...(result.coverage?{coverage:result.coverage}:{})},providerTtl(provider,args));
   if(result.coverage)specialistCoverage.push({provider,query,coverage:result.coverage,partial:!!result.partial});
   for(const e of result.errors||[])errors.push({provider,query,upstream_provider:e.provider||provider,...safeError(e),...(e.endpoint?{endpoint:String(e.endpoint).slice(0,100)}:{}),...(e.collection?{collection:String(e.collection).slice(0,100)}:{})});
   groups.push({provider,query,results:result.results||[],elapsed_ms:Date.now()-started,partial:!!result.partial||!!result.errors?.length,...(result.usage?{usage:result.usage}:{})});
  }catch(e){if(!closed)errors.push({provider,query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}
 })();if(BROAD.has(provider)&&provider!=='you_free')broadJobs.push(job);return job;}));
 if(!jobs.length&&args.providers){report();throw failure('PROVIDER_NOT_CONFIGURED','Configure at least one requested provider.');}
 // on_snapshot (internal, used by the search tool) reshapes the partial result returned at the deadline.
 if(run)run.onDeadline=()=>{report();const snapshot=truncateOutput({queries,results:deadlineResults(groups,args),retrieved_at,specialist_coverage:specialistCoverage,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors:[...errors,...[...pending.values()].map(({provider,query})=>({provider,query,code:'DEADLINE_EXCEEDED'})),{code:'DEADLINE_EXCEEDED'}],partial:true,reranked:false},40000);return typeof args.on_snapshot==='function'?args.on_snapshot(snapshot):snapshot;};
 // Soft deadline: once the broad indexes have answered and some results exist,
 // stop waiting for slow specialists (GDELT can take tens of seconds). They are
 // reported as PROVIDER_SOFT_TIMEOUT, so the response is marked partial.
 const allDone=Promise.all(jobs);
 // soft_deadline_ms and wait_for_all are internal arguments (the MCP input schema strips them).
 const softMs=Number.isFinite(args.soft_deadline_ms)?args.soft_deadline_ms:SOFT_DEADLINE_MS;
 if(args.wait_for_all||!Number.isFinite(softMs))await allDone;
 else{
  let timer;const soft=new Promise(resolve=>{timer=setTimeout(resolve,softMs);});
  const cut=await Promise.race([allDone.then(()=>false),soft.then(()=>Promise.all(broadJobs)).then(()=>groups.some(g=>g.results?.length))]);
  clearTimeout(timer);
  if(cut&&pending.size){closed=true;for(const p of pending.values())errors.push({provider:p.provider,query:p.query,code:'PROVIDER_SOFT_TIMEOUT',message:'Provider was still running after the soft deadline; results returned without it.',elapsed_ms:Date.now()-p.started});pending.clear();}
  else if(!cut)await allDone;
 }
 if(!args.providers){
  // Keyless fallback for empty queries runs concurrently in batches of 4; completed groups stay
  // visible to the deadline snapshot, then fallback groups/errors are restored to query order.
  // Mirrors and URL aliases can span query angles. Decide fallback eligibility
  // from the combined reconciled families so a later date conflict cannot
  // discard an angle's only result after its fallback was skipped. Do not
  // impose the final result limit when checking each angle's contribution.
  const coverage=reconciledCandidates(groups,args,Infinity);
  const usableQueries=new Set([...coverage.results.flatMap(row=>row.queries||[]),...coverage.uncomparedQueries]);
  const empty=queries.filter(query=>!usableQueries.has(query)),g0=groups.length,e0=errors.length,order=x=>empty.indexOf(x.query);
  for(let i=0;i<empty.length;i+=4)await Promise.all(empty.slice(i,i+4).map(async query=>{const started=Date.now(),id='you_free:'+query;pending.set(id,{provider:'you_free',query,started});try{const r=await youSearch(env,{query,limit:args.limit});groups.push({provider:'you_free',query,results:r.results,elapsed_ms:Date.now()-started,partial:!!r.partial});}catch(e){errors.push({provider:'you_free',query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}}));
  groups.splice(g0,Infinity,...groups.slice(g0).sort((a,b)=>order(a)-order(b)));errors.splice(e0,Infinity,...errors.slice(e0).sort((a,b)=>order(a)-order(b)));
 }
 report();
 if(!groups.length) return {queries,retrieved_at,results:[],providers:[],errors,partial:true,reranked:false};
 const candidateLimit=Math.min(80,Math.max((args.limit||10)*4,32));
 let {results,duplicates:contentDuplicates,truncated:reconciliationTruncated,observed:observedCandidates,compared:comparedCandidates}=reconciledCandidates(groups,args,candidateLimit);
 const removed=groups.reduce((n,g)=>n+g.results.filter(r=>r&&blockedEvidence(r)).length,0);if(!results.length&&removed)errors.push({code:"NO_USABLE_RESULTS",message:"Provider responses contained access-denied or security-challenge pages."});let reranked=false;
 let rerankDetails=[];
 if(args.rerank&&results.length){
  // Each distinct intent gets its own listwise query. Fuse ranks, not raw
  // model scores across angles. Keep unranked candidates in original order.
  const scored=await Promise.all(queries.map(async query=>{
   const pool=[...results].sort((a,b)=>Number(b.queries?.includes(query))-Number(a.queries?.includes(query))||lexicalScore(b,query)-lexicalScore(a,query)).slice(0,16);
   const documents=pool.map(r=>(r.title+'\n'+r.content).slice(0,1500));
   // Jina when a key exists; Workers AI (multilingual bge-m3) when Jina is absent or fails.
   let jinaFailure;
   if(env.JINA_API_KEY||!aiAvailable(env)){
    try{return {query,pool,ranking:await jinaRerank(env,{query,documents,top_n:pool.length,model:args.rerank_model})};}
    catch(e){if(currentRun()?.signal.aborted||!aiAvailable(env)){errors.push({provider:'jina-rerank',query,...safeError(e)});return null;}jinaFailure=safeError(e).code;}
   }
   try{return {query,pool,ranking:await aiRerank(env,{query,documents,top_n:pool.length}),...(jinaFailure?{fallback_from:'jina-rerank',fallback_reason:jinaFailure}:{})};}
   catch(e){if(currentRun()?.signal.aborted)throw e;errors.push({provider:'workers-ai-rerank',query,...safeError(e)});return null;}
  }));
  const fused=new Map();
  for(const entry of scored.filter(Boolean)){
   const {query,pool,ranking}=entry;
   rerankDetails.push({query,model:ranking.model,candidates:pool.length,ranked:ranking.results.length,...(entry.fallback_from?{fallback_from:entry.fallback_from,fallback_reason:entry.fallback_reason}:{})});
   ranking.results.forEach((r,i)=>{
    const row=pool[r.index];if(!row)return;
    const previous=fused.get(row.url)||{score:0,best:null};
    previous.score+=1/(60+i+1);
    previous.best=previous.best===null?r.relevance_score:Math.max(previous.best,r.relevance_score);
    fused.set(row.url,previous);
   });
  }
  if(fused.size){
   results=results.map(r=>fused.has(r.url)?{...r,semantic_rank_score:Number(fused.get(r.url).score.toFixed(8)),...(queries.length===1?{relevance_score:fused.get(r.url).best}:{})}:r)
    .sort((a,b)=>(b.semantic_rank_score||0)-(a.semantic_rank_score||0));
   reranked=true;
  }
 }
 const selectedResults=selectResults(results,args);
 const selectedUrls=new Set(selectedResults.flatMap(r=>[r.url,...(r.source_urls||[]),...(r.alternate_urls||[])]));
 const verificationSources=groups.flatMap(g=>g.results.flatMap(r=>{if(!r||blockedEvidence(r)||injectionIndicators(r.title+'\n'+(r.content||r.snippet||'')).length)return [];try{const url=canonicalSource(r.url);return selectedUrls.has(url)?[{...r,url,providers:[g.provider]}]:[];}catch{return [];}}));
 return truncateOutput({queries,expansion,routing:{category:routing.category,providers:routing.providers,reason:routing.reason},retrieved_at,results:selectedResults.map(r=>({...r,content:r.content.slice(0,args.max_chars_per_result||1000),content_truncated:!!r.content_truncated||r.content.length>(args.max_chars_per_result||1000)})),content_duplicates_removed:contentDuplicates,...(reconciliationTruncated?{content_reconciliation:{partial:true,observed:observedCandidates,compared:comparedCandidates,reason:"MIRROR_COMPARISON_LIMIT"}}:{}),specialist_coverage:specialistCoverage,...(rerankDetails.length?{rerank_details:rerankDetails}:{}),...(args.verify_claims?{verification:verifyClaims(verificationSources,args.claims||[],selectedResults)}:{}),blocked_results_removed:removed,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors,partial:reconciliationTruncated||errors.length>0||groups.some(g=>g.partial),reranked},40000);
}
export function webSearch(env,args){return runSearch(env,[args.query],args);}
export function deepSearch(env,args){return runSearch(env,[...new Set(args.queries)],args);}
export async function batchRead(env,{urls,provider='direct',max_chars=3000}){
 const unique=[...new Set(urls)],errors=[],completed=[];const run=currentRun();if(run)run.onDeadline=()=>truncateOutput({provider,results:[...completed],errors:[...errors,{code:"DEADLINE_EXCEEDED"}],partial:true},40000);
 const reads=await Promise.all(unique.map(async url=>{try{const result=await (provider==='jina'?jinaRead(env,{url,max_chars}):fetchPage(env,{url,max_chars}));completed.push(result);return result;}catch(e){errors.push({url,...safeError(e)});return null;}}));
 return truncateOutput({provider,results:reads.filter(Boolean),errors,partial:errors.length>0},40000);
}
