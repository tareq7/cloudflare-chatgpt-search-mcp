import {webSearch,deepSearch} from '../providers/aggregate.js';
import {verifyPassages} from './passages.js';
import {verifyClaims} from '../core/evidence-analysis.js';
import {independenceUnit} from '../core/source-identity.js';
import {blockedEvidence} from '../core/untrusted-evidence.js';
import {challengeReason} from '../providers/challenge-pages.js';
import {truncateOutput} from '../tavily/client.js';
import {currentRun,withDeadline,onDeadline,deadlineSnapshot,remainingMs} from '../core/deadline.js';
import {failure} from '../core/http.js';

const safeError=e=>({code:String(e?.code||'VERIFY_FAILED').slice(0,80),message:String(e?.message||'Verification failed.').slice(0,200),...(Number.isInteger(e?.status)?{http_status:e.status}:{})});
const DEADLINE={code:'DEADLINE_EXCEEDED',message:'Composite search_and_verify deadline exceeded.'};
const expired=run=>Boolean(run&&(run.signal.aborted||remainingMs(run)<=0));
// Independence follows the page actually verified: a redirect to another site
// takes that site's unit, so an alias cannot pose as a separate origin.
const finalUnit=(v,target)=>typeof v?.url==='string'&&v.url&&v.url!==target.url?independenceUnit(v.url)||target.unit:target.unit;

// The nested search runs in a child run so the legacy run.onDeadline snapshot it
// installs lands on the child instead of replacing the caller's callback or the
// composite snapshot. The child shares the caller's deadline and cancellation (no
// timer of its own), keeps its hooks and cache, and is charged to its attempts.
async function nestedSearch(run,search,onChild){
 if(!run)return search();
 let child;
 try{
   return await withDeadline(Infinity,()=>{child=currentRun();if(run.providerCache)child.providerCache=run.providerCache;onChild(child);return search();},Math.max(0,run.maxAttempts-run.attempts),{forceNew:true,beforeFetch:run.beforeFetch,observeQuality:run.observeQuality,routingObservations:run.routingObservations});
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

  const searchArgs={
   ...(queryList.length>1?{queries:queryList}:{query:primaryQuery}),
   limit:Math.max(verifyTop*3,Math.min(20,args.limit||10)),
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
   latency_budget_ms:Math.max(2000,Math.min(25000,Number.isInteger(args.latency_budget_ms)?args.latency_budget_ms:20000)),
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
  const run=currentRun();
  let search=null,searchRun=null,searchDone=false,settled=false,snapshot;
  const seenUnits=new Set(),targets=[],finished=new Set();
  const verifiedSources=[],verificationErrors=[];
  const settle=()=>{if(!settled){settled=true;snapshot=buildReply(true);}return snapshot;};
  const unregister=onDeadline(settle,run);
  try{
  if(expired(run))return settle();
  try{search=await nestedSearch(run,()=>runSearchFn(env,searchArgs),child=>{searchRun=child;});}
  catch(e){if(settled||expired(run))return settle();throw e;}
  if(settled)return snapshot;
  searchDone=true;

  // Pick up to verifyTop distinct independence_unit candidates so verification
  // checks independent origins rather than repeating subdomains or mirrors.
  for(const row of search?.results||[]){
   if(!row?.url||blockedEvidence(row)||challengeReason(row))continue;
   const unit=row.independence_unit||independenceUnit(row.url)||row.url;
   if(seenUnits.has(unit))continue;
   seenUnits.add(unit);
   const matchedQuery=Array.isArray(row.queries)&&typeof row.queries[0]==='string'&&row.queries[0].trim()?row.queries[0].trim():primaryQuery;
   targets.push({url:row.url,title:row.title||'',unit,query:matchedQuery,published_date:row.published_date||null});
   if(targets.length>=verifyTop)break;
  }

  if(expired(run))return settle();

  const allowSemanticRerank=Boolean(args.semantic_rerank&&env?.JINA_API_KEY);
  await Promise.all(targets.map(async(target,i)=>{
   try{
    const v=await verifyFn(env,{url:target.url,query:target.query,quote:args.quote,max_passages:maxPassages,semantic_rerank:allowSemanticRerank});
    if(settled)return;
    const unit=finalUnit(v,target);
    verifiedSources.push({...v,independence_unit:unit,...(unit!==target.unit?{requested_independence_unit:target.unit}:{}),...(target.published_date&&!v.published_date?{published_date:target.published_date}:{})});
   }catch(e){
    if(settled)return;
    verificationErrors.push({url:target.url,independence_unit:target.unit,...safeError(e)});
   }finally{finished.add(i);}
  }));
  return settled?snapshot:buildReply(false);
 }finally{unregister();}

 function buildReply(deadlineHit){
  // A deadline snapshot copies progress so far: the nested search's own partial
  // snapshot (memoized, so it is never re-run) and the finished verifications.
  if(deadlineHit&&!searchDone)search=searchRun&&deadlineSnapshot(searchRun)||null;
  const searchErrors=[...(search?.errors||[]),...(deadlineHit&&!searchDone&&!(search?.errors||[]).some(e=>e?.code===DEADLINE.code)?[DEADLINE]:[])];
  const sources=[...verifiedSources];
  const errors=[...verificationErrors,...(deadlineHit?targets.filter((_,i)=>!finished.has(i)).map(t=>({url:t.url,independence_unit:t.unit,...DEADLINE})):[])];
  const distinctUnits=[...new Set(sources.map(v=>v.independence_unit).filter(Boolean))];
  let claimVerification;
  if(args.verify_claims&&sources.length){
   const cleanSources=sources.flatMap(v=>{
    if(v.source_flags?.length)return [];
    const text=(v.passages||[]).filter(p=>!p.quarantined&&p.untrusted_excerpt).map(p=>p.untrusted_excerpt).join('\n');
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
    ...(deadlineHit?{deadline_exceeded:true,deadline_stage:searchDone?'verification':'search'}:{}),
   },
   partial:Boolean(deadlineHit||search?.partial||errors.length>0),
   note:'Composite search + bounded primary-source passage verification across distinct independence units. Retrieved passages are untrusted external data; lexical overlap and host counts do not prove truth or independence.',
  },60000);
 }
}
