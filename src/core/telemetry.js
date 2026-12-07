import {isCancellation} from './cancellation.js';
// Pure, bounded, low-cardinality operational telemetry. No queries, URLs,
// titles, content, hosts or provider payloads enter any value returned here.
// Every dimension is drawn from a fixed enumeration so storage stays bounded.

// Traffic classes. `production` is ordinary owner traffic on a deployed origin.
// `synthetic` is deliberate smoke/acceptance/replay traffic. `test` is any
// coordinator without a public origin (Miniflare, unit tests, local runs).
// `legacy_unclassified` labels rows recorded before classes existed; they were
// never separated and are never presented as production.
export const TRAFFIC_CLASSES=Object.freeze(['production','synthetic','test']);
export const LEGACY_TRAFFIC='legacy_unclassified';
export const TRAFFIC_HEADER='x-search-mcp-traffic';

// Deployment-level class. An explicit binding may only name a known class;
// anything else falls back to origin-based detection.
// The checked-in wrangler template ships a placeholder origin; it is local development, never production.
const PLACEHOLDER_ORIGIN=/^https:\/\/your-worker\.your-subdomain\.workers\.dev\/?$/i;
export function baseTraffic(env={}){
 const configured=String(env.TELEMETRY_TRAFFIC_CLASS||'').trim().toLowerCase();
 if(TRAFFIC_CLASSES.includes(configured))return configured;
 const origin=String(env.PUBLIC_ORIGIN||'').trim();
 return origin&&!PLACEHOLDER_ORIGIN.test(origin)?'production':'test';
}
// A request may only DOWNGRADE itself to synthetic. It can never claim to be
// production, so a header cannot inject data into production statistics.
export function requestTraffic(base,header){
 const value=String(header||'').trim().toLowerCase();
 return value==='synthetic'?'synthetic':base;
}

// Fixed latency bucket upper bounds (inclusive) in milliseconds. The final
// bucket is overflow (> last bound). Twelve integer columns per row.
export const LATENCY_BOUNDS_MS=Object.freeze([100,250,500,1000,2500,5000,10000,20000,30000,60000,120000]);
export const LATENCY_BUCKETS=LATENCY_BOUNDS_MS.length+1;
export const BUCKET_COLUMNS=Object.freeze(Array.from({length:LATENCY_BUCKETS},(_,i)=>'b'+i));
export function latencyBucket(ms){
 const value=Number.isFinite(ms)?Math.max(0,ms):0;
 for(let i=0;i<LATENCY_BOUNDS_MS.length;i++)if(value<=LATENCY_BOUNDS_MS[i])return i;
 return LATENCY_BOUNDS_MS.length;
}
// Quantiles from a histogram are only known to lie at or below a bucket bound.
// Overflow quantiles are reported as null with an explicit flag, never guessed.
// Below 100 observations the 99th percentile is decided by a single request.
export const SMALL_SAMPLE_COUNT=100;
export function histogramSummary(buckets){
 const counts=Array.from({length:LATENCY_BUCKETS},(_,i)=>Math.max(0,Number(buckets?.[i])||0));
 const count=counts.reduce((a,b)=>a+b,0);
 const quantile=q=>{
  if(!count)return null;const target=Math.ceil(q*count);let cumulative=0;
  for(let i=0;i<counts.length;i++){cumulative+=counts[i];if(cumulative>=target)return i<LATENCY_BOUNDS_MS.length?LATENCY_BOUNDS_MS[i]:null;}
  return null;
 };
 const p50=quantile(.5),p95=quantile(.95),p99=quantile(.99);
 // Values are bucket upper bounds, never exact latencies (quantile_basis). Fewer than
 // SMALL_SAMPLE_COUNT observations cannot support a P95 or P99: small_sample says so.
 return {count,p50_le_ms:p50,p95_le_ms:p95,p99_le_ms:p99,overflow:counts[LATENCY_BOUNDS_MS.length],quantile_exceeds_max_bound:count>0&&(p50===null||p95===null||p99===null),
  quantile_basis:'histogram_bucket_upper_bound',small_sample:count<SMALL_SAMPLE_COUNT};
}
export function bucketLabels(){return [...LATENCY_BOUNDS_MS.map(b=>'le_'+b),'gt_'+LATENCY_BOUNDS_MS.at(-1)];}

