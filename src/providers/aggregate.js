const gdeltLanguageNames=new Intl.DisplayNames(['en'],{type:'language'});
import {protectEvidence,injectionIndicators,blockedEvidence} from '../core/untrusted-evidence.js';
export {blockedEvidence};
import {routeProviders} from '../core/provider-routing.js';
import {expandQueries,dedupeContent,verifyClaims} from '../core/evidence-analysis.js';
import {gdeltNews,crossrefVerify} from './specialized.js';
import {federalRegister} from './official.js';
import {youSearch} from './specialized.js';
import {jinaSearch,jinaRead,jinaRerank} from './jina.js';
import {assertNotChallenge,challengeReason} from './challenge-pages.js';
import {tavilySearch,truncateOutput} from '../tavily/client.js';
import {fetchPage,githubSearch} from '../search.js';
import {publicUrl,failure} from '../core/http.js';
import {currentRun,withDeadline,onDeadline,endCode} from '../core/deadline.js';
import {utcDay} from '../core/search-quality.js';
import {sourceKind} from '../core/source-kind.js';
import {VERSION} from '../catalog.js';
import {independenceUnit} from '../core/source-identity.js';
import {withoutNonContent,sourceKey,signedUrl,safeCitedUrl} from '../core/source-url.js';
import {LEGAL_RESTRICTION_STATUSES,extractionQuality} from '../research/passages.js';

