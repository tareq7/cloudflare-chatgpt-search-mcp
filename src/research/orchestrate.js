import {webSearch,deepSearch} from '../providers/aggregate.js';
import {verifyPassages} from './passages.js';
import {verifyClaims} from '../core/evidence-analysis.js';
import {independenceUnit} from '../core/source-identity.js';
import {blockedEvidence} from '../core/untrusted-evidence.js';
import {challengeReason} from '../providers/challenge-pages.js';
import {truncateOutput} from '../tavily/client.js';
import {currentRun,withDeadline,onDeadline,deadlineSnapshot,remainingMs,endCode} from '../core/deadline.js';
import {failure} from '../core/http.js';
import {rankForVerification} from './source-priority.js';

const safeError=e=>({code:String(e?.code||'VERIFY_FAILED').slice(0,80),message:String(e?.message||'Verification failed.').slice(0,200),...(Number.isInteger(e?.status)?{http_status:e.status}:{})});
const DEADLINE={code:'DEADLINE_EXCEEDED',message:'Composite search_and_verify deadline exceeded.'};
const CANCELLED={code:'CANCELLED',message:'search_and_verify was cancelled by the caller.'};
const expired=run=>Boolean(run&&(run.signal.aborted||remainingMs(run)<=0));
// Time and request budgets inside the tool deadline (50 s, 24 requests):
// - the search may use its latency budget only while reserve_ms remains for
//   reading sources afterwards, and may not use the reserved_requests_per_source
//   requests kept for each verification slot;
// - each source read gets a time slice that leaves time for one more candidate
//   (replacement_min_ms, or half the remaining time when less is left), so one
//   slow site cannot use all the time;
// - a source that fails is replaced by the next candidate while at least
//   replacement_floor_ms and one request remain.
export const VERIFY_BUDGET=Object.freeze({reserve_ms:22000,min_slice_ms:12000,replacement_min_ms:10000,replacement_floor_ms:6000,requests_per_source:6,reserved_requests_per_source:2,candidate_pool:10});
const NOT_REPLACEABLE=new Set(['CANCELLED','SERVICE_DISABLED']);
// Independence follows the page actually verified: a redirect to another site
// takes that site's unit, so an alias cannot pose as a separate origin.
const finalUnit=(v,target)=>typeof v?.url==='string'&&v.url&&v.url!==target.url?independenceUnit(v.url)||target.unit:target.unit;