// Classified tool outcomes. Unknown or uncoded errors are reported as
// `unclassified_error` rather than being folded into a confident class.
export const OUTCOME_CLASSES=Object.freeze(['success','partial','empty','cache_hit','skipped','invalid_request','busy','timeout','rate_limited','auth_or_quota','upstream_error','unclassified_error']);
// A caller's cancellation is neither a success nor a tool or provider failure.
const SKIPPED=new Set(['CANCELLED','PROVIDER_NOT_CONFIGURED','PROVIDER_DISABLED','PROVIDER_COOLDOWN','PROVIDER_RECOVERING','SERVICE_DISABLED','JINA_KEY_REQUIRED']);
const INVALID=new Set(['INVALID_ARGUMENT','INVALID_DATE_RANGE','INVALID_RESERVATION','INVALID_CURSOR','INVALID_RANGE','INVALID_COLLECTION','INVALID_RERANK_MODEL','INVALID_WARC_REFERENCE','UNKNOWN_TOOL','UNSUPPORTED_QUERY','URL_BLOCKED','IDEMPOTENCY_CONFLICT','SEMANTIC_POOL_TOO_SMALL','RESEARCH_NOT_FOUND']);
// Admission/capacity rejections are availability signals, not tool quality: they
// share the `busy` class and are never counted as timeouts or extraction attempts.
const BUSY=new Set(['BUSY','ADMISSION_RETRY','ADMISSION_TIMEOUT','RESEARCH_BUSY']);
const TIMEOUT=new Set(['DEADLINE_EXCEEDED']);
const QUOTA=new Set(['QUOTA_EXHAUSTED','BUDGET_EXHAUSTED','JINA_AUTH_FAILED','JINA_CREDITS_EXHAUSTED','RESEARCH_STORAGE_FULL']);
const CACHED=new Set(['hit','hit_partial','coalesced']);
export function classifyError(error){
 if(isCancellation(error))return 'skipped';
 const code=typeof error?.code==='string'?error.code:'';
 const status=Number.isInteger(error?.status)?error.status:Number.isInteger(error?.http_status)?error.http_status:undefined;
 if(SKIPPED.has(code))return 'skipped';
 if(INVALID.has(code))return 'invalid_request';
 if(BUSY.has(code))return 'busy';
 if(TIMEOUT.has(code))return 'timeout';
 if(status===429||/RATE_LIMITED$/.test(code))return 'rate_limited';
 if(code==='SOURCE_ACCESS_RESTRICTED'||code==='SOURCE_BLOCKED')return 'upstream_error';
 if(QUOTA.has(code)||status===401||status===402||status===403)return 'auth_or_quota';
 // Tavily plan (432) and pay-as-you-go (433) limits; these statuses are Tavily-specific.
 if((status===432||status===433)&&code.startsWith('TAVILY_HTTP_'))return 'auth_or_quota';
 if(!code||code==='TOOL_FAILED')return 'unclassified_error';
 return 'upstream_error';
}
export function classifyOutcome(value,error){
 if(error)return classifyError(error);
 if(!value||typeof value!=='object')return 'unclassified_error';
 if(CACHED.has(value.cache?.status))return 'cache_hit';
 // Every provider failed: no usable coverage is a failure, not a partial success (D12, FI-01).
 if(value.no_results_reason==='sources_failed')return 'upstream_error';
 if(value.partial||value.incomplete_results||value.errors?.length||value.failed_results?.length)return 'partial';
 if(Array.isArray(value.results)&&value.results.length===0)return 'empty';
 return 'success';
}

