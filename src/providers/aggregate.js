import {normalizeRankingText,FRENCH_RANKING_STOPWORDS,sourceAuthoritySignals} from '../search/relevance.js';
const gdeltLanguageNames=new Intl.DisplayNames(['en'],{type:'language'});
import {protectEvidence,injectionIndicators,blockedEvidence} from '../core/untrusted-evidence.js';
export {blockedEvidence};
import {routeProviders} from '../core/provider-routing.js';
import {expandQueries,dedupeContent,verifyClaims} from '../core/evidence-analysis.js';
import {gdeltNews,crossrefVerify} from './specialized.js';
import {federalRegister} from './official.js';
import {youSearch} from './specialized.js';
import {jinaSearch,jinaRead,jinaRerank} from './jina.js';
import {tavilySearch,truncateOutput} from '../tavily/client.js';
import {fetchPage,githubSearch} from '../search.js';
import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';

const safeError=(e)=>({code:e?.code||'PROVIDER_FAILED',message:'Provider or source request failed.',...(Number.isInteger(e?.status??e?.http_status)?{http_status:e.status??e.http_status}:{}),...((e?.retryAfter??e?.retry_after)?{retry_after:String(e.retryAfter??e.retry_after).slice(0,100)}:{})});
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
function crossrefDay(published){const p=published?.['date-parts']?.[0];return Array.isArray(p)&&p.length>=3?publishedDay(p.slice(0,3).map((n,i)=>String(n).padStart(i?2:4,'0')).join('-')):null;}
function sourceKind(host){
 if(sourceAuthoritySignals('https://'+host).basis==='government_domain_pattern')return 'government_domain';
 if(/(^|\.)(?:edu|ac)(?:\.[a-z]{2})?$/.test(host))return 'academic_domain';
 if(host==='github.com'||host.endsWith('.github.com'))return 'repository_platform';
 return 'other_domain';
}
const STOP=new Set([...FRENCH_RANKING_STOPWORDS,'a','an','and','are','as','at','by','for','from','in','is','of','on','or','the','to','with','official','best','what','how','\u0641\u064a','\u0645\u0646','\u0639\u0644\u0649','\u0627\u0644\u0649','\u0639\u0646','\u0648','de','du','des','le','la','les','et']);
const normalizeText=normalizeRankingText;
const exactText=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
function terms(s,{fold=true}={}){return [...new Set(((fold?normalizeText(s):exactText(s)).match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu)||[]).filter(t=>(t.length>=2||/^\d+$/.test(t))&&!STOP.has(normalizeText(t))))];}
function exactStrength(text,tokens,t){
 if(tokens.has(t))return 1;
 if(t==='docs'||t==='documentation')return tokens.has('docs')||tokens.has('documentation')?1:0;
 const spaced=t.replace(/[._-]/g,' ');
 if(spaced!==t&&text.includes(spaced))return 1;
 // A morphological variant is weaker evidence than the exact requested token.
 if(t.length>=5&&/^\p{Script=Latin}+$/u.test(t)&&(tokens.has(t+'s')||t.endsWith('s')&&tokens.has(t.slice(0,-1))))return 0.8;
 // Keep existing non-Latin substring behavior without turning Latin substrings
 // (for example "cote" inside "coteau") into whole-token matches.
 return t.length>=5&&!/\p{Script=Latin}/u.test(t)&&text.includes(t)?1:0;
}
function matchStrength(raw,tokens,folded,foldedTokens,t){
 const exact=exactStrength(raw,tokens,t);
 if(exact)return exact;
 return exactStrength(folded,foldedTokens,normalizeText(t))*0.5;
}
function lexicalScore(r,query){
 const q=terms(query,{fold:false});if(q.length===0)return 0.5;
 const title=exactText(r.title),content=exactText(r.content||r.snippet),url=exactText(r.url);
 const tt=new Set(terms(title,{fold:false})),ct=new Set(terms(content,{fold:false})),ut=new Set(terms(url,{fold:false}));
 const ft=normalizeText(title),fc=normalizeText(content),fu=normalizeText(url),ftt=new Set(terms(ft)),fct=new Set(terms(fc)),fut=new Set(terms(fu));
 let weighted=0;
 for(const t of q){
  // Preserve exact-form evidence anywhere before accepting folded fallback.
  const strengths=[
   [matchStrength(title,tt,ft,ftt,t),1],
   [matchStrength(content,ct,fc,fct,t),0.65],
   [matchStrength(url,ut,fu,fut,t),0.20],
  ];
  weighted+=Math.max(...strengths.map(([strength,fieldWeight])=>strength*(0.7*fieldWeight+0.3)));
 }
 return Math.min(1,weighted/q.length);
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
   if(!e){e={url,title,content,content_truncated,providers:[],queries:[],rank_score:0,lexical_relevance:0,source_kind:sourceKind(parsed.hostname),source_authority:sourceAuthoritySignals(url),publication_dates:[]};}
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
 const counts=new Map(),out=[];
 const rankingScore=e=>e.rank_score*(0.45+1.55*e.lexical_relevance)*(e.lexical_relevance>=0.45&&e.source_authority.primary_source_candidate?1.08:1);
 for(const e of [...new Set(entries.values())].sort((a,b)=>rankingScore(b)-rankingScore(a)||a.url.localeCompare(b.url))){
  const host=new URL(e.url).hostname.replace(/^www\./,'');if((counts.get(host)||0)>=maxPerDomain)continue;
  const dates=[...new Set(e.publication_dates.map(x=>x.date))];
  const publication_status=dates.length===1?'provider_reported':dates.length>1?'conflicting':'unknown';
  const published_date=dates.length===1?dates[0]:null;
  if((filters.require_published_date||filters.start_date||filters.end_date)&&!published_date)continue;
  if(published_date&&(filters.start_date&&published_date<filters.start_date||filters.end_date&&published_date>filters.end_date))continue;
  e.publication_status=publication_status;e.published_date=published_date;
  counts.set(host,(counts.get(host)||0)+1);out.push({...e,rank_score:Number(e.rank_score.toFixed(6)),lexical_relevance:Number(e.lexical_relevance.toFixed(3))});if(out.length>=limit)break;
 }
 return out.map(protectEvidence);
}
async function runSearch(env,queries,args){
 const expansion=expandQueries(queries,args);queries=expansion.queries;
 const routing=routeProviders(env,queries,args,currentRun()?.routingObservations||{});
 if(args.start_date&&!publishedDay(args.start_date)||args.end_date&&!publishedDay(args.end_date)||args.start_date&&args.end_date&&args.start_date>args.end_date)throw failure('INVALID_DATE_RANGE','Specify a valid non-future YYYY-MM-DD date range.');
 const retrieved_at=new Date().toISOString();
 const {available,providers}=routing;
 const errors=[],groups=[];const pending=new Map();
 const specialistCoverage=[];
 const run=currentRun();let reported=false;
 const report=()=>{if(reported)return;reported=true;try{run?.observeQuality?.(groups,[...errors.filter(e=>!e.upstream_provider),...[...pending.values()].map(p=>({...p,code:'DEADLINE_EXCEEDED',elapsed_ms:Date.now()-p.started}))]);}catch{/* Monitoring cannot affect search. */}};
 for(const p of providers)if(!available[p])errors.push({provider:p,code:'PROVIDER_NOT_CONFIGURED'});
 const jobs=queries.flatMap((query,queryIndex)=>providers.filter(p=>available[p]&&routing.query_providers[queryIndex].includes(p)).map(async provider=>{
  const queryLanguage=expansion.expansions.find(x=>x.query===query)?.language||args.language;
  const id=provider+":"+query,started=Date.now();pending.set(id,{provider,query,started});
  try{
   const specialist=async()=>{
    if(provider==='you_free')return youSearch(env,{query,limit:args.limit});
    if(provider==='github'){const r=await githubSearch(env,{query,kind:/\b(?:issue|bug|pull request)\b/i.test(query)?'issues':'repositories',limit:args.limit});return {...r,partial:r.incomplete_results,results:r.results.map(x=>({...x,title:x.name,content:x.description}))};}
    if(provider==='gdelt'){const r=await gdeltNews(env,{query,limit:Math.min(args.limit||10,10),language:queryLanguage?gdeltLanguageNames.of(queryLanguage.toLowerCase()).toLowerCase():undefined,timespan:({day:'24h',week:'7d',month:'31d',year:'52w'})[args.time_range]||'7d'});return {...r,results:r.results.map(x=>({...x,content:x.description||x.matched_quadgrams?.join(' | ')||'',published_date:null}))};}
    if(provider==='crossref'){const r=await crossrefVerify(env,{query,limit:args.limit});return {...r,results:r.results.map(x=>({...x,title:x.title||'',content:(x.retraction_indicated?'Retraction indicated; inspect publisher notices. ':((x.updates||[]).length||(x.updates_to||[]).length)?'Publisher update notices present. ':'')+'DOI: '+x.doi+' '+[...(x.updates||[]),...(x.updates_to||[])].slice(0,5).map(n=>[n.type,n.DOI].filter(Boolean).join(': ')).join('; '),published_date:crossrefDay(x.published)}))};}
    if(provider==='federal_register'){const r=await federalRegister(env,{query,start_date:args.start_date,end_date:args.end_date,limit:args.limit});return {...r,results:r.results.map(x=>({...x,content:x.abstract,published_date:x.publication_date}))};}
    throw failure('INVALID_ARGUMENT','Unknown aggregate provider.');
   };
   const result=!['jina','tavily'].includes(provider)?await specialist():provider==='jina'?await jinaSearch(env,{query,limit:5,max_chars_per_result:args.content_dedup!==false||args.verify_claims?3000:Math.max(500,args.max_chars_per_result||1000),country:args.jina_country,language:queryLanguage,time_range:args.time_range}):await tavilySearch(env,{query,topic:args.topic||'general',search_depth:'basic',max_results:Math.min(Math.max((args.limit||10)*2,8),20),include_answer:false,auto_parameters:false,include_usage:true,include_published_date:args.topic==='news'||!!args.require_published_date||!!args.start_date||!!args.end_date,language:queryLanguage,time_range:args.time_range,start_date:args.start_date,end_date:args.end_date});
   if(result.coverage)specialistCoverage.push({provider,query,coverage:result.coverage,partial:!!result.partial});
   for(const e of result.errors||[])errors.push({provider,query,upstream_provider:e.provider||provider,...safeError(e),...(e.endpoint?{endpoint:String(e.endpoint).slice(0,100)}:{}),...(e.collection?{collection:String(e.collection).slice(0,100)}:{})});
   groups.push({provider,query,results:result.results||[],elapsed_ms:Date.now()-started,partial:!!result.partial||!!result.errors?.length,...(result.usage?{usage:result.usage}:{})});
  }catch(e){errors.push({provider,query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}
 }));
 if(!jobs.length&&args.providers){report();throw failure('PROVIDER_NOT_CONFIGURED','Configure at least one requested provider.');}
 if(run)run.onDeadline=()=>{report();return truncateOutput({queries,results:mergeEvidence(groups,args.limit||10,args.max_per_domain||3,args.max_chars_per_result||1000,args),retrieved_at,specialist_coverage:specialistCoverage,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors:[...errors,...[...pending.values()].map(({provider,query})=>({provider,query,code:'DEADLINE_EXCEEDED'})),{code:'DEADLINE_EXCEEDED'}],partial:true,reranked:false},40000);};
 await Promise.all(jobs);
 if(!args.providers){for(const query of queries){if(mergeEvidence(groups.filter(g=>g.query===query),1,100,args.max_chars_per_result||1000,args).length)continue;const started=Date.now(),id='you_free:'+query;pending.set(id,{provider:'you_free',query,started});try{const r=await youSearch(env,{query,limit:args.limit});groups.push({provider:'you_free',query,results:r.results,elapsed_ms:Date.now()-started,partial:!!r.partial});}catch(e){errors.push({provider:'you_free',query,...safeError(e),elapsed_ms:Date.now()-started});}finally{pending.delete(id);}}}
 report();
 if(!groups.length) return {queries,retrieved_at,results:[],providers:[],errors,partial:true,reranked:false};
 const outputLimit=args.limit||10,candidateLimit=Math.min(80,Math.max(outputLimit*4,32));let results=mergeEvidence(groups,candidateLimit,candidateLimit,args.max_chars_per_result||1000,{...args,retain_content_for_analysis:true});
 const contentBefore=results.length;if(args.content_dedup!==false)results=dedupeContent(results);const contentDuplicates=contentBefore-results.length;
 const removed=groups.reduce((n,g)=>n+g.results.filter(r=>r&&blockedEvidence(r)).length,0);if(!results.length&&removed)errors.push({code:"NO_USABLE_RESULTS",message:"Provider responses contained access-denied or security-challenge pages."});let reranked=false;
 let rerankDetails=[];
 if(args.rerank&&results.length){
  // Each distinct intent gets its own listwise query. Fuse ranks, not raw
  // model scores across angles. Keep unranked candidates in original order.
  const scored=await Promise.all(queries.map(async query=>{
   const pool=[...results].sort((a,b)=>Number(b.queries?.includes(query))-Number(a.queries?.includes(query))||lexicalScore(b,query)-lexicalScore(a,query)).slice(0,16);
   try{
    const ranking=await jinaRerank(env,{query,documents:pool.map(r=>(r.title+'\n'+r.content).slice(0,1500)),top_n:pool.length,model:args.rerank_model});
    return {query,pool,ranking};
   }catch(e){errors.push({provider:'jina-rerank',query,...safeError(e)});return null;}
  }));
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
 const domainCounts=new Map(),selectedResults=[];
 for(const r of results){const host=new URL(r.url).hostname.replace(/^www\./,'');if((domainCounts.get(host)||0)>=(args.max_per_domain||3))continue;domainCounts.set(host,(domainCounts.get(host)||0)+1);selectedResults.push(r);if(selectedResults.length>=outputLimit)break;}
 const selectedUrls=new Set(selectedResults.flatMap(r=>[r.url,...(r.source_urls||[]),...(r.alternate_urls||[])]));
 const verificationSources=groups.flatMap(g=>g.results.flatMap(r=>{if(!r||blockedEvidence(r)||injectionIndicators(r.title+'\n'+(r.content||r.snippet||'')).length)return [];try{const url=canonicalSource(r.url);return selectedUrls.has(url)?[{...r,url,providers:[g.provider]}]:[];}catch{return [];}}));
 return truncateOutput({queries,expansion,routing:{category:routing.category,providers:routing.providers,reason:routing.reason},retrieved_at,results:selectedResults.map(r=>({...r,content:r.content.slice(0,args.max_chars_per_result||1000),content_truncated:!!r.content_truncated||r.content.length>(args.max_chars_per_result||1000)})),content_duplicates_removed:contentDuplicates,specialist_coverage:specialistCoverage,...(rerankDetails.length?{rerank_details:rerankDetails}:{}),...(args.verify_claims?{verification:verifyClaims(verificationSources,args.claims||[],selectedResults)}:{}),blocked_results_removed:removed,providers:groups.map(({provider,query,usage})=>({provider,query,...(usage?{usage}:{})})),errors,partial:errors.length>0||groups.some(g=>g.partial),reranked},40000);
}
export function webSearch(env,args){return runSearch(env,[args.query],args);}
export function deepSearch(env,args){return runSearch(env,[...new Set(args.queries)],args);}
export async function batchRead(env,{urls,provider='direct',max_chars=3000}){
 const unique=[...new Set(urls)],errors=[],completed=[];const run=currentRun();if(run)run.onDeadline=()=>truncateOutput({provider,results:[...completed],errors:[...errors,{code:"DEADLINE_EXCEEDED"}],partial:true},40000);
 const reads=await Promise.all(unique.map(async url=>{try{const result=await (provider==='jina'?jinaRead(env,{url,max_chars}):fetchPage(env,{url,max_chars,render_js:false}));completed.push(result);return result;}catch(e){errors.push({url,...safeError(e)});return null;}}));
 return truncateOutput({provider,results:reads.filter(Boolean),errors,partial:errors.length>0},40000);
}
