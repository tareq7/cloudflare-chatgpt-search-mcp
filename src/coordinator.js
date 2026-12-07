import {AdaptiveGate,ProviderRecovery,networkOutcome} from './core/adaptive-provider.js';
import {braveConfigured} from './providers/official.js';
import {secConfigured} from './providers/verticals.js';
import {catalogState} from './tool-profiles.js';
import {QUALITY_FIELDS,qualityDay,qualityRates,directQuality,aggregateQuality} from './core/search-quality.js';
import {SPECIALIZED,SPECIALIZED_HOSTS} from './providers/specialized.js';
import {jinaRead,jinaSearch,jinaRerank} from './providers/jina.js';
import * as tv from './tavily/client.js';
import {webSearch,deepSearch,batchRead,searchForTool,fetchForTool} from './providers/aggregate.js';
import {challengeReason} from './providers/challenge-pages.js';
import {ResearchSessions,initializeResearch} from './research/session.js';
import {verifyPassages} from './research/passages.js';
import {searchAndVerify} from './research/orchestrate.js';
import {TOOL_NAMES,ALL_TOOL_NAMES,VERSION} from './catalog.js';
import {SCHEMA_HASH,SCHEMA_VERSION} from './generated/tool-schema.js';
import {createTransport} from './transport.js';
import { DurableObject } from 'cloudflare:workers';
import {fetchPage,githubSearch} from './search.js';
import {withDeadline,currentRun,abortError,throwIfAborted} from './core/deadline.js';
import {TOOL_BUDGETS,RESEARCH_REQUEST_MS} from './core/tool-budgets.js';
import {NetworkGate} from './core/network-gate.js';
import {failure} from './core/http.js';
import {countsAsToolHealthFailure,errorMetadata} from './core/error-catalog.js';
import {cooldownUntil,clampBlockedUntil,MAX_COOLDOWN_MS} from './core/retry-after.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {registrableDomain} from './core/source-identity.js';
import {canonicalCacheArgs,cacheNamespace,cacheToolTag} from './core/cache-keys.js';
import {creditAccounting,TelemetryWriteBudget,TRAFFIC_CLASSES,LEGACY_TRAFFIC,TRAFFIC_HEADER,baseTraffic,requestTraffic,LATENCY_BOUNDS_MS,BUCKET_COLUMNS,latencyBucket,histogramSummary,bucketLabels,OUTCOME_CLASSES,classifyOutcome,extractionOutcomes,EXTRACTION_OUTCOMES,RequestTelemetry,requestOutcome,fetchOutcome,providerAttemptOutcomes} from './core/telemetry.js';

// Traffic class of the outermost owner request. Nested research steps inherit it.
const trafficContext=new AsyncLocalStorage();
const TELEMETRY_RETENTION_DAYS=30;
const SERIALIZED_PROVIDERS=new Set(['gdelt','gdelt_data','common_crawl','common_crawl_data','wayback','wayback_availability']);
const MAX_PAGE_HOST_GATES=64;
// Remote (Durable Object RPC) requests: bounded registries for cancelRequest().
const MAX_REMOTE_REQUESTS=64,MAX_REMOTE_TIMEOUT_MS=180000,REMOTE_CANCEL_TOMBSTONE_MS=60000;
const REQUEST_ID=/^[A-Za-z0-9_-]{8,64}$/;
// Tools answered from coordinator storage, without admission or upstream requests.
const DIRECT_TOOLS=new Set(['research_session','provider_health','search_quality_report','evidence_ledger']);
// A result with no partial or failed part: the run finished before any abort.
const completeValue=value=>!!value&&typeof value==='object'&&!value.partial&&!value.incomplete_results&&!value.errors?.length&&!value.failed_results?.length;