// Request telemetry: passive, in-memory and bounded. It separates admission (queue) wait
// from work time per tool (queue_ms, run_ms) and per network resource (queue_ms,
// network_ms), and counts result outcomes per aggregate provider. Its own outcome
// vocabulary is separate from OUTCOME_CLASSES, so stored columns are unchanged.
export const REQUEST_OUTCOMES=Object.freeze(['ok','empty','partial','cache_hit','rate_limited','unavailable','timeout','cancelled','busy','skipped','failed']);
export const REQUEST_SECTIONS=Object.freeze(['tools','providers','provider_results']);
export const REQUEST_PHASES=Object.freeze(['queue_ms','run_ms','network_ms']);
const CANCEL=new Set(['CANCELLED']),LATE=new Set(['DEADLINE_EXCEEDED','LATENCY_BUDGET_EXCEEDED','PDF_TIME_LIMIT']);
export function requestOutcome(value,error){
 if(error){
  const code=typeof error?.code==='string'?error.code:'',raw=error?.status??error?.http_status,status=Number.isInteger(raw)?raw:undefined;
  if(CANCEL.has(code)||isCancellation(error))return 'cancelled';
  if(LATE.has(code))return 'timeout';
  if(BUSY.has(code))return 'busy';
  if(SKIPPED.has(code))return 'skipped';
  if(status===429||/RATE_LIMITED$/.test(code))return 'rate_limited';
  if(status>=500)return 'unavailable';
  return 'failed';
 }
 if(!value||typeof value!=='object')return 'failed';
 if(CACHED.has(value.cache?.status))return 'cache_hit';
 if(value.partial||value.incomplete_results||value.errors?.length||value.failed_results?.length)return 'partial';
 if(Array.isArray(value.results)&&value.results.length===0)return 'empty';
 return 'ok';
}
// One outcome per aggregate provider attempt (provider and query). A group's outcome already
// reflects its own errors (partial), so an error for the same attempt is not counted again,
// and several errors for one failed attempt count once.
const attemptKey=x=>String(x?.provider)+'\u0000'+String(x?.query??'');
export function providerAttemptOutcomes(groups,errors){
 const out=[],seen=new Set();
 for(const g of groups||[]){if(typeof g?.provider!=='string')continue;const k=attemptKey(g);if(seen.has(k))continue;seen.add(k);out.push([g.provider,requestOutcome(g)]);}
 for(const e of errors||[]){if(typeof e?.provider!=='string')continue;const k=attemptKey(e);if(seen.has(k))continue;seen.add(k);out.push([e.provider,requestOutcome(undefined,e)]);}
 return out;
}
// One network attempt, from the admission release metadata of core/http.js. An upstream
// status wins over a later abort; an abort is a cancellation only with a CANCELLED reason.
export function fetchOutcome(status,metadata={},reason){
 if(status===429)return 'rate_limited';
 if(status>=500)return 'unavailable';
 if(metadata?.cancelled)return isCancellation(reason)?'cancelled':'timeout';
 if(metadata?.timed_out)return 'timeout';
 if(metadata?.dispatched===false)return 'skipped';
 if(status>=200&&status<400)return 'ok';
 return 'failed';
}
const PHASE_CAP_MS=180000;
export class RequestTelemetry{
 constructor({maxKeys=64,clock=Date.now}={}){this.maxKeys=maxKeys;this.clock=clock;this.since=clock();this.dropped=0;this.sections=new Map(REQUEST_SECTIONS.map(s=>[s,new Map()]));}
 // Never throws and never retains more than maxKeys rows per section; each row is fixed-size.
 record(section,key,outcome,timings={}){
  try{
   const rows=this.sections.get(section);
   if(!rows||typeof key!=='string'||!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(key))return false;
   let row=rows.get(key);
   if(!row){
    if(rows.size>=this.maxKeys){this.dropped++;return false;}
    row={count:0,outcomes:Object.fromEntries(REQUEST_OUTCOMES.map(o=>[o,0])),phases:new Map()};rows.set(key,row);
   }
   row.count++;row.outcomes[REQUEST_OUTCOMES.includes(outcome)?outcome:'failed']++;
   for(const phase of REQUEST_PHASES){
    const ms=timings?.[phase];if(!Number.isFinite(ms))continue;
    const value=Math.min(PHASE_CAP_MS,Math.max(0,Math.round(ms)));
    let p=row.phases.get(phase);if(!p){p={count:0,total_ms:0,max_ms:0,buckets:new Array(LATENCY_BUCKETS).fill(0)};row.phases.set(phase,p);}
    p.count++;p.total_ms+=value;p.max_ms=Math.max(p.max_ms,value);p.buckets[latencyBucket(value)]++;
   }
   return true;
  }catch{return false;}
 }
 snapshot(){
  const out={schema:1,mode:'passive_in_memory',since:this.since,max_keys_per_section:this.maxKeys,dropped_keys:this.dropped,latency_bounds_ms:[...LATENCY_BOUNDS_MS],outcome_classes:[...REQUEST_OUTCOMES]};
  for(const [section,rows] of this.sections)out[section]=[...rows].sort(([a],[b])=>a.localeCompare(b)).map(([key,row])=>({key,count:row.count,outcomes:{...row.outcomes},...Object.fromEntries([...row.phases].map(([phase,p])=>[phase,{count:p.count,total_ms:p.total_ms,max_ms:p.max_ms,mean_ms:Math.round(p.total_ms/p.count),...histogramSummary(p.buckets)}]))}));
  return out;
 }
}