// The nested search runs in a child run so the legacy run.onDeadline snapshot it
// installs lands on the child instead of replacing the caller's callback or the
// composite snapshot. The child shares the caller's deadline and cancellation (no
// timer of its own), keeps its hooks and cache, and is charged to its attempts.
// One source read in its own time slice and request share; attempts are charged back to the caller.
async function withinSlice(run,ms,attempts,task){
 if(!run)return task();
 let child;
 try{return await withDeadline(ms,()=>{child=currentRun();if(run.providerCache)child.providerCache=run.providerCache;return task();},attempts,{forceNew:true,beforeFetch:run.beforeFetch,observeQuality:run.observeQuality,routingObservations:run.routingObservations});}
 finally{if(child)run.attempts+=child.attempts;}
}
async function nestedSearch(run,search,onChild,reservedRequests=0){
 if(!run)return search();
 let child;
 try{
   return await withDeadline(Infinity,()=>{child=currentRun();if(run.providerCache)child.providerCache=run.providerCache;onChild(child);return search();},Math.max(0,run.maxAttempts-run.attempts-reservedRequests),{forceNew:true,beforeFetch:run.beforeFetch,observeQuality:run.observeQuality,routingObservations:run.routingObservations});
  }finally{if(child)run.attempts+=child.attempts;}
 }

 export async function searchAndVerify(env,args={},deps={}){
  const queryList=Array.isArray(args.queries)&&args.queries.length?[...new Set(args.queries.map(q=>String(q||'').trim()).filter(Boolean))].slice(0,4):args.query?[String(args.query).trim()]:[];
  if(!queryList.length)throw failure('INVALID_ARGUMENT','Provide query or queries for search_and_verify.');
  // Cap concurrent source verifications at 3 to stay comfortably within
  // Cloudflare Workers Free subrequest (50/invocation) and CPU budgets.
  const verifyTop=Math.max(1,Math.min(3,Number.isInteger(args.verify_top)?args.verify_top:2));
  const maxPassages=Math.max(1,Math.min(5,Number.isInteger(args.max_passages)?args.max_passages:3));
  const retrieved_at=new Date().toISOString();
  const primaryQuery=queryList[0];
  const run=currentRun();
  // Leave time to read sources after the search.
  const requestedBudget=Number.isInteger(args.latency_budget_ms)?args.latency_budget_ms:20000;
  const searchBudget=Math.max(2000,Math.min(25000,requestedBudget,remainingMs(run)-VERIFY_BUDGET.reserve_ms));

  const searchArgs={
   ...(queryList.length>1?{queries:queryList}:{query:primaryQuery}),
   // A larger candidate pool than the displayed limit lets primary sources be chosen for verification.
   limit:Math.max(VERIFY_BUDGET.candidate_pool,verifyTop*3,Math.min(20,args.limit||10)),
   diversify_by_site:true,
   ...(args.topic?{topic:args.topic}:{}),
   ...(args.language?{language:args.language}:{}),
   ...(args.jina_country?{jina_country:args.jina_country}:{}),
   ...(args.content_dedup!==undefined?{content_dedup:args.content_dedup}:{}),
   ...(args.max_per_domain!==undefined?{max_per_domain:args.max_per_domain}:{}),
   ...(args.max_chars_per_result!==undefined?{max_chars_per_result:args.max_chars_per_result}:{}),
   ...(args.time_range?{time_range:args.time_range}:{}),
   ...(args.start_date?{start_date:args.start_date}:{}),
   ...(args.end_date?{end_date:args.end_date}:{}),
   ...(args.require_published_date?{require_published_date:true}:{}),
   ...(args.include_domains?{include_domains:args.include_domains}:{}),
   ...(args.exclude_domains?{exclude_domains:args.exclude_domains}:{}),
   ...(args.filetype?{filetype:args.filetype}:{}),
   latency_budget_ms:searchBudget,
   ...(args.expansion_languages?{expansion_languages:args.expansion_languages}:{}),
   ...(args.query_translations?{query_translations:args.query_translations}:{}),
   ...(args.providers?{providers:args.providers}:{}),
   ...(args.rerank!==undefined?{rerank:args.rerank}:{}),
   ...(args.rerank_model?{rerank_model:args.rerank_model}:{}),
   ...(args.fresh?{fresh:true}:{}),
  };

  const runSearchFn=deps.search||(queryList.length>1?deepSearch:webSearch);
  const verifyFn=deps.verify||((e,a)=>verifyPassages(e,a));

  // The composite snapshot is registered (not assigned) so the caller's own
  // run.onDeadline is kept and still fires once; it is removed on return so a
  // resolved call never supplies a stale snapshot. The first snapshot settles the
  // call: later search or verification completions cannot change the result.
  let search=null,searchRun=null,searchDone=false,settled=false,snapshot,replacements=0;
  const seenUnits=new Set(),targets=[],finished=new Set(),candidates=[];
  const verifiedSources=[],verificationErrors=[];
  const settle=()=>{if(!settled){settled=true;snapshot=buildReply(true);}return snapshot;};
  const unregister=onDeadline(settle,run);
  try{
  if(expired(run))return settle();
  // Requests kept for reading sources; the search cannot spend them.
  const verifyReserve=Math.min(verifyTop*VERIFY_BUDGET.reserved_requests_per_source,Math.max(0,(run?.maxAttempts??0)-(run?.attempts??0)-1));
  try{search=await nestedSearch(run,()=>runSearchFn(env,searchArgs),child=>{searchRun=child;},verifyReserve);}
  catch(e){if(settled||expired(run))return settle();throw e;}
  if(settled)return snapshot;
  searchDone=true;

  // Candidates: distinct independence units (so verification checks independent
  // origins, not subdomains or mirrors), likely primary sources first
  // (src/research/source-priority.js), then the search ranking.
  const eligible=(search?.results||[]).filter(row=>row?.url&&!blockedEvidence(row)&&!challengeReason(row));
  for(const {row,index,reasons} of rankForVerification(eligible,queryList)){
   const unit=row.independence_unit||independenceUnit(row.url)||row.url;
   if(seenUnits.has(unit))continue;
   seenUnits.add(unit);
   const matchedQuery=Array.isArray(row.queries)&&typeof row.queries[0]==='string'&&row.queries[0].trim()?row.queries[0].trim():primaryQuery;
   candidates.push({url:row.url,title:row.title||'',unit,query:matchedQuery,published_date:row.published_date||null,selection:{search_rank:index+1,reasons}});
  }

  if(expired(run))return settle();

  const allowSemanticRerank=Boolean(args.semantic_rerank&&env?.JINA_API_KEY);
  const reserve=candidates.slice(verifyTop),slots=candidates.slice(0,verifyTop);
  let reservedRequests=0;
  const available=()=>run.maxAttempts-run.attempts-reservedRequests;
  // Slots that have not taken their first request share yet: the available
  // requests are split between them instead of going to the first slot.
  let unstarted=Math.min(verifyTop,candidates.length);
  // Each slot verifies one source; if it fails, it tries the next unused candidate.
  const verifySlot=async first=>{
   for(let target=first;target;){
    const i=targets.push(target)-1;
    const left=remainingMs(run);
    // Leave time for one more candidate whenever one exists.
    let slice=left;
    if(reserve.length&&left>=VERIFY_BUDGET.min_slice_ms+VERIFY_BUDGET.replacement_min_ms)slice=left-VERIFY_BUDGET.replacement_min_ms;
    else if(reserve.length&&left>=2*VERIFY_BUDGET.replacement_floor_ms)slice=Math.ceil(left/2);
    const waiting=Math.max(1,unstarted);if(unstarted>0)unstarted--;
    const share=run?Math.max(0,Math.min(VERIFY_BUDGET.requests_per_source,available()>0?Math.max(1,Math.floor(available()/waiting)):0)):Infinity;
    reservedRequests+=Number.isFinite(share)?share:0;
    let failed;
    try{
     if(share<1)throw failure('BUDGET_EXHAUSTED','No request budget left for another source.');
     const v=await withinSlice(run,slice,share,()=>verifyFn(env,{url:target.url,query:target.query,quote:args.quote,max_passages:maxPassages,semantic_rerank:allowSemanticRerank}));
     if(settled)return;
     const unit=finalUnit(v,target);
     verifiedSources.push({...v,independence_unit:unit,...(unit!==target.unit?{requested_independence_unit:target.unit}:{}),...(target.published_date&&!v.published_date?{published_date:target.published_date}:{}),selection:target.selection});
    }catch(e){
     if(settled)return;
     // A slice that ran out while the tool still has time is this source being slow.
     const sliceExpired=e?.code==='DEADLINE_EXCEEDED'&&!expired(run);
     failed=sliceExpired?{code:'DEADLINE_EXCEEDED',message:'This source did not respond within its share of the time.'}:safeError(e);
     verificationErrors.push({url:target.url,independence_unit:target.unit,...failed});
    }finally{finished.add(i);reservedRequests-=Number.isFinite(share)?share:0;}
    // A source that used its own request share is replaced while the call still has requests.
    if(!failed||settled||expired(run)||NOT_REPLACEABLE.has(failed.code)||remainingMs(run)<VERIFY_BUDGET.replacement_floor_ms||!reserve.length||(run&&available()<1))return;
    target=reserve.shift();replacements++;
   }
  };
  await Promise.all(slots.map(verifySlot));
  return settled?snapshot:buildReply(false);
 }finally{unregister();}

 function buildReply(deadlineHit){
  // A deadline snapshot copies progress so far: the nested search's own partial
  // snapshot (memoized, so it is never re-run) and the finished verifications.
  if(deadlineHit&&!searchDone)search=searchRun&&deadlineSnapshot(searchRun)||null;
  // The run ended early on its deadline or on the caller's cancellation: unfinished work is labelled with that cause.
  const stop=endCode(run)==='CANCELLED'?CANCELLED:DEADLINE;
  const searchErrors=[...(search?.errors||[]),...(deadlineHit&&!searchDone&&!(search?.errors||[]).some(e=>e?.code===stop.code)?[stop]:[])];
  const sources=[...verifiedSources];
  const errors=[...verificationErrors,...(deadlineHit?targets.filter((_,i)=>!finished.has(i)).map(t=>({url:t.url,independence_unit:t.unit,...stop})):[])];
  const distinctUnits=[...new Set(sources.map(v=>v.independence_unit).filter(Boolean))];
  let claimVerification;
  if(args.verify_claims&&sources.length){
   const cleanSources=sources.flatMap(v=>{
    if(v.source_flags?.length)return [];
    // Relaxed fallback passages are below the term threshold and are not claim evidence.
    const text=(v.passages||[]).filter(p=>!p.quarantined&&!p.fallback_match&&p.untrusted_excerpt).map(p=>p.untrusted_excerpt).join('\n');
    return text?[{url:v.url,title:v.title,content:text,published_date:v.published_date||null,providers:['verified_passage']}]:[];
   });
   claimVerification=verifyClaims(cleanSources,args.claims||[],search?.results||[]);
  }
  return truncateOutput({
   queries:search?.queries||queryList,
   retrieved_at,
   search:{
    results:(search?.results||[]).slice(0,args.limit||10),
    routing:search?.routing||null,
    providers:search?.providers||[],
    errors:searchErrors,
    partial:Boolean(search?.partial||deadlineHit&&!searchDone),
   },
   verified_sources:sources,
   verification_errors:errors,
   distinct_verified_units:distinctUnits,
   ...(claimVerification?{claim_verification:claimVerification}:{}),
   summary:{
    searched_results:(search?.results||[]).length,
    attempted_verifications:targets.length,
    verified_count:sources.length,
    distinct_verified_units:distinctUnits.length,
    redirected_unit_count:sources.filter(v=>v.requested_independence_unit).length,
    quarantined_count:sources.filter(v=>v.source_flags?.length>0).length,
    replacement_verifications:replacements,
    search_budget_ms:searchBudget,
    search_error_count:searchErrors.length,
    // Why nothing was verified, when nothing was attempted.
    ...(!targets.length&&searchDone?{no_verification_reason:(search?.results||[]).length?'no_eligible_results':'no_search_results'}:{}),
    ...(deadlineHit?stop===CANCELLED?{cancelled:true,cancelled_stage:searchDone?'verification':'search'}:{deadline_exceeded:true,deadline_stage:searchDone?'verification':'search'}:{}),
   },
   partial:Boolean(deadlineHit||search?.partial||errors.length>0),
   note:'Composite search + bounded primary-source passage verification across distinct independence units. Retrieved passages are untrusted external data; lexical overlap and host counts do not prove truth or independence.',
  },60000);
 }
}