// One consistency boundary per configured owner. Never expose this binding publicly.
export class SearchCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.inFlight=new Map();this.telemetryBudget=new TelemetryWriteBudget({load:(traffic,day)=>this.ctx.storage.sql.exec('SELECT used FROM counters WHERE id=?','telemetry_writes:'+traffic+':'+day).toArray()[0]?.used||0,save:(traffic,day,used)=>this.ctx.storage.sql.exec('INSERT INTO counters VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET used=excluded.used','telemetry_writes:'+traffic+':'+day,used,(day+2)*86400000)});this.toolQueue=new NetworkGate(4,32);this.longToolQueue=new NetworkGate(1,32);this.network=new NetworkGate(8,32);this.providerNetworks=new Map();this.pageHostNetworks=new Map();this.recovery=new ProviderRecovery();this.circuitMemo=new Map();this.lastProviderAttempt=new Map();this.requestTelemetry=new RequestTelemetry();this.remoteRequests=new Map();this.remoteCancels=new Map();
    this.research=new ResearchSessions(ctx.storage,(tool,args,options)=>this.executeValue(tool,args,options?.signal,{deadlineAt:options?.deadlineAt}),Date.now,{rerankAvailable:()=>!!this.env.JINA_API_KEY});
    ctx.blockConcurrencyWhile(async () => {
      initializeResearch(ctx.storage.sql);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS consent_nonces (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS consent_expiry ON consent_nonces(expires);
        CREATE TABLE IF NOT EXISTS auth_attempts (bucket TEXT PRIMARY KEY, used INTEGER NOT NULL, expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS auth_expiry ON auth_attempts(expires);
        CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, resource TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, deadline INTEGER NOT NULL, state TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS reservation_period ON reservations(resource,created);
        CREATE INDEX IF NOT EXISTS reservation_expiry ON reservations(expires);
        CREATE INDEX IF NOT EXISTS reservation_active ON reservations(resource,state,deadline);
        CREATE TABLE IF NOT EXISTS counters(id TEXT PRIMARY KEY,used INTEGER NOT NULL,expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS counter_expiry ON counters(expires);
        CREATE TABLE IF NOT EXISTS result_cache(key TEXT PRIMARY KEY,payload TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS cache_expiry ON result_cache(expires);
        CREATE INDEX IF NOT EXISTS cache_created ON result_cache(created);
        CREATE TABLE IF NOT EXISTS tool_metrics(tool TEXT PRIMARY KEY,calls INTEGER NOT NULL,errors INTEGER NOT NULL,cache_hits INTEGER NOT NULL,total_ms INTEGER NOT NULL,max_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS provider_observations(resource TEXT PRIMARY KEY,last_attempt INTEGER NOT NULL,last_http_success INTEGER,last_status INTEGER,reservations INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS provider_state(resource TEXT PRIMARY KEY,blocked_until INTEGER NOT NULL,reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS operation_claims(key TEXT PRIMARY KEY,expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS claim_expiry ON operation_claims(expires);
        CREATE TABLE IF NOT EXISTS evidence_ledger(id TEXT PRIMARY KEY, created INTEGER NOT NULL, tool TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS evidence_created ON evidence_ledger(created);
        CREATE TABLE IF NOT EXISTS search_quality(day INTEGER NOT NULL,provider TEXT NOT NULL,category TEXT NOT NULL,language TEXT NOT NULL,samples INTEGER NOT NULL,successes INTEGER NOT NULL,errors INTEGER NOT NULL,skipped INTEGER NOT NULL,partial INTEGER NOT NULL,empty INTEGER NOT NULL,latency_samples INTEGER NOT NULL,latency_ms INTEGER NOT NULL,returned INTEGER NOT NULL,valid_urls INTEGER NOT NULL,distinct_urls INTEGER NOT NULL,duplicates INTEGER NOT NULL,official_domain_urls INTEGER NOT NULL,dated_urls INTEGER NOT NULL,recent_urls INTEGER NOT NULL,comparable_urls INTEGER NOT NULL,exclusive_urls INTEGER NOT NULL,PRIMARY KEY(day,provider,category,language));
        CREATE TABLE IF NOT EXISTS cache_meta(id INTEGER PRIMARY KEY,entries INTEGER NOT NULL,bytes INTEGER NOT NULL);
        INSERT INTO cache_meta(id,entries,bytes) VALUES(1,0,0) ON CONFLICT(id) DO NOTHING;`);
      // Versioned telemetry tables keyed by traffic class. Legacy tables are left
      // intact and frozen so a rollback to an earlier release keeps its data.
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS search_quality_v2(day INTEGER NOT NULL,traffic TEXT NOT NULL,provider TEXT NOT NULL,category TEXT NOT NULL,language TEXT NOT NULL,${QUALITY_FIELDS.map(k=>k+' INTEGER NOT NULL').join(',')},PRIMARY KEY(day,traffic,provider,category,language));
        CREATE TABLE IF NOT EXISTS tool_metrics_v2(traffic TEXT NOT NULL,tool TEXT NOT NULL,calls INTEGER NOT NULL,errors INTEGER NOT NULL,cache_hits INTEGER NOT NULL,total_ms INTEGER NOT NULL,max_ms INTEGER NOT NULL,PRIMARY KEY(traffic,tool));
        CREATE TABLE IF NOT EXISTS tool_latency(day INTEGER NOT NULL,traffic TEXT NOT NULL,tool TEXT NOT NULL,outcome TEXT NOT NULL,calls INTEGER NOT NULL,total_ms INTEGER NOT NULL,${BUCKET_COLUMNS.map(k=>k+' INTEGER NOT NULL').join(',')},PRIMARY KEY(day,traffic,tool,outcome));
        CREATE TABLE IF NOT EXISTS extraction_outcomes(day INTEGER NOT NULL,traffic TEXT NOT NULL,tool TEXT NOT NULL,outcome TEXT NOT NULL,pages INTEGER NOT NULL,truncated INTEGER NOT NULL,PRIMARY KEY(day,traffic,tool,outcome));
        CREATE TABLE IF NOT EXISTS telemetry_migrations(id TEXT PRIMARY KEY,applied INTEGER NOT NULL);`);
      // One-time copy of pre-classification quality rows. They were never
      // separated, so they are labelled legacy_unclassified, never production.
      if(!ctx.storage.sql.exec("SELECT id FROM telemetry_migrations WHERE id='search_quality_v2'").toArray().length){
        ctx.storage.sql.exec(`INSERT INTO search_quality_v2(day,traffic,provider,category,language,${QUALITY_FIELDS.join(',')}) SELECT day,?,provider,category,language,${QUALITY_FIELDS.join(',')} FROM search_quality WHERE true ON CONFLICT DO NOTHING`,LEGACY_TRAFFIC);
        ctx.storage.sql.exec("INSERT INTO telemetry_migrations VALUES('search_quality_v2',?)",Date.now());
      }
      if(!ctx.storage.sql.exec("SELECT id FROM telemetry_migrations WHERE id='tool_metrics_v2'").toArray().length){
        ctx.storage.sql.exec('INSERT INTO tool_metrics_v2(traffic,tool,calls,errors,cache_hits,total_ms,max_ms) SELECT ?,tool,calls,errors,cache_hits,total_ms,max_ms FROM tool_metrics WHERE true ON CONFLICT DO NOTHING',LEGACY_TRAFFIC);
        ctx.storage.sql.exec("INSERT INTO telemetry_migrations VALUES('tool_metrics_v2',?)",Date.now());
      }
    });
  }
  async handleMcp(request) {
    if(new URL(request.url).origin!==this.env.PUBLIC_ORIGIN)return new Response('Invalid service origin',{status:421});
    // Only the owner-guarded front Worker holds this binding; this is not a public URL.
    this.mcpHandler??=createTransport({...this.env,LOCAL_COORDINATOR:this});
    // Owner-authenticated smoke/replay clients mark themselves synthetic. The
    // header can only downgrade; it never makes traffic count as production.
    const traffic=requestTraffic(this.trafficBase(),request.headers.get(TRAFFIC_HEADER));
    return trafficContext.run(traffic,()=>this.mcpHandler(request,{...this.env,LOCAL_COORDINATOR:this},this.ctx));
  }
  pruneAuth(now) {
    this.ctx.storage.sql.exec('DELETE FROM consent_nonces WHERE hash IN (SELECT hash FROM consent_nonces WHERE expires <= ? ORDER BY expires LIMIT 8)', now);
    this.ctx.storage.sql.exec('DELETE FROM auth_attempts WHERE bucket IN (SELECT bucket FROM auth_attempts WHERE expires <= ? ORDER BY expires LIMIT 8)', now);
  }
  issueConsent(hash, now = Date.now()) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid consent hash');
    this.pruneAuth(now);
    this.ctx.storage.sql.exec('INSERT INTO consent_nonces(hash, expires) VALUES (?, ?)', hash, now + 600_000);
    return true;
  }
  consumeConsent(hash, now = Date.now()) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    return this.ctx.storage.sql.exec('DELETE FROM consent_nonces WHERE hash = ? AND expires > ? RETURNING hash', hash, now).toArray().length === 1;
  }
  allowAuthAttempt(hash, phase, now = Date.now()) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !['start', 'verify'].includes(phase)) return false;
    const duration = 600_000, bucket = `${phase}:${Math.floor(now / duration)}:${hash}`;
    const limit = phase === 'start' ? 20 : 10;
    this.pruneAuth(now);
    return this.ctx.storage.sql.exec(`INSERT INTO auth_attempts(bucket, used, expires) VALUES (?, 1, ?)
      ON CONFLICT(bucket) DO UPDATE SET used = used + 1 WHERE used < ? RETURNING used`, bucket, (Math.floor(now / duration) + 1) * duration, limit).toArray().length === 1;
  }
  reserve(resource,id,now=Date.now(),deadline=now+45000) {
    const allowed=['tool','active_tool','tavily','page','github','jina_reader','jina_search','jina_rerank',...Object.values(SPECIALIZED_HOSTS)];
    if(!allowed.includes(resource)||!/^[A-Za-z0-9_-]{1,128}$/.test(id)||!Number.isSafeInteger(now)||!Number.isSafeInteger(deadline)||deadline<=now||deadline>now+180000) return {ok:false,code:'INVALID_RESERVATION'};
    if(this.env.GLOBAL_KILL_SWITCH==='1') return {ok:false,code:'SERVICE_DISABLED'};
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql,key=resource+':'+id;
      if(sql.exec('SELECT id FROM reservations WHERE id=?',key).toArray().length)return{ok:false,code:'RESERVATION_EXISTS'};
      sql.exec('DELETE FROM reservations WHERE id IN (SELECT id FROM reservations WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      sql.exec('DELETE FROM counters WHERE id IN (SELECT id FROM counters WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      if(['tool','active_tool'].includes(resource)&&sql.exec("SELECT id FROM reservations WHERE resource IN ('tool','active_tool') AND state='active' AND deadline>? LIMIT 4",now).toArray().length>=4)return{ok:false,code:'BUSY'};
      // Short-lived execution leases are not credit quotas. Count admissions for telemetry only.
      sql.exec("INSERT INTO reservations VALUES(?,?,?,?,?,'active')",key,resource,now,now+300000,deadline);
      if(['tool','active_tool'].includes(resource)){
        const day=Math.floor(now/86400000);
        sql.exec('INSERT INTO counters VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET used=used+1','tool:day:'+day,(day+1)*86400000);
      }
      return{ok:true};
    });
  }
  finish(resource,id) {this.ctx.storage.sql.exec("UPDATE reservations SET state='done',deadline=0 WHERE id=?",resource+':'+id);return true;}
  readCache(key,now=Date.now()) {
    const row=this.ctx.storage.sql.exec('SELECT payload,created,expires FROM result_cache WHERE key=? AND expires>?',key,now).toArray()[0];
    return row?{value:JSON.parse(row.payload),created:row.created,expires:row.expires}:null;
  }
  writeCache(key,value,now=Date.now(),ttl=1800000) {
    const payload=JSON.stringify(value),bytes=new TextEncoder().encode(payload).byteLength;
    if(key.length>128||bytes>60000||!Number.isSafeInteger(ttl)||ttl<1||ttl>21600000)return false;
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      const remove=(query,...bindings)=>{const rows=sql.exec(query,...bindings).toArray();if(rows.length)sql.exec('UPDATE cache_meta SET entries=entries-?,bytes=bytes-? WHERE id=1',rows.length,rows.reduce((sum,row)=>sum+row.bytes,0));};
      remove('DELETE FROM result_cache WHERE key IN (SELECT key FROM result_cache WHERE expires<=? ORDER BY expires LIMIT 8) RETURNING bytes',now);
      remove('DELETE FROM result_cache WHERE key=? RETURNING bytes',key);
      let meta=sql.exec('SELECT entries,bytes FROM cache_meta WHERE id=1').one();
      if(meta.entries>=256||meta.bytes+bytes>8*1024*1024){remove('DELETE FROM result_cache WHERE key IN (SELECT key FROM result_cache ORDER BY created LIMIT 7) RETURNING bytes');meta=sql.exec('SELECT entries,bytes FROM cache_meta WHERE id=1').one();}
      if(meta.entries>=256||meta.bytes+bytes>8*1024*1024)return false;
      sql.exec('INSERT INTO result_cache VALUES(?,?,?,?,?)',key,payload,bytes,now,now+ttl);
      sql.exec('UPDATE cache_meta SET entries=entries+1,bytes=bytes+? WHERE id=1',bytes);return true;
    });
  }
  // Deployment class: production on a public origin, test otherwise. A request
  // may only downgrade itself to synthetic (see core/telemetry.js).
  trafficBase(){return baseTraffic(this.env);}
  currentTraffic(){return trafficContext.getStore()||this.trafficBase();}
  // meta.signal is an in-process caller's cancellation: it aborts the queue wait and the run.
  // Workers RPC cannot carry an AbortSignal, so a remote caller (src/server.js) sends plain data
  // instead: meta.request_id, which cancelRequest() aborts, and meta.timeout_ms, a deadline this
  // object enforces with its own timer. Both end the request like a local cancellation.
  async execute(tool,args,meta={}) {
    const traffic=requestTraffic(this.trafficBase(),meta?.traffic??trafficContext.getStore());
    const request=this.openRequest(meta);
    try{return await trafficContext.run(traffic,()=>this.executeClassified(tool,args,traffic,request.signal));}
    finally{request.close();}
  }
  openRequest(meta) {
    const signal=meta?.signal instanceof AbortSignal?meta.signal:undefined;
    const id=typeof meta?.request_id==='string'&&REQUEST_ID.test(meta.request_id)?meta.request_id:undefined;
    const timeout=Number.isSafeInteger(meta?.timeout_ms)&&meta.timeout_ms>0?Math.min(meta.timeout_ms,MAX_REMOTE_TIMEOUT_MS):undefined;
    if(!id&&!timeout)return {signal,close(){}};
    const controller=new AbortController(),abort=reason=>{if(!controller.signal.aborted)controller.abort(reason);};
    const onAbort=()=>abort(abortError(signal.reason));
    if(signal?.aborted)onAbort();else signal?.addEventListener('abort',onAbort,{once:true});
    const timer=timeout?setTimeout(()=>abort(failure('DEADLINE_EXCEEDED','Remote request deadline exceeded.')),timeout):undefined;
    if(id){
      this.pruneRemoteCancels();
      // A cancel that arrived before its request (separate RPC calls) is applied at once.
      if(this.remoteCancels.delete(id))abort(failure('CANCELLED','Request cancelled.'));
      else if(this.remoteRequests.size<MAX_REMOTE_REQUESTS&&!this.remoteRequests.has(id))this.remoteRequests.set(id,abort);
    }
    return {signal:controller.signal,close:()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);if(id&&this.remoteRequests.get(id)===abort)this.remoteRequests.delete(id);}};
  }
  pruneRemoteCancels(now=Date.now()) {for(const [id,expires] of this.remoteCancels)if(expires<=now)this.remoteCancels.delete(id);}
  // RPC: the front Worker's cancellation of a remote request it no longer awaits (plain data only).
  // Returns whether a running request was aborted. Best-effort: work admitted before the cancel is
  // still bounded by its own deadline (meta.timeout_ms and the tool budget).
  cancelRequest(id) {
    if(typeof id!=='string'||!REQUEST_ID.test(id))return false;
    const abort=this.remoteRequests.get(id);
    if(abort){this.remoteRequests.delete(id);abort(failure('CANCELLED','Request cancelled.'));return true;}
    this.pruneRemoteCancels();
    if(this.remoteCancels.size<MAX_REMOTE_REQUESTS)this.remoteCancels.set(id,Date.now()+REMOTE_CANCEL_TOMBSTONE_MS);
    return false;
  }
  // Passive request telemetry: recording can never change a result or the control flow.
  observeRequest(section,key,outcome,timings){try{this.requestTelemetry.record(section,key,outcome,timings);}catch{/* Telemetry is best-effort. */}}
  async executeClassified(tool,args,traffic,signal) {
    // state.cancelled: the caller cancelled and at most a partial snapshot came back. That value is
    // still returned, but stored telemetry records the cancellation (skipped), not a partial result.
    const started=Date.now(),state={};let value,failed=0,qualityError;
    try{value=await this.executeValue(tool,args,signal,{state});
      // Brave Search plan permits inference but not retaining response-derived provenance.
      if(tool!=='brave_search'&&['web_search','deep_search','batch_read','search_and_verify',...Object.keys(SPECIALIZED)].includes(tool)){
        try{const id=crypto.randomUUID(),sources=[];
          const scan=(x,depth=0)=>{if(!x||typeof x!=='object'||depth>5||sources.length>=40)return;if(Array.isArray(x)){for(const item of x)scan(item,depth+1);return;}for(const key of ['url','archive_url','source_url','official_pdf_url','open_access_url'])if(sources.length<40&&typeof x[key]==='string'){try{const u=new URL(x[key]);if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password){u.search='';u.hash='';if(!sources.includes(u.href))sources.push(u.href.slice(0,2048));}}catch{}}for(const k of ['results','sources','result','evidence','verified_sources','entities','wikidata','urls','items','search'])scan(x[k],depth+1);};
          scan(value);const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
          const record={id,tool,created_at:new Date().toISOString(),sources,partial:!!value.partial,result_sha256:Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join(''),errors:(value.errors||[]).map(e=>({provider:e.provider,code:e.code,http_status:e.http_status}))};
          const sql=this.ctx.storage.sql;sql.exec('INSERT INTO evidence_ledger VALUES(?,?,?,?)',id,Date.now(),tool,JSON.stringify(record));sql.exec('DELETE FROM evidence_ledger WHERE id IN (SELECT id FROM evidence_ledger ORDER BY created DESC LIMIT -1 OFFSET 256)');value={...value,evidence_id:id};
        }catch{value={...value,evidence_ledger_unavailable:true};}
      }return{ok:true,value};}
    catch(caught){const error=signal?.aborted&&!caught?.code?abortError(signal.reason):caught;failed=countsAsToolHealthFailure(error)?1:0;qualityError=error;return{ok:false,error:String(error?.message||'Tool failed.').slice(0,500),code:error?.code||'TOOL_FAILED',...(typeof error?.retryable==='boolean'?{retryable:error.retryable}:errorMetadata(error?.code)?.retryable===false?{retryable:false}:{}),...(Number.isInteger(error?.status)?{status:error.status}:{}),...(error?.retryAfter?{retryAfter:error.retryAfter}:{}),...(typeof error?.hint==='string'?{hint:error.hint.slice(0,300)}:{})};}
    finally{if(!qualityError&&state.cancelled)qualityError=state.cancelled;
      if(tool!=='search_quality_report'){try{this.recordQuality(directQuality(tool,args,value,qualityError,Date.now()-started));}catch{/* Telemetry is best-effort. */}}this.snapshotMemo=null;if(tool!=='search_quality_report'&&ALL_TOOL_NAMES.includes(tool)){
      const measured=Math.max(0,Date.now()-started),elapsed=Math.min(60000,measured),cacheHit=['hit','hit_partial','coalesced'].includes(value?.cache?.status)?1:0;
      let extraction=[];try{extraction=extractionOutcomes(tool,value,qualityError);}catch{/* Telemetry is best-effort. */}
      // One admission covers this call's tool_metrics_v2 and tool_latency rows plus its extraction rows (Workers Free write budget).
      if(this.admitTelemetry(traffic,2+extraction.length)){
        try{this.ctx.storage.sql.exec('INSERT INTO tool_metrics_v2 VALUES(?,?,1,?,?,?,?) ON CONFLICT(traffic,tool) DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,cache_hits=cache_hits+excluded.cache_hits,total_ms=total_ms+excluded.total_ms,max_ms=MAX(max_ms,excluded.max_ms)',traffic,tool,failed,cacheHit,elapsed,elapsed);}catch{/* Metrics cannot override a tool result. */}
        try{this.recordOutcome(tool,traffic,classifyOutcome(value,qualityError),measured,extraction);}catch{/* Telemetry is best-effort. */}
      }
    }}
  }
  // Daily per-class cap on telemetry rows so passive metrics stay far inside the Workers Free write allowance.
  admitTelemetry(traffic,rows,now=Date.now()){try{return this.telemetryBudget.take(traffic,qualityDay(now),rows);}catch{return false;}}
  // A call the MCP boundary rejected before dispatch (unknown or invalid arguments).
  // Counted as outcome invalid_request so schema mistakes show up in telemetry.
  recordInputRejection(tool) {
    // One tool_latency row, admitted through the same daily write budget as every other telemetry row.
    try{if(typeof tool!=='string'||!ALL_TOOL_NAMES.includes(tool))return false;const traffic=this.currentTraffic();if(!this.admitTelemetry(traffic,1))return false;this.recordOutcome(tool,traffic,'invalid_request',0);return true;}catch{return false;}
  }
  recordOutcome(tool,traffic,outcome,elapsed,extraction=[],now=Date.now()) {
    if(!ALL_TOOL_NAMES.includes(tool)||!TRAFFIC_CLASSES.includes(traffic)||!OUTCOME_CLASSES.includes(outcome))return;
    const day=qualityDay(now),sql=this.ctx.storage.sql;
    if(this.outcomePrunedDay!==day){sql.exec('DELETE FROM tool_latency WHERE day<?',day-TELEMETRY_RETENTION_DAYS+1);sql.exec('DELETE FROM extraction_outcomes WHERE day<?',day-TELEMETRY_RETENTION_DAYS+1);this.outcomePrunedDay=day;}
    const bucket=latencyBucket(elapsed),bounded=Math.min(180000,Math.round(elapsed));
    sql.exec('INSERT INTO tool_latency(day,traffic,tool,outcome,calls,total_ms,'+BUCKET_COLUMNS.join(',')+') VALUES(?,?,?,?,1,?,'+BUCKET_COLUMNS.map(()=>'?').join(',')+') ON CONFLICT(day,traffic,tool,outcome) DO UPDATE SET calls=calls+1,total_ms=total_ms+excluded.total_ms,'+BUCKET_COLUMNS.map(k=>k+'='+k+'+excluded.'+k).join(','),day,traffic,tool,outcome,bounded,...BUCKET_COLUMNS.map((_,i)=>Number(i===bucket)));
    for(const row of extraction)if(EXTRACTION_OUTCOMES.includes(row.outcome))sql.exec('INSERT INTO extraction_outcomes VALUES(?,?,?,?,?,?) ON CONFLICT(day,traffic,tool,outcome) DO UPDATE SET pages=pages+excluded.pages,truncated=truncated+excluded.truncated',day,traffic,row.tool,row.outcome,row.pages,row.truncated);
  }
  // options.deadlineAt caps the tool budget (nested research calls share their request's deadline);
  // options.state receives the cancellation outcome for executeClassified.
  async executeValue(tool,args,signal,options={}) {
    if(this.env.GLOBAL_KILL_SWITCH==='1')throw failure('SERVICE_DISABLED','Service is disabled.');
    // The coordinator accepts every catalog tool; which ones a client sees is TOOL_PROFILE's job (src/server.js).
    if(!ALL_TOOL_NAMES.includes(tool))throw failure('UNKNOWN_TOOL','Tool is not exposed in this release.');
    if(DIRECT_TOOLS.has(tool))return this.executeDirect(tool,args,signal,options);
    const budget=TOOL_BUDGETS[tool];
    if(!budget)throw failure('UNKNOWN_TOOL','Unknown tool.');
    if(this.env.GLOBAL_KILL_SWITCH==='1')throw failure('SERVICE_DISABLED','Service is disabled.');
    const enqueued=Date.now(),cap=Number.isFinite(options.deadlineAt)?options.deadlineAt-enqueued:Infinity;
    if(cap<=0)throw failure('DEADLINE_EXCEEDED','Request deadline exceeded.');
    const timing=[Math.min(budget[0],cap),budget[1]];
    const queueBudget=Math.min(20000,Math.floor(timing[0]/2)),controller=new AbortController();
    // The caller's cancellation removes a queued entry at once and aborts an admitted run.
    const cancellation=new AbortController(),cancel=()=>{const reason=abortError(signal.reason);cancellation.abort(reason);controller.abort(reason);};
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    const timer=setTimeout(()=>controller.abort(failure('ADMISSION_TIMEOUT','Tool queue wait expired; retry when capacity is available.')),queueBudget);
    let release,releaseLong,admittedAt,value,error;
    try{
      try{
        if(['tavily_map','tavily_crawl','tavily_research'].includes(tool))releaseLong=await this.longToolQueue.acquire(controller.signal);
        release=await this.toolQueue.acquire(controller.signal);
      }finally{clearTimeout(timer);}
      admittedAt=Date.now();
      const id=crypto.randomUUID(),now=admittedAt,remaining=timing[0]-(now-enqueued),deadline=now+remaining;
      if(remaining<=0)throw failure('ADMISSION_TIMEOUT','Tool deadline expired in the queue.');
      const admissionResource='tool';
      const admitted=this.reserve(admissionResource,id,now,deadline);
      if(!admitted.ok)throw failure(admitted.code==='BUSY'?'ADMISSION_RETRY':admitted.code,'Persisted execution leases are still active; retry after they settle.');
      try{return value=await this.executeAdmitted(tool,args,[remaining,timing[1]],deadline,signal&&cancellation.signal);}finally{this.finish(admissionResource,id);}
    }catch(e){error=e;throw e;}
    finally{
      release?.();releaseLong?.();signal?.removeEventListener('abort',cancel);
      const ended=Date.now(),stopped=this.abortOutcome(cancellation.signal,value,error,options.state);
      this.observeRequest('tools',tool,requestOutcome(stopped?undefined:value,stopped||error),{queue_ms:(admittedAt??ended)-enqueued,...(admittedAt===undefined?{}:{run_ms:ended-admittedAt})});
    }
  }
  // An aborted request that returned no complete result ended by its abort reason (CANCELLED or
  // DEADLINE_EXCEEDED): that is its outcome, never success or partial. A caller cancellation is
  // reported to executeClassified so stored telemetry records it as skipped.
  abortOutcome(signal,value,error,state) {
    if(!signal?.aborted||(error===undefined&&completeValue(value)))return undefined;
    const reason=abortError(signal.reason);
    if(error!==undefined&&error?.code!==reason.code)return undefined;
    if(state&&reason.code==='CANCELLED')state.cancelled=reason;
    return reason;
  }
  // Storage-backed tools have no admission queue; research_session is still one request: one
  // deadline and the caller's cancellation bound all of its nested tool calls.
  async executeDirect(tool,args,signal,options={}) {
    const started=Date.now();let value,error;
    try{
      throwIfAborted(signal);
      if(tool==='research_session'){
        const deadlineAt=Math.min(started+RESEARCH_REQUEST_MS,Number.isFinite(options.deadlineAt)?options.deadlineAt:Infinity);
        return value=await this.research.run(args,{signal,deadlineAt});
      }
      if(tool==='provider_health')return value=this.snapshot();
      if(tool==='search_quality_report')return value=this.qualityReport(args);
      return value={records:this.ctx.storage.sql.exec('SELECT payload FROM evidence_ledger ORDER BY created DESC LIMIT ?',Math.min(100,Math.max(1,args.limit||20))).toArray().map(x=>JSON.parse(x.payload))};
    }catch(e){error=signal?.aborted&&!e?.code?abortError(signal.reason):e;throw error;}
    finally{
      this.observeRequest('tools',tool,requestOutcome(value,error),{run_ms:Date.now()-started});
    }
  }
  // Coalesced work is shared by every subscriber (the first caller included) and runs on its own
  // controller, not on any one caller's signal. A subscriber whose cancellation or deadline ends
  // while others still wait leaves at once with its own reason and the work continues for them;
  // the last subscriber to leave aborts the shared run with its reason and receives the run's
  // partial snapshot (or its error), so a lone caller sees the same result as before sharing.
  subscribe(entry,deadline,signal) {
    entry.subscribers++;
    return new Promise((resolve,reject)=>{
      let timer,left=false,done=false;
      const detach=()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);};
      const settle=(fn,x)=>{if(done)return;done=true;detach();fn(x);};
      const leave=reason=>{
        if(left||done)return;left=true;detach();
        if(--entry.subscribers>0)return settle(reject,reason);
        entry.controller.abort(reason);
      };
      const onAbort=()=>leave(abortError(signal.reason));
      entry.promise.then(v=>{if(!left)entry.subscribers--;settle(resolve,v);},e=>{if(!left)entry.subscribers--;settle(reject,e);});
      if(signal?.aborted)return onAbort();
      if(Number.isFinite(deadline))timer=setTimeout(()=>leave(failure('DEADLINE_EXCEEDED','Tool deadline exceeded.')),Math.max(0,deadline-Date.now()));
      signal?.addEventListener('abort',onAbort,{once:true});
    });
  }
  async executeAdmitted(tool,args,timing,deadline,cancellation) {
    throwIfAborted(cancellation);
    const cacheable=['search','fetch','fetch_page','github_search','jina_read','jina_search','web_search','deep_search','batch_read','tavily_search','tavily_extract','tavily_usage','gdelt_news','archive_search','scholarly_search','sec_edgar_search','wiki_lookup','tech_registry_search','discover_site','search_and_verify'].includes(tool);
    const partialCache=tool==='gdelt_news'||tool==='archive_search';
    const {fresh,...cacheArgs}=args;
    if(tool.startsWith('tavily_')&&this.env.TAVILY_ENABLED==='0')throw failure('PROVIDER_DISABLED','Tavily is disabled.');
    // Search text is normalized for the key only (spacing); the request keeps the caller's text.
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([cacheNamespace(tool),VERSION,this.env.RELEASE_COMMIT||'',this.env.JINA_RERANK_MODEL||'',this.env.OWNER_ID,this.env.TAVILY_ENABLED||'',this.env.TAVILY_API_KEY||'',this.env.JINA_API_KEY||'',
      // SEC filings depend on a valid SEC_CONTACT_EMAIL: results cached with one are not served without one.
      // cacheToolTag adds a per-tool shape version (core/cache-keys.js) without touching the shared namespace.
      tool==='sec_edgar_search'?(secConfigured(this.env)?'sec-contact':'sec-no-contact'):'',cacheToolTag(tool),canonicalCacheArgs(cacheArgs)])));
    const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
    // A caller that cancelled while the key was digested gets its cancellation, never a cache hit.
    throwIfAborted(cancellation);
    if(cacheable){const hit=!fresh&&this.readCache(key);if(hit&&!((tool==='fetch_page'||tool==='jina_read')?challengeReason(hit.value):tool==='batch_read'&&(hit.value?.results||[]).some(r=>challengeReason(r))))return{...hit.value,cache:{status:hit.value.partial?'hit_partial':'hit',age_ms:Math.max(0,Date.now()-hit.created)}};const entry=this.inFlight.get(key);if(entry&&!entry.controller.signal.aborted){const shared=await this.subscribe(entry,deadline,cancellation);return {...shared,cache:{status:"coalesced",age_ms:0}};}}
    const now=Date.now();
    // Shared work has its own bounded lifetime; each subscriber has its own deadline.
    const workBudget=cacheable?TOOL_BUDGETS[tool][0]:timing[0];
    const workDeadline=now+workBudget;
    if(cacheable){
      this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key IN (SELECT key FROM operation_claims WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      const claimed=this.ctx.storage.sql.exec('INSERT INTO operation_claims VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires WHERE expires<=? RETURNING key',key,workDeadline,now).toArray().length;
      if(!claimed)throw failure('BUSY','Identical operation is still pending.');
    }
    const pageHostGate=host=>{
      const key=registrableDomain(host).registrable_domain||host.toLowerCase();
      let gate=this.pageHostNetworks.get(key);
      if(gate){this.pageHostNetworks.delete(key);this.pageHostNetworks.set(key,gate);return gate;}
      if(this.pageHostNetworks.size>=MAX_PAGE_HOST_GATES){
        for(const [oldKey,oldGate] of this.pageHostNetworks){if(oldGate.active===0&&!oldGate.queue.length){this.pageHostNetworks.delete(oldKey);break;}}
      }
      gate=new AdaptiveGate(2,32,{initialLimit:2});
      this.pageHostNetworks.set(key,gate);
      return gate;
    };
    const beforeFetch=async(url,signal)=>{
      // Provider admission (gates, spacing) is queue time; dispatch to release is network time.
      const queued=Date.now();
      let resource,gate,circuit,attemptStarted,recoveryTicket,recoveryAdmitted=false,releaseGlobal,releaseProvider;const release=()=>{releaseGlobal?.();releaseProvider?.();};
      try{
        signal.throwIfAborted();const parsed=new URL(url),host=parsed.hostname;
        resource=host==='www.rfc-editor.org'&&!/^\/rfc\/rfc[0-9]+\.json$/.test(parsed.pathname)?'page':host==='storage.googleapis.com'&&/^\/data\.gdeltproject\.org\/gdeltv3\/gal\/\d{12}00\.gal\.json\.gz$/.test(parsed.pathname)?'gdelt_data':SPECIALIZED_HOSTS[host]||(host==='api.github.com'?'github':host==='api.tavily.com'?'tavily':host==='r.jina.ai'?'jina_reader':host==='s.jina.ai'?'jina_search':host==='api.jina.ai'?'jina_rerank':'page');
        if(resource==='page'){
          gate=pageHostGate(host);
        }else{
          const serialized=SERIALIZED_PROVIDERS.has(resource);
          if(!this.providerNetworks.has(resource))this.providerNetworks.set(resource,new AdaptiveGate(serialized?1:2,32,{initialLimit:serialized?1:2}));
          gate=this.providerNetworks.get(resource);
        }
        releaseProvider=await gate.acquire(signal);
        if(resource!=='page'){
          if(!this.circuitMemo.has(resource)){
            // Fixed SQL text; resource and timestamp are bound parameters.
            const row=this.ctx.storage.sql.exec('SELECT blocked_until,reason FROM provider_state WHERE resource=?', resource).toArray()[0]||null;
            const now=Date.now();
            if(row&&row.blocked_until>now+MAX_COOLDOWN_MS){
              row.blocked_until=clampBlockedUntil(row.blocked_until,now);
              this.ctx.storage.sql.exec('UPDATE provider_state SET blocked_until=? WHERE resource=?', row.blocked_until, resource);
            }
            this.circuitMemo.set(resource,row);
          }
          circuit=this.circuitMemo.get(resource);recoveryTicket=this.recovery.admit(resource,circuit);recoveryAdmitted=true;
        }
        if(resource==='gdelt'){const last=this.lastProviderAttempt.has(resource)?this.lastProviderAttempt.get(resource):this.ctx.storage.sql.exec('SELECT last_attempt FROM provider_observations WHERE resource=?',resource).toArray()[0]?.last_attempt||0;const wait=last+5000-Date.now();if(wait>0){await new Promise((resolve,reject)=>{const cancel=()=>{clearTimeout(timer);reject(signal.reason);};const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},wait);signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();});}}
        releaseGlobal=await this.network.acquire(signal);
        attemptStarted=Date.now();this.lastProviderAttempt.set(resource,attemptStarted);
        let released=false;return(status,headers,outcome={})=>{if(released)return;released=true;try{
          this.observeRequest('providers',resource,fetchOutcome(status,outcome,signal.reason),{queue_ms:attemptStarted-queued,...(outcome.dispatched===false?{}:{network_ms:Date.now()-attemptStarted})});
          const observed=networkOutcome(status,outcome);
          if(observed.abandon){this.recovery.abandon(resource,recoveryTicket);return;}
          const effectiveStatus=observed.status;
          this.lastProviderAttempt.set(resource,Date.now());
          gate.observe(effectiveStatus,Date.now()-attemptStarted);
          // The caller retries this failure at once (httpText retryOnStatus): the retry's
          // outcome decides the circuit, so one transient error does not pause the provider
          // before its own bounded retry. A failed retry still opens the circuit.
          if(outcome.retry_pending&&resource!=='page'){this.recovery.abandon(resource,recoveryTicket);}
          else if(resource!=='page'){
            const outcome=this.recovery.observe(resource,effectiveStatus,cooldownUntil(effectiveStatus,headers?.get('retry-after')),recoveryTicket);
            if(outcome.until){const state={blocked_until:outcome.until,reason:outcome.reason};this.circuitMemo.set(resource,state);this.ctx.storage.sql.exec('INSERT INTO provider_state VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET blocked_until=MIN(MAX(blocked_until,excluded.blocked_until),?),reason=excluded.reason',resource,state.blocked_until,state.reason,Date.now()+MAX_COOLDOWN_MS);}
            else if(outcome.clear&&this.circuitMemo.get(resource)){this.ctx.storage.sql.exec('DELETE FROM provider_state WHERE resource=?',resource);this.circuitMemo.set(resource,null);}
          }
          // Observations are passive: a failed write (e.g. the storage write limit) never replaces the response.
          try{this.ctx.storage.sql.exec('INSERT INTO provider_observations VALUES(?,?,?,?,1) ON CONFLICT(resource) DO UPDATE SET last_attempt=excluded.last_attempt,last_status=excluded.last_status,last_http_success=COALESCE(excluded.last_http_success,last_http_success),reservations=reservations+1',resource,Date.now(),effectiveStatus>=200&&effectiveStatus<300?Date.now():null,status||null);}catch{/* Telemetry is best-effort. */}
        }finally{release();}};
      }catch(error){if(resource)this.observeRequest('providers',resource,requestOutcome(undefined,signal.aborted?signal.reason:error),{queue_ms:Date.now()-queued});if(recoveryAdmitted)this.recovery.abandon(resource,recoveryTicket);release();throw error;}
    };
    const routingObservations={};
    if(['web_search','deep_search','search_and_verify'].includes(tool)){try{
      for(const row of this.ctx.storage.sql.exec("SELECT provider,SUM(successes+errors) samples,SUM(successes) successes,SUM(latency_ms) latency_ms,SUM(latency_samples) latency_samples FROM search_quality_v2 WHERE day>=? AND traffic IN (?,?) AND provider IN ('tavily','jina') GROUP BY provider",qualityDay(Date.now())-6,this.trafficBase(),LEGACY_TRAFFIC).toArray())routingObservations[row.provider]={...row,mean_latency_ms:row.latency_samples?row.latency_ms/row.latency_samples:0};
    }catch{/* Existing routing remains available. */}}
    const entry={controller:new AbortController(),subscribers:0};
    entry.promise=withDeadline(workBudget,async()=>{
      const tasks={...SPECIALIZED,search:searchForTool,fetch:fetchForTool,fetch_page:fetchPage,github_search:githubSearch,jina_read:jinaRead,jina_search:jinaSearch,jina_rerank:jinaRerank,web_search:webSearch,deep_search:deepSearch,batch_read:batchRead,verify_passages:verifyPassages,search_and_verify:searchAndVerify,tavily_search:tv.tavilySearch,tavily_extract:tv.tavilyExtract,tavily_map:tv.tavilyMap,tavily_crawl:tv.tavilyCrawl,tavily_research:tv.tavilyResearch,tavily_research_status:tv.tavilyResearchStatus,tavily_usage:tv.tavilyUsage,tavily_logs:tv.tavilyLogs,tavily_feedback:tv.tavilyFeedback};
      const value=await tasks[tool](this.env,args);
      const complete=completeValue(value);
      // A run that already expired or was cancelled returned its partial snapshot; whatever its
      // abandoned continuation produces later is incomplete (late failures are dropped) and never cached.
      if(cacheable&&!currentRun()?.signal.aborted&&(complete||partialCache&&value.partial&&value.results?.length>0)){
        const ttl=!complete?60000:tool==='archive_search'?21600000:['scholarly_search','sec_edgar_search','wiki_lookup','tech_registry_search'].includes(tool)?1800000:tool==='discover_site'?600000:tool==='search_and_verify'?180000:tool==='gdelt_news'?120000:tool==='tavily_usage'?60000:args.topic==='news'||args.mode==='news'?120000:tool==='fetch_page'||tool==='jina_read'||tool==='batch_read'?300000:args.mode==='technical'?21600000:!value.results?.length?60000:300000;
        this.writeCache(key,value,Date.now(),ttl);
      }
      return cacheable?{...value,cache:{status:'miss',age_ms:0}}:value;
    },timing[1],{forceNew:true,signal:entry.controller.signal,beforeFetch,routingObservations,observeQuality:(groups,errors)=>{try{this.recordQuality(aggregateQuality(tool,args,groups,errors));}catch{/* Telemetry is best-effort. */}
      // One outcome per provider attempt: an attempt's own errors are folded into its group.
      try{for(const [provider,outcome] of providerAttemptOutcomes(groups,errors))this.observeRequest('provider_results',provider,outcome);}catch{/* Telemetry is best-effort. */}}}).finally(()=>{
      if(cacheable){if(this.inFlight.get(key)===entry)this.inFlight.delete(key);this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key=?',key);}
    });
    if(cacheable)this.inFlight.set(key,entry);
    return this.subscribe(entry,deadline,cancellation);
  }
  recordQuality(rows,now=Date.now()) {
    if(!rows.length)return;
    const traffic=this.currentTraffic();if(!TRAFFIC_CLASSES.includes(traffic))return;
    if(!this.admitTelemetry(traffic,rows.length,now))return;
    const day=qualityDay(now),sql=this.ctx.storage.sql;
    if(this.qualityPrunedDay!==day){sql.exec('DELETE FROM search_quality_v2 WHERE day<?',day-89);this.qualityPrunedDay=day;}
    const fields=QUALITY_FIELDS.join(','), placeholders=QUALITY_FIELDS.map(()=>'?').join(','), updates=QUALITY_FIELDS.map(k=>k+'='+k+'+excluded.'+k).join(',');
    for(const row of rows)sql.exec('INSERT INTO search_quality_v2(day,traffic,provider,category,language,'+fields+') VALUES(?,?,?,?,?,'+placeholders+') ON CONFLICT(day,traffic,provider,category,language) DO UPDATE SET '+updates,day,traffic,row.provider,row.category,row.language,...QUALITY_FIELDS.map(k=>row[k]));
  }
  // Default view: the deployment's own class plus visibly labelled legacy rows.
  // Synthetic/test rows are excluded unless requested; classes are never summed.
  reportTraffic(args={}){
    const requested=args.traffic;
    if(requested==='all')return {filter:null,label:'all'};
    if([...TRAFFIC_CLASSES,LEGACY_TRAFFIC].includes(requested))return {filter:[requested],label:requested};
    const base=this.trafficBase();return {filter:[base,LEGACY_TRAFFIC],label:base};
  }
  qualityReport(args={},now=Date.now()) {
    const days=Math.min(90,Math.max(1,args.days||30)),limit=Math.min(40,Math.max(1,args.limit||30)),day=qualityDay(now),scope=this.reportTraffic(args);
    const filters=['day>=?','day<=?'],bindings=[day-days+1,day];
    if(scope.filter){filters.push('traffic IN ('+scope.filter.map(()=>'?').join(',')+')');bindings.push(...scope.filter);}
    for(const k of ['provider','category','language'])if(args[k]){filters.push(k+'=?');bindings.push(args[k]);}
    const dimensions=(args.view==='daily'?'day,':'')+'traffic,provider,category,language',sums=QUALITY_FIELDS.map(k=>'SUM('+k+') AS '+k).join(',');
    const rows=this.ctx.storage.sql.exec('SELECT '+dimensions+','+sums+' FROM search_quality_v2 WHERE '+filters.join(' AND ')+' GROUP BY '+dimensions+' ORDER BY '+(args.view==='daily'?'day DESC,':'')+'samples DESC,traffic,provider,category,language LIMIT ?',...bindings,limit+1).toArray();
    return {schema:2,mode:'passive_only',days,retention_days:90,view:args.view||'summary',traffic:scope.label,generated_at:new Date(now).toISOString(),additional_provider_requests:0,additional_ai_requests:0,truncated:rows.length>limit,write_budget:TRAFFIC_CLASSES.map(t=>this.telemetryBudget.snapshot(t,day)),rows:rows.slice(0,limit).map(r=>qualityRates(args.view==='daily'?{...r,day:new Date(r.day*86400000).toISOString().slice(0,10)}:r)),notes:['Counts from ordinary normalized search results; cache hits and coalesced requests excluded.','Success rate excludes skipped/unconfigured/cooldown calls; partial results counted separately.','Domain and date coverage are heuristic signals, not verified authority, relevance or publication date.','Exclusive contribution compares only successful providers for the same aggregate query, before merge; no cross-query ranking or recall claim.','No raw queries, URLs, titles or content retained by this telemetry. No scheduled probes or inference. Aggregated reliability and latency may prioritize provider dispatch; not a relevance score.','Only supported normalized URL-list tools included; specialized numeric datasets are excluded. No data until ordinary searches occur.','Rows carry a traffic class and are never summed across classes. The default view is this deployment\'s own class plus visibly labelled legacy_unclassified rows recorded before separation; synthetic and test traffic appear only when explicitly requested.']};
  }
  // Owner-scoped numeric operational report: bounded latency histograms and
  // classified outcomes per tool, plus page extraction outcomes. Read-only.
  telemetryReport(args={},now=Date.now()) {
    const days=Math.min(TELEMETRY_RETENTION_DAYS,Math.max(1,Number.isInteger(args.days)?args.days:7)),day=qualityDay(now),scope=this.reportTraffic(args),sql=this.ctx.storage.sql;
    const filters=['day>=?','day<=?'],bindings=[day-days+1,day];
    if(scope.filter){filters.push('traffic IN ('+scope.filter.map(()=>'?').join(',')+')');bindings.push(...scope.filter);}
    if(typeof args.tool==='string'){filters.push('tool=?');bindings.push(args.tool);}
    const where=' WHERE '+filters.join(' AND ');
    const latency=sql.exec('SELECT traffic,tool,outcome,SUM(calls) calls,SUM(total_ms) total_ms,'+BUCKET_COLUMNS.map(k=>'SUM('+k+') '+k).join(',')+' FROM tool_latency'+where+' GROUP BY traffic,tool,outcome ORDER BY traffic,tool,outcome LIMIT 2000',...bindings).toArray();
    const tools=new Map();
    for(const r of latency){
      const key=r.traffic+'\u0000'+r.tool;
      if(!tools.has(key))tools.set(key,{traffic:r.traffic,tool:r.tool,calls:0,outcomes:Object.fromEntries(OUTCOME_CLASSES.map(o=>[o,0])),buckets:new Array(BUCKET_COLUMNS.length).fill(0),total_ms:0});
      const t=tools.get(key);t.calls+=r.calls;t.total_ms+=r.total_ms;t.outcomes[r.outcome]=(t.outcomes[r.outcome]||0)+r.calls;BUCKET_COLUMNS.forEach((k,i)=>{t.buckets[i]+=r[k];});
    }
    const rows=[...tools.values()].map(t=>({traffic:t.traffic,tool:t.tool,calls:t.calls,outcomes:t.outcomes,latency_histogram:Object.fromEntries(bucketLabels().map((l,i)=>[l,t.buckets[i]])),latency:histogramSummary(t.buckets),mean_latency_ms:t.calls?Math.round(t.total_ms/t.calls):null,low_sample_warning:t.calls<10}));
    const extraction=sql.exec('SELECT traffic,tool,outcome,SUM(pages) pages,SUM(truncated) truncated FROM extraction_outcomes'+where+' GROUP BY traffic,tool,outcome ORDER BY traffic,tool,outcome LIMIT 1000',...bindings).toArray();
    return {schema:1,mode:'passive_only',days,retention_days:TELEMETRY_RETENTION_DAYS,traffic:scope.label,generated_at:new Date(now).toISOString(),additional_provider_requests:0,additional_ai_requests:0,latency_bounds_ms:[...LATENCY_BOUNDS_MS],outcome_classes:[...OUTCOME_CLASSES],extraction_outcome_classes:[...EXTRACTION_OUTCOMES],rows,extraction,write_budget:TRAFFIC_CLASSES.map(t=>this.telemetryBudget.snapshot(t,day)),notes:['Latency is wall time measured inside the owner coordinator, including queueing; quantiles are histogram upper bounds (value is at or below the bound), null when in the overflow bucket.','Outcome classes come from typed error codes; uncoded failures are reported as unclassified_error rather than guessed.','Extraction outcomes count attempted pages only; cache hits, skipped and invalid requests are excluded. They describe extraction mechanics, not content accuracy or relevance.','No queries, URLs, hosts, titles or content are retained. The default view is this deployment\'s own traffic class only.']};
  }
  snapshot() {
    if(this.snapshotMemo&&Date.now()-this.snapshotMemo.observed_at<10000)return this.snapshotMemo;
    const sql=this.ctx.storage.sql,now=Date.now(),meta=sql.exec('SELECT entries,bytes FROM cache_meta WHERE id=1').one();
    const observations=Object.fromEntries(sql.exec('SELECT * FROM provider_observations').toArray().map(row=>[row.resource,row]));
    const circuits=Object.fromEntries(sql.exec('SELECT * FROM provider_state').toArray().map(row=>[row.resource,{blocked_until:row.blocked_until,reason:row.reason,active:row.blocked_until>now}]));
    const providers={};
    for(const [name,enabled,secret]of [['tavily','TAVILY_ENABLED','TAVILY_API_KEY']]){
      providers[name]={configured:this.env[enabled]!=='0'&&!!this.env[secret],local_allowance_remaining:null,last_observed:observations[name]||null,circuit:circuits[name]||null};
    }
    providers.github={configured:true,local_allowance_remaining:null,last_observed:observations.github||null,circuit:circuits.github||null};
    providers.jina_reader={configured:true,authenticated:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_reader||null,circuit:circuits.jina_reader||null};
    providers.jina_search={configured:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_search||null,circuit:circuits.jina_search||null};
    providers.jina_rerank={configured:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_rerank||null,circuit:circuits.jina_rerank||null};
    for(const name of new Set(Object.values(SPECIALIZED_HOSTS)))providers[name]={configured:name==='brave'?braveConfigured(this.env):name==='sec_edgar'?secConfigured(this.env):true,last_observed:observations[name]||null,circuit:circuits[name]||null};
    const today=sql.exec('SELECT used FROM counters WHERE id=?','tool:day:'+Math.floor(now/86400000)).toArray()[0]?.used||0;
    return this.snapshotMemo={schema:3,version:VERSION,source_commit:this.env.RELEASE_COMMIT||null,schema_sha256:SCHEMA_HASH,schema_version:SCHEMA_VERSION,tools:TOOL_NAMES,...catalogState(this.env),observed_at:now,snapshot_max_age_ms:10000,cache:meta,today_tool_admissions:today,tool_metrics:sql.exec('SELECT tool,calls,errors,cache_hits,total_ms,max_ms FROM tool_metrics_v2 WHERE traffic=?',this.trafficBase()).toArray().filter(r=>ALL_TOOL_NAMES.includes(r.tool)),tool_metrics_legacy_unclassified:sql.exec('SELECT tool,calls,errors,cache_hits,total_ms,max_ms FROM tool_metrics_v2 WHERE traffic=?',LEGACY_TRAFFIC).toArray().filter(r=>ALL_TOOL_NAMES.includes(r.tool)),telemetry_traffic_class:this.trafficBase(),request_telemetry:(()=>{try{return this.requestTelemetry.snapshot();}catch{return {unavailable:true};}})(),credit_accounting:(()=>{try{return creditAccounting(this.requestTelemetry.snapshot());}catch{return {unavailable:true};}})(),telemetry:(()=>{try{const r=this.telemetryReport({days:7},now);return {traffic:r.traffic,days:r.days,latency_bounds_ms:r.latency_bounds_ms,rows:r.rows.map(({tool,calls,outcomes,latency})=>({tool,calls,outcomes,latency})),extraction:r.extraction,write_budget:r.write_budget};}catch{return {unavailable:true};}})(),providers,adaptive_networks:Object.fromEntries([...this.providerNetworks].map(([name,gate])=>[name,gate.snapshot()])),page_host_gates:this.pageHostNetworks.size,recovery_mode:'traffic_driven_half_open',standalone_only:['bright_data','olostep','groundcheck','serpapi'],limits:{concurrent_tools:4,long_running_tools:1,queued_tools:32,queue_wait_max_ms:20000,global_network_concurrency:8,per_provider_concurrency:2,per_page_host_concurrency:2,serialized_providers:[...SERIALIZED_PROVIDERS],daily_tool_limit:null,credit_limit:null,provider_usage_limits:null},kill_switch:this.env.GLOBAL_KILL_SWITCH==='1',upstream_probes_performed:false};
  }
}