const safeError=(e)=>({code:e?.code||'PROVIDER_FAILED',message:'Provider or source request failed.',...(Number.isInteger(e?.status??e?.http_status)?{http_status:e.status??e.http_status}:{}),...((e?.retryAfter??e?.retry_after)?{retry_after:String(e.retryAfter??e.retry_after).slice(0,100)}:{})});
// The fetch form of a provider URL: the public URL without its fragment and without
// tracking and diagnostic parameters (unless signed); the rest of the query is kept
// byte for byte (src/core/source-url.js).
export function canonicalSource(raw){
 return withoutNonContent(publicUrl(raw));
}
function normalizeDomainList(list){
 if(!Array.isArray(list))return [];
 return [...new Set(list.map(d=>String(d||'').trim().toLowerCase().replace(/^\*\./,'').replace(/^www\./,'').replace(/\.+$/,'')).filter(d=>/^[a-z0-9.-]+$/.test(d)&&d.includes('.')))].slice(0,10);
}
function hostMatchesDomain(hostname,domains){
 const h=String(hostname||'').toLowerCase().replace(/^www\./,'');
 return domains.some(d=>h===d||h.endsWith('.'+d));
}
// URL suffixes are hints, not proof of MIME type. Keep unknowns explicitly
// labelled so extensionless downloads are not silently discarded.
function filetypeMatch(parsed,filetype){
 const p=parsed.pathname.toLowerCase().replace(/\/$/,'');
 const known=/\.(pdf|json|xml|txt|html?|xhtml|csv|zip|gz|tar|docx?|xlsx?|pptx?)$/.exec(p)?.[1];
 const kind=known?/^(?:html?|xhtml)$/.test(known)?'html':known:/\/pdf\/[^/]+$/.test(p)?'pdf':null;
 return kind?kind===filetype?'url_hint':'mismatch':'unknown';
}
function queryWithSearchFilters(query,provider,args){
 const parts=[];
 const inc=normalizeDomainList(args.include_domains),exc=normalizeDomainList(args.exclude_domains);
 if(provider==='jina'||provider==='you_free'){
  if(inc.length===1&&!/\bsite:/i.test(query))parts.push('site:'+inc[0]);
  else if(inc.length>1&&inc.length<=3&&!/\bsite:/i.test(query))parts.push('('+inc.map(d=>'site:'+d).join(' OR ')+')');
  for(const d of exc.slice(0,3))if(!query.toLowerCase().includes('-site:'+d))parts.push('-site:'+d);
 }
 if((provider==='jina'||provider==='you_free'||provider==='tavily')&&args.filetype&&!/\bfiletype:/i.test(query)){
  parts.push('filetype:'+args.filetype);
 }
 // Reserve room for complete operators, keeping the provider's 500-character bound.
 const accepted=[];let used=0;
 // Filetype takes priority when exceptionally long domain constraints cannot all fit.
 for(const op of [...parts.filter(p=>p.startsWith('filetype:')),...parts.filter(p=>!p.startsWith('filetype:'))]){
  if(used+op.length+1<=499){accepted.push(op);used+=op.length+1;}
 }
 const suffix=parts.filter(p=>accepted.includes(p)).join(' ');
 return suffix?query.slice(0,500-suffix.length-1).trimEnd()+' '+suffix:query.slice(0,500);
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
const termsOf=normalized=>(normalized.match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu)||[]).filter(t=>t.length>=2&&!STOP.has(t));
function terms(s){return [...new Set(termsOf(normalizeText(s)))];}
// The terms of a normalizeText result; normalizeText returns its own ASCII results unchanged.
const termSet=normalized=>new Set(termsOf(/^[\x00-\x7f]*$/.test(normalized)?normalized:normalizeText(normalized)));
function present(text,tokenSet,t){
 if(tokenSet.has(t))return true;
 if(t==='docs'||t==='documentation')return tokenSet.has('docs')||tokenSet.has('documentation');
 const alt=t.replace(/[._-]/g,' ');return alt!==t&&text.includes(alt)||t.length>=5&&(/^[a-z]+$/.test(t)?tokenSet.has(t+'s')||t.endsWith('s')&&tokenSet.has(t.slice(0,-1)):text.includes(t));
}
function lexicalScore(r,query,q=terms(query)){
 if(q.length<2)return 0.5;
 const title=normalizeText(r.title),content=normalizeText(r.content||r.snippet),url=normalizeText(r.url);
 const tt=termSet(title),ct=termSet(content),ut=termSet(url);
 let weight=0,matched=0;
 for(const t of q){if(present(title,tt,t)){weight+=1;matched++;}else if(present(content,ct,t)){weight+=0.65;matched++;}else if(present(url,ut,t)){weight+=0.20;matched++;}}
 return Math.min(1,0.7*weight/q.length+0.3*matched/q.length);
}
export function mergeEvidence(groups,limit=10,maxPerDomain=3,maxChars=1000,filters={}){
 const entries=new Map();const slashAliases=new Map();
 const incDomains=normalizeDomainList(filters.include_domains),excDomains=normalizeDomainList(filters.exclude_domains);
 for(const {provider,query,results} of [...groups].sort((a,b)=>a.provider.localeCompare(b.provider)||a.query.localeCompare(b.query))){
  const scored=new Set(),queryTerms=terms(query);
  for(let i=0;i<(results||[]).length;i++){
   const r=results[i];if(!r||blockedEvidence(r))continue;let url,cited;try{url=canonicalSource(r.url);cited=safeCitedUrl(r.url);}catch{continue;}
   const parsed=new URL(url),key=sourceKey(url);
   if(incDomains.length&&!hostMatchesDomain(parsed.hostname,incDomains))continue;
   if(excDomains.length&&hostMatchesDomain(parsed.hostname,excDomains))continue;
   const typeMatch=filters.filetype?filetypeMatch(parsed,filters.filetype):null;
   if(typeMatch==='mismatch')continue;
   const rawContent=String(r.content||r.snippet||'');
   const content=rawContent.slice(0,filters.retain_content_for_analysis?20000:maxChars),content_truncated=!!(r.truncated||r.content_truncated||r.source_truncated)||rawContent.length>content.length;
   const title=String(r.title||'').slice(0,300),normalizedTitle=title.trim().replace(/\s+/g,' ').toLowerCase();
   // A non-root single trailing slash may be a routing alias. Require corroborating
   // title metadata and retain each original source URL; do not rewrite citation URLs.
   const slashKey=!signedUrl(url)&&parsed.pathname!=='/'&&!parsed.pathname.endsWith('//')&&normalizedTitle
     ?JSON.stringify([parsed.origin,parsed.pathname.replace(/\/$/,''),parsed.search,normalizedTitle]):null;
   let e=entries.get(key);
   if(!e&&slashKey)e=slashAliases.get(slashKey);
   if(!e){e={url,title,content,content_truncated,providers:[],queries:[],rank_score:0,lexical_relevance:0,source_kind:sourceKind(parsed.hostname),publication_dates:[]};}
   if(typeMatch)e.filetype_match=e.filetype_match==='url_hint'?'url_hint':typeMatch;
   if(e.url!==url){e.alternate_urls??=[];if(!e.alternate_urls.includes(url))e.alternate_urls.push(url);}
   // The citation is the URL a provider returned; keep it when url differs from it.
   for(const raw of [cited,...(r.original_urls||[])])try{const c=safeCitedUrl(raw);if(c!==url&&sourceKey(canonicalSource(c))===key){e.original_urls??=[];if(!e.original_urls.includes(c))e.original_urls.push(c);}}catch{}
   entries.set(key,e);
   if(slashKey&&!slashAliases.has(slashKey))slashAliases.set(slashKey,e);
   if(!e.providers.includes(provider))e.providers.push(provider);
   if(!e.queries.includes(query))e.queries.push(query);
   if(content.length>e.content.length){e.content=content;e.content_truncated=content_truncated;}
   const day=publishedDay(r.published_date);
   if(day&&!e.publication_dates.some(d=>d.provider===provider&&d.date===day))e.publication_dates.push({provider,date:day});
   e.lexical_relevance=Math.max(e.lexical_relevance,lexicalScore({title,content,url},query,queryTerms));if(!scored.has(e)){e.rank_score+=1/(60+i+1);scored.add(e);}
  }
 }
 // Calibrated against MIRACL development and disjoint holdout pools: preserve
 // upstream rank more strongly instead of letting lexical overlap dominate.
 const counts=new Map(),out=[];
 for(const e of [...new Set(entries.values())].sort((a,b)=>b.rank_score*(0.45+0.70*b.lexical_relevance)-a.rank_score*(0.45+0.70*a.lexical_relevance)||a.url.localeCompare(b.url))){
  const host=new URL(e.url).hostname.replace(/^www\./,''),unit=independenceUnit(e.url)||host,bucket=filters.diversify_by_site?unit:host;
  if((counts.get(bucket)||0)>=maxPerDomain)continue;
  const dates=[...new Set(e.publication_dates.map(x=>x.date))];
  const publication_status=dates.length===1?'provider_reported':dates.length>1?'conflicting':'unknown';
  const published_date=dates.length===1?dates[0]:null;
  if(!filters.defer_publication_filter&&!publicationMatches(published_date,filters))continue;
  e.publication_status=publication_status;e.published_date=published_date;e.independence_unit=unit;
  counts.set(bucket,(counts.get(bucket)||0)+1);out.push({...e,rank_score:Number(e.rank_score.toFixed(6)),lexical_relevance:Number(e.lexical_relevance.toFixed(3))});if(out.length>=limit)break;
 }
 return out.map(protectEvidence);
}
const reconcilesAll=args=>args.content_dedup!==false&&!!(args.require_published_date||args.start_date||args.end_date);
const reconciliationMerge=(groups,args,limit)=>mergeEvidence(groups,limit,limit,args.max_chars_per_result||1000,{...args,retain_content_for_analysis:true,defer_publication_filter:reconcilesAll(args)});
// One unbounded merge serves every reconciliation of the same groups and args:
// mergeEvidence(groups,L,L) is the first L rows of the unbounded merge, because no
// bucket can reach the per-domain cap of L before L rows are out. The pool also keeps
// each row's deduplication description. Its rows are shared, so never mutate them.
export function mergePool(groups,args){
 return {groups:[...groups],args,rows:reconciliationMerge(groups,args,Infinity),described:new Map()};
}
// A pool is used only for the same args and the same group objects in the same order.
const poolFits=(pool,groups,args)=>!!pool&&pool.args===args&&pool.groups.length===groups.length&&pool.groups.every((g,i)=>g===groups[i]);
export function reconciledCandidates(groups,args,candidateLimit,pool=null){
 const dedupe=args.content_dedup!==false;
 const reconcileAll=reconcilesAll(args);
 const poolLimit=reconcileAll?Infinity:candidateLimit;
 const fits=poolFits(pool,groups,args);
 let results=fits?pool.rows.slice(0,poolLimit):reconciliationMerge(groups,args,poolLimit);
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
 if(dedupe)results=dedupeContent(results,fits?pool.described:null);
 const duplicates=before-results.length;
 // Reconcile observed families before filtering; report when the bounded
 // comparison pool cannot establish exhaustive mirror-date coverage.
 return {results:results.filter(r=>publicationMatches(r.published_date,args)).slice(0,candidateLimit),duplicates,truncated,observed,compared:before,uncomparedQueries:[...uncomparedQueries]};
}
function selectResults(results,args){
 const counts=new Map(),out=[];
 for(const r of results){const host=new URL(r.url).hostname.replace(/^www\./,''),bucket=args.diversify_by_site?(r.independence_unit||independenceUnit(r.url)||host):host;if((counts.get(bucket)||0)>=(args.max_per_domain||3))continue;counts.set(bucket,(counts.get(bucket)||0)+1);out.push(r);if(out.length>=(args.limit||10))break;}
 return out;
}
function deadlineResults(groups,args){
 const {results}=reconciledCandidates(groups,args,Math.min(80,Math.max((args.limit||10)*4,32)));
 return selectResults(results,args).map(r=>({...r,content:r.content.slice(0,args.max_chars_per_result||1000),content_truncated:!!r.content_truncated||r.content.length>(args.max_chars_per_result||1000)}));
}
// Provider-level cache (adapted from PR69 f2fe8c5). The cache itself is supplied by the
// coordinator as run.providerCache ({get(key),set(key,value,ttlMs)}); without it nothing
// is cached. Clipping is explicit: every clipped row and every dropped row is marked, so a
// cache hit never presents clipped evidence as complete.
const CACHE_MAX_ROWS=25,CACHE_TEXT_CHARS=3000;
const BROAD=new Set(['tavily','jina','you_free']);
const providerTtl=(provider,args)=>provider==='gdelt'||args.topic==='news'||args.time_range==='day'?120000:BROAD.has(provider)?300000:1800000;
async function providerCacheKey(env,provider,providerQuery,language,args,incDomains,excDomains){
 const material=JSON.stringify(['provider-cache-v1',VERSION,env?.RELEASE_COMMIT||'',provider,providerQuery.normalize('NFKC').replace(/\s+/gu,' ').trim().toLowerCase(),language||'',args.topic||'',args.time_range||'',args.start_date||'',args.end_date||'',!!args.require_published_date,args.jina_country||'',args.limit||10,args.content_dedup!==false,!!args.verify_claims,args.max_chars_per_result||1000,!!args.providers,incDomains,excDomains]);
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(material));
 return 'pv1:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