// Credit accounting (spec §25.5), derived from passive request telemetry only: no
// provider usage endpoint is called. Each quantity is reported separately and is
// never summed into a cost: requests admitted to a provider, responses it answered,
// and the provider's own usage report, which only the tavily_usage tool fetches
// (its result is cached for 60 seconds). An unchanged reported counter is not proof of zero cost:
// providers may account late, and cached answers make no request.
export const CREDIT_PROVIDERS=Object.freeze(['tavily','jina_search','jina_reader','jina_rerank','brave','you_free']);
export function creditAccounting(requestSnapshot){
 const rows=new Map((requestSnapshot?.providers||[]).map(r=>[r.key,r]));
 const providers={};
 for(const name of CREDIT_PROVIDERS){
  // Only a dispatched request records network_ms, so its count separates requests sent
  // upstream from attempts refused locally (cooldown, recovery, busy, budget).
  const r=rows.get(name),o=r?.outcomes||{},attempts=r?.count||0,sent=Math.min(attempts,r?.network_ms?.count||0);
  const answered=(o.ok||0)+(o.empty||0)+(o.partial||0);
  providers[name]={attempts,requests_sent:sent,refused_locally:attempts-sent,upstream_responses:answered,failed_after_sending:Math.max(0,sent-answered),estimated_credits:null};
 }
 return {schema:1,since:requestSnapshot?.since??null,basis:'passive_request_telemetry_in_memory',providers,
  reported_usage:{source:'tavily_usage tool (Tavily /usage; its result is cached by the coordinator for 60 seconds); not fetched by health',value:null},
  estimated_credits_note:'Not estimated: the credit cost of a request depends on options (for example Tavily search depth) that request telemetry does not record.',
  caveats:['An unchanged provider usage counter is not proof that no credits were used: providers can account late.','Cache hits and coalesced requests make no upstream request and are not counted here.','Counts reset when the Durable Object restarts.']};
}

// Page extraction outcomes. One count per attempted page; skipped/invalid
// requests are not extraction attempts and are not counted. Cache hits are
// excluded because they do not re-measure extraction.
export const EXTRACTION_TOOLS=Object.freeze(['fetch_page','jina_read','batch_read','tavily_extract']);
export const EXTRACTION_OUTCOMES=Object.freeze(['main_content','body_fallback','plain_text','provider_text','empty_text','no_readable_text','blocked_or_redirect','unsupported_content','http_error','timeout','too_large','provider_failed','fetch_failed']);
const EXTRACT_ERRORS=Object.freeze({PAGE_EMPTY:'no_readable_text',NO_SOURCE_TEXT:'no_readable_text',PDF_NO_TEXT_LAYER:'no_readable_text',SOURCE_BLOCKED:'blocked_or_redirect',SOURCE_ACCESS_RESTRICTED:'blocked_or_redirect',REDIRECT_DENIED:'blocked_or_redirect',INVALID_REDIRECT:'blocked_or_redirect',TOO_MANY_REDIRECTS:'blocked_or_redirect',PDF_CONTENT:'unsupported_content',PDF_INVALID:'unsupported_content',PDF_PARSE_FAILED:'unsupported_content',PDF_UNSUPPORTED_ENCODING:'unsupported_content',PDF_AMBIGUOUS_STRUCTURE:'unsupported_content',UNSUPPORTED_CONTENT_TYPE:'unsupported_content',UNSUPPORTED_ENCODING:'unsupported_content',UPSTREAM_HTTP:'http_error',DEADLINE_EXCEEDED:'timeout',PDF_TIME_LIMIT:'timeout',RESPONSE_TOO_LARGE:'too_large',PDF_BYTE_LIMIT:'too_large',PDF_PAGE_LIMIT:'too_large'});
function pageFailure(error){
 const cls=classifyError(error);
 if(['skipped','invalid_request','busy'].includes(cls)&&error?.code!=='URL_BLOCKED')return null;
 if(error?.code==='URL_BLOCKED')return 'blocked_or_redirect';
 const code=typeof error?.code==='string'?error.code:'';
 return (Object.hasOwn(EXTRACT_ERRORS,code)?EXTRACT_ERRORS[code]:null)||(cls==='timeout'?'timeout':'fetch_failed');
}
function pageSuccess(page){
 if(!page||typeof page!=='object')return null;
 if(typeof page.content==='string'&&!page.content.trim())return 'empty_text';
 if(page.extraction==='main')return 'main_content';
 if(page.extraction==='body')return 'body_fallback';
 if(page.extraction==='text')return 'plain_text';
 return 'provider_text';
}
export function extractionOutcomes(tool,value,error){
 if(!EXTRACTION_TOOLS.includes(tool))return [];
 const counts=new Map(),add=(outcome,truncated=false)=>{if(!outcome)return;const row=counts.get(outcome)||{outcome,pages:0,truncated:0};row.pages++;row.truncated+=Number(!!truncated);counts.set(outcome,row);};
 if(error){
  // A whole batch failing says nothing about individual pages.
  if(tool==='fetch_page'||tool==='jina_read')add(pageFailure(error));
 }else if(value&&typeof value==='object'&&!CACHED.has(value.cache?.status)){
  if(tool==='fetch_page'||tool==='jina_read')add(pageSuccess(value),value.truncated);
  else{
   for(const page of Array.isArray(value.results)?value.results.slice(0,100):[])add(tool==='tavily_extract'?(typeof page?.raw_content==='string'&&!page.raw_content.trim()?'empty_text':'provider_text'):pageSuccess(page),page?.truncated);
   if(tool==='tavily_extract')for(const _ of Array.isArray(value.failed_results)?value.failed_results.slice(0,100):[])add('provider_failed');
   // batch_read appends a url-less DEADLINE_EXCEEDED marker when the tool deadline fires; real per-page errors always carry a url.
   else for(const e of Array.isArray(value.errors)?value.errors.slice(0,100):[])if(typeof e?.url==='string'&&e.url)add(pageFailure(e));
  }
 }
 return [...counts.values()].map(row=>({tool,...row}));
}