// Rows that are challenge pages are never cached. Existing truncation flags are kept as they
// are; clipping adds `truncated`/`content_truncated` (and snippet_truncated), dropping
// raw_content adds raw_content_omitted, and the envelope reports `truncated` for any loss.
export function clipForCache(results){
 const rows=Array.isArray(results)?results:[];
 let truncated=rows.length>CACHE_MAX_ROWS;
 const out=[];
 for(const r of rows.slice(0,CACHE_MAX_ROWS)){
  if(!r||typeof r!=='object')continue;
  if(blockedEvidence(r)||challengeReason(r))continue;
  const row={...r};
  if(typeof row.content==='string'&&row.content.length>CACHE_TEXT_CHARS){row.content=row.content.slice(0,CACHE_TEXT_CHARS);row.content_truncated=true;row.truncated=true;truncated=true;}
  if(typeof row.snippet==='string'&&row.snippet.length>CACHE_TEXT_CHARS){row.snippet=row.snippet.slice(0,CACHE_TEXT_CHARS);row.snippet_truncated=true;row.truncated=true;truncated=true;}
  if(typeof row.raw_content==='string'){delete row.raw_content;row.raw_content_omitted=true;row.truncated=true;truncated=true;}
  out.push(row);
 }
 return {results:out,truncated,omitted_results:Math.max(0,rows.length-out.length)};
}
// Cached rows are re-checked on the way out: an entry written by an older build must not revive a challenge page.
function readProviderCache(cache,key){
 let hit;try{hit=cache.get(key);}catch{return null;}
 if(!hit||!Array.isArray(hit.results))return null;
 return {results:hit.results.filter(r=>r&&typeof r==='object'&&!blockedEvidence(r)&&!challengeReason(r)),coverage:hit.coverage,truncated:hit.truncated===true};
}
// Each budgeted stage (initial provider wave, keyless fallback, rerank) runs in its own child
// run that expires with what remains of the caller's latency budget, so a straggler is aborted
// (its in-flight request included) instead of left running after the response is returned.
// The child never outlives or ignores its parent, its callbacks and signal stay confined to
// the stage, and the request count it consumes is charged back to the parent's budget.
async function runWithinBudget(softMs,start,onExpire){
 const parent=currentRun();let child;
 try{
  return await withDeadline(softMs,()=>{child=currentRun();onDeadline(()=>onExpire(parent),child);return start();},parent?Math.max(0,parent.maxAttempts-parent.attempts):Infinity,{forceNew:true,beforeFetch:parent?.beforeFetch,observeQuality:parent?.observeQuality,routingObservations:parent?.routingObservations});
 }finally{if(parent&&child)parent.attempts+=child.attempts;}
}
async function runSearch(env,queries,args){
 // latency_budget_ms is one absolute deadline for the whole aggregate, fixed when it starts.
 const budgeted=Number.isInteger(args.latency_budget_ms)&&args.latency_budget_ms>0;
 const budgetDeadline=budgeted?Date.now()+Math.max(2000,Math.min(55000,args.latency_budget_ms)):Infinity;
 const budgetLeft=()=>budgetDeadline-Date.now();
 const expansion=expandQueries(queries,args);queries=expansion.queries;
 const routing=routeProviders(env,queries,args,currentRun()?.routingObservations||{});
 if(args.start_date&&!callerDay(args.start_date)||args.end_date&&!callerDay(args.end_date)||args.start_date&&args.end_date&&args.start_date>args.end_date)throw failure('INVALID_DATE_RANGE','Specify a valid non-future YYYY-MM-DD date range.');
 const retrieved_at=new Date().toISOString();
 const {available,providers}=routing;
 const incDomains=normalizeDomainList(args.include_domains),excDomains=normalizeDomainList(args.exclude_domains);
 const errors=[],groups=[];const pending=new Map();
 const specialistCoverage=[];
 const run=currentRun();let reported=false,settled=false;
 // A run ends early on its deadline or on the caller's cancellation; pending work is labelled with the cause.
 const expiry=()=>endCode(run);
 const report=()=>{if(reported)return;reported=true;try{run?.observeQuality?.(groups.filter(g=>!g.cached),[...errors.filter(e=>!e.upstream_provider),...[...pending.values()].map(p=>({...p,code:expiry(),elapsed_ms:Date.now()-p.started}))]);}catch{/* Monitoring cannot affect search. */}};
 for(const p of providers)if(!available[p])errors.push({provider:p,code:'PROVIDER_NOT_CONFIGURED'});
 const jobSpecs=queries.flatMap((query,queryIndex)=>providers.filter(p=>available[p]&&routing.query_providers[queryIndex].includes(p)).map(provider=>({query,provider})));
 const runJob=async({query,provider})=>{
  const queryLanguage=expansion.expansions.find(x=>x.query===query)?.language||args.language;
  const providerQuery=queryWithSearchFilters(query,provider,args);
  const id=provider+":"+query,started=Date.now();pending.set(id,{provider,query,started});
  try{
   const cacheKey=run?.providerCache&&!args.fresh?await providerCacheKey(env,provider,providerQuery,queryLanguage,args,incDomains,excDomains):null;
   const cached=cacheKey?readProviderCache(run.providerCache,cacheKey):null;
   if(cached){if(settled)return;if(cached.coverage)specialistCoverage.push({provider,query,coverage:cached.coverage,partial:cached.truncated});groups.push({provider,query,results:cached.results,elapsed_ms:0,partial:cached.truncated,cached:true,...(cached.truncated?{cache_truncated:true}:{})});return;}
   const specialist=async()=>{
    if(provider==='you_free')return youSearch(env,{query:providerQuery,limit:args.limit});
    if(provider==='github'){const r=await githubSearch(env,{query,kind:/\b(?:issue|bug|pull request)\b/i.test(query)?'issues':'repositories',limit:args.limit});return {...r,partial:r.incomplete_results,results:r.results.map(x=>({...x,title:x.name,content:x.description}))};}
    if(provider==='gdelt'){const r=await gdeltNews(env,{query,search_in:args.providers?'auto':'fast',limit:Math.min(args.limit||10,10),language:queryLanguage?gdeltLanguageNames.of(queryLanguage.toLowerCase()).toLowerCase():undefined,timespan:({day:'24h',week:'7d',month:'31d',year:'52w'})[args.time_range]||'7d'});return {...r,results:r.results.map(x=>({...x,content:x.description||x.matched_quadgrams?.join(' | ')||'',published_date:null}))};}
    if(provider==='crossref'){const r=await crossrefVerify(env,{query,limit:args.limit});return {...r,results:r.results.map(x=>({...x,title:x.title||'',content:(x.retraction_indicated?'Retraction indicated; inspect publisher notices. ':((x.updates||[]).length||(x.updates_to||[]).length)?'Publisher update notices present. ':'')+'DOI: '+x.doi+' '+[...(x.updates||[]),...(x.updates_to||[])].slice(0,5).map(n=>[n.type,n.DOI].filter(Boolean).join(': ')).join('; '),published_date:crossrefDay(x.published)}))};}
    if(provider==='federal_register'){const r=await federalRegister(env,{query,start_date:args.start_date,end_date:args.end_date,limit:args.limit});return {...r,results:r.results.map(x=>({...x,content:x.abstract,published_date:x.publication_date}))};}
    throw failure('INVALID_ARGUMENT','Unknown aggregate provider.');
   };
   const result=!['jina','tavily'].includes(provider)?await specialist():provider==='jina'?await jinaSearch(env,{query:providerQuery,limit:5,max_chars_per_result:args.content_dedup!==false||args.verify_claims?3000:Math.max(500,args.max_chars_per_result||1000),country:args.jina_country,language:queryLanguage,time_range:args.time_range}):await tavilySearch(env,{query:providerQuery,topic:args.topic||'general',search_depth:'basic',max_results:Math.min(Math.max((args.limit||10)*2,8),20),include_answer:false,auto_parameters:false,include_usage:true,include_published_date:args.topic==='news'||!!args.require_published_date||!!args.start_date||!!args.end_date,language:queryLanguage,time_range:args.time_range,start_date:args.start_date,end_date:args.end_date,...(incDomains.length?{include_domains:incDomains}:{}),...(excDomains.length?{exclude_domains:excDomains}:{})});
   if(settled)return;
   if(cacheKey&&run?.providerCache&&!result.partial&&!(result.errors||[]).length){try{const clipped=clipForCache(result.results);run.providerCache.set(cacheKey,{...clipped,...(result.coverage?{coverage:result.coverage}:{})},providerTtl(provider,args));}catch{/* A cache failure never affects a search. */}}
   if(result.coverage)specialistCoverage.push({provider,query,coverage:result.coverage,partial:!!result.partial});
   for(const e of result.errors||[])errors.push({provider,query,upstream_provider:e.provider||provider,...safeError(e),...(e.endpoint?{endpoint:String(e.endpoint).slice(0,100)}:{}),...(e.collection?{collection:String(e.collection).slice(0,100)}:{})});
   groups.push({provider,query,results:result.results||[],elapsed_ms:Date.now()-started,partial:!!result.partial||!!result.errors?.length,...(result.usage?{usage:result.usage}:{})});
  }catch(e){if(!settled)errors.push({provider,query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}
 };
 if(!jobSpecs.length&&args.providers){report();throw failure('PROVIDER_NOT_CONFIGURED','Configure at least one requested provider.');}
 if(run)run.onDeadline=()=>{settled=true;report();return truncateOutput({queries,results:deadlineResults(groups,args),retrieved_at,specialist_coverage:specialistCoverage,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors:[...errors,...[...pending.values()].map(({provider,query})=>({provider,query,code:expiry()})),{code:expiry()}],partial:true,reranked:false},40000);};
 let softBudgetExceeded=false,merged=null;
 const budgetError=(provider,query,started)=>({provider,query,code:'LATENCY_BUDGET_EXCEEDED',message:started===undefined?'Latency budget was exhausted before the request started.':'Provider exceeded caller latency_budget_ms.',...(started===undefined?{}:{elapsed_ms:Date.now()-started})});
 // Runs one stage in a child run sized to the remaining budget. Resolves to the stage's value, or
 // undefined when the budget expired first; onExpire then ran synchronously, before the aborted
 // work settled. The caller's deadline or cancellation, and any other failure, propagate unchanged.
 const budgetStage=async(start,onExpire)=>{
  let expired=false,value;
  try{value=await runWithinBudget(budgetLeft(),start,parent=>{if(parent?.signal.aborted)return;expired=true;onExpire();});}
  catch(e){if(run?.signal.aborted||e?.code!=='DEADLINE_EXCEEDED'||!expired)throw e;}
  return expired?undefined:value;
 };
 // Stragglers of an expired wave or fallback stop contributing and are reported exactly once.
 const expirePending=()=>{settled=true;softBudgetExceeded=true;for(const {provider,query,started} of pending.values())errors.push(budgetError(provider,query,started));pending.clear();};
 if(budgeted&&jobSpecs.length){
  if(budgetLeft()<=0){softBudgetExceeded=true;for(const {provider,query} of jobSpecs)errors.push(budgetError(provider,query));}
  else await budgetStage(()=>Promise.all(jobSpecs.map(runJob)),()=>{if(pending.size)expirePending();});
 }else{
  await Promise.all(jobSpecs.map(runJob));
 }
 if(!args.providers&&!softBudgetExceeded){
  // Keyless fallback for empty queries runs concurrently in batches of 4; completed groups stay
  // visible to the deadline snapshot, then fallback groups/errors are restored to query order.
  // Mirrors and URL aliases can span query angles. Decide fallback eligibility
  // from the combined reconciled families so a later date conflict cannot
  // discard an angle's only result after its fallback was skipped. Do not
  // impose the final result limit when checking each angle's contribution.
  // The final reconciliation reuses this merge unless fallback groups were added.
  merged=mergePool(groups,args);
  const coverage=reconciledCandidates(groups,args,Infinity,merged);
  const usableQueries=new Set([...coverage.results.flatMap(row=>row.queries||[]),...coverage.uncomparedQueries]);
  const empty=queries.filter(query=>!usableQueries.has(query)),g0=groups.length,e0=errors.length,order=x=>empty.indexOf(x.query);
  // Late fallback results arriving after an expiry are dropped, like late initial-wave jobs.
  const fallback=async()=>{for(let i=0;i<empty.length&&!settled;i+=4)await Promise.all(empty.slice(i,i+4).map(async query=>{const started=Date.now(),id='you_free:'+query;pending.set(id,{provider:'you_free',query,started});try{const r=await youSearch(env,{query:queryWithSearchFilters(query,'you_free',args),limit:args.limit});if(!settled)groups.push({provider:'you_free',query,results:r.results,elapsed_ms:Date.now()-started,partial:!!r.partial});}catch(e){if(!settled)errors.push({provider:'you_free',query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}}));};
  if(empty.length){
   if(!budgeted)await fallback();
   else if(budgetLeft()<=0){softBudgetExceeded=true;for(const query of empty)errors.push(budgetError('you_free',query));}
   else await budgetStage(fallback,expirePending);
  }
  groups.splice(g0,Infinity,...groups.slice(g0).sort((a,b)=>order(a)-order(b)));errors.splice(e0,Infinity,...errors.slice(e0).sort((a,b)=>order(a)-order(b)));
 }
 report();
 // No provider returned a result list: say whether sources failed or there was nothing to ask (D12).
 if(!groups.length) return {queries,retrieved_at,results:[],providers:[],errors,partial:true,reranked:false,no_results_reason:errors.length?'sources_failed':'no_matches'};
 const candidateLimit=Math.min(80,Math.max((args.limit||10)*4,32));
 let {results,duplicates:contentDuplicates,truncated:reconciliationTruncated,observed:observedCandidates,compared:comparedCandidates}=reconciledCandidates(groups,args,candidateLimit,merged);
 const removed=groups.reduce((n,g)=>n+g.results.filter(r=>r&&blockedEvidence(r)).length,0);if(!results.length&&removed)errors.push({code:"NO_USABLE_RESULTS",message:"Provider responses contained access-denied or security-challenge pages."});let reranked=false;
 let rerankDetails=[];
 if(args.rerank&&results.length){
  // Each distinct intent gets its own listwise query. Fuse ranks, not raw
  // model scores across angles. Keep unranked candidates in original order.
  // Under a latency budget a rerank that cannot finish in time is abandoned as a whole: the
  // completed candidates are returned in their un-reranked order.
  let rerankClosed=false;const rerankPending=new Map();
  const rerank=()=>Promise.all(queries.map(async query=>{
   // Score each candidate once, not once per comparison.
   const queryTerms=terms(query),lexical=new Map(results.map(r=>[r,lexicalScore(r,query,queryTerms)]));
   const pool=[...results].sort((a,b)=>Number(b.queries?.includes(query))-Number(a.queries?.includes(query))||lexical.get(b)-lexical.get(a)).slice(0,16);
   rerankPending.set(query,Date.now());
   try{
    const ranking=await jinaRerank(env,{query,documents:pool.map(r=>(r.title+'\n'+r.content).slice(0,1500)),top_n:pool.length,model:args.rerank_model});
    return {query,pool,ranking};
   }catch(e){if(!rerankClosed)errors.push({provider:'jina-rerank',query,...safeError(e)});return null;}
   finally{rerankPending.delete(query);}
  }));
  let scored=[];
  if(!budgeted)scored=await rerank();
  else if(budgetLeft()<=0){softBudgetExceeded=true;for(const query of queries)errors.push(budgetError('jina-rerank',query));}
  else scored=await budgetStage(rerank,()=>{rerankClosed=true;softBudgetExceeded=true;for(const [query,started] of rerankPending)errors.push(budgetError('jina-rerank',query,started));rerankPending.clear();})||[];
  const fused=new Map();
  for(const entry of scored.filter(Boolean)){
   const {query,pool,ranking}=entry;
   rerankDetails.push({query,model:ranking.model,candidates:pool.length,ranked:ranking.results.length});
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
 // Built (and scanned) only when claims are verified.
 const verificationSources=()=>groups.flatMap(g=>g.results.flatMap(r=>{if(!r||blockedEvidence(r)||injectionIndicators(r.title+'\n'+(r.content||r.snippet||'')).length)return [];try{const url=canonicalSource(r.url);return selectedUrls.has(url)?[{...r,url,providers:[g.provider]}]:[];}catch{return [];}}));
 return truncateOutput({queries,expansion,routing:{category:routing.category,providers:routing.providers,reason:routing.reason,...(routing.suggested_tools?.length?{suggested_tools:routing.suggested_tools}:{})},retrieved_at,results:selectedResults.map(r=>({...r,content:r.content.slice(0,args.max_chars_per_result||1000),content_truncated:!!r.content_truncated||r.content.length>(args.max_chars_per_result||1000)})),content_duplicates_removed:contentDuplicates,...(reconciliationTruncated?{content_reconciliation:{partial:true,observed:observedCandidates,compared:comparedCandidates,reason:"MIRROR_COMPARISON_LIMIT"}}:{}),specialist_coverage:specialistCoverage,...(rerankDetails.length?{rerank_details:rerankDetails}:{}),...(args.verify_claims?{verification:verifyClaims(verificationSources(),args.claims||[],selectedResults)}:{}),blocked_results_removed:removed,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors,partial:softBudgetExceeded||reconciliationTruncated||errors.length>0||groups.some(g=>g.partial),reranked},40000);
}
export function webSearch(env,args){return runSearch(env,[args.query],args);}
export function deepSearch(env,args){return runSearch(env,[...new Set(args.queries)],args);}
export async function autoReadPage(env,{url,max_chars}){
 let degraded=null;
 try{
  const page=await fetchPage(env,{url,max_chars});
  // A challenge is the origin refusing an automated reader: reject it, never route it to Reader.
  assertNotChallenge(page);
  if(extractionQuality(page,'').sufficient)return page;
  if(page.content?.trim())degraded=page;
 }catch(e){
  if(LEGAL_RESTRICTION_STATUSES.includes(e?.status))throw Object.assign(failure('SOURCE_ACCESS_RESTRICTED','Origin refused access (HTTP '+e.status+'); no reader fallback is attempted for authentication, payment, authorization or legal restrictions.'),{status:e.status});
  if(['URL_BLOCKED','SERVICE_DISABLED','BUDGET_EXHAUSTED','CANCELLED','SOURCE_BLOCKED','SOURCE_ACCESS_RESTRICTED'].includes(e?.code)||currentRun()?.signal.aborted)throw e;
 }
 try{
  const rendered=await jinaRead(env,{url,max_chars});
  if(degraded&&challengeReason(rendered))return degraded;
  assertNotChallenge(rendered);
  return {...rendered,fallback_from:degraded?'low_quality_direct':'direct_unavailable'};
 }catch(e){
  if(degraded&&!currentRun()?.signal.aborted)return degraded;
  throw e;
 }
}
export async function batchRead(env,{urls,provider='direct',max_chars=3000}){
 const unique=[...new Set(urls)],errors=[],completed=[];const run=currentRun();if(run)run.onDeadline=()=>truncateOutput({provider,results:[...completed],errors:[...errors,{code:endCode(run)}],partial:true},40000);
 const reads=await Promise.all(unique.map(async url=>{try{const result=await (provider==='jina'?jinaRead(env,{url,max_chars}).then(r=>assertNotChallenge(r)):provider==='auto'?autoReadPage(env,{url,max_chars}):fetchPage(env,{url,max_chars}));completed.push(result);return result;}catch(e){errors.push({url,...safeError(e)});return null;}}));
 return truncateOutput({provider,results:reads.filter(Boolean),errors,partial:errors.length>0},40000);
}
// The ChatGPT-style search and fetch tools. Their agent-facing shape is applied
// at the MCP boundary (src/agent/results.js); these return the underlying data.
export const SEARCH_TOOL_LIMIT=10,FETCH_MAX_CHARS=30000;
// No reranking, as web_search by default: search is called often, and a reranker
// failure would mark results partial, which are not cached.
export function searchForTool(env,{query}){return webSearch(env,{query,limit:SEARCH_TOOL_LIMIT,content_dedup:true});}
export function fetchForTool(env,{id}){return autoReadPage(env,{url:publicUrl(String(id||'')),max_chars:FETCH_MAX_CHARS});}