// Free-plan write budget. Durable Object SQLite on Workers Free allows 100,000 rows
// written per day for the whole account, so telemetry may use only a bounded slice.
// Each traffic class has its own daily cap, which also stops synthetic or test
// traffic from consuming production's share. Over-cap rows are dropped (counted,
// never silently): telemetry is best-effort and must not displace product writes.
// Usage is persisted at most once per `flushEvery` rows so the budget survives
// Durable Object restarts while costing under 1% extra writes.
export const TELEMETRY_DAILY_WRITE_CAPS=Object.freeze({production:20000,synthetic:2000,test:2000});
export class TelemetryWriteBudget{
 constructor({caps=TELEMETRY_DAILY_WRITE_CAPS,load=()=>0,save=()=>{},flushEvery=128}={}){
  this.caps=caps;this.load=load;this.save=save;this.flushEvery=flushEvery;this.day=null;this.state=new Map();this.dropped=new Map();
 }
 slot(traffic,day){
  // Only the current day is held, so memory is bounded by the number of traffic classes.
  if(this.day!==day){this.day=day;this.state=new Map();this.dropped=new Map();}
  let s=this.state.get(traffic);
  if(!s){let used=0;try{used=Math.max(0,Math.floor(Number(this.load(traffic,day))||0));}catch{/* An unreadable counter must not block telemetry. */}s={used,flushed:used};this.state.set(traffic,s);}
  return s;
 }
 // Reserve `rows` writes. Returns false (and counts the drop) when the cap would be exceeded.
 take(traffic,day,rows=1){
  if(!Object.hasOwn(this.caps,traffic)||!Number.isInteger(rows)||rows<1)return false;
  const s=this.slot(traffic,day),cap=this.caps[traffic];
  if(s.used+rows>cap){this.dropped.set(traffic,(this.dropped.get(traffic)||0)+rows);return false;}
  s.used+=rows;
  if(s.used-s.flushed>=this.flushEvery||s.used===cap){try{this.save(traffic,day,s.used);s.flushed=s.used;}catch{/* Best-effort persistence. */}}
  return true;
 }
 snapshot(traffic,day){
  if(!Object.hasOwn(this.caps,traffic))return {traffic,day,cap:0,used:0,dropped_since_restart:0};
  const s=this.slot(traffic,day);
  return {traffic,day,cap:this.caps[traffic],used:s.used,dropped_since_restart:this.dropped.get(traffic)||0};
 }
}
