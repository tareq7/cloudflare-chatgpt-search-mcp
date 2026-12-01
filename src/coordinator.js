import {qualityAlerts,providerHealthSignals} from './core/quality-alerts.js';
import {cacheableTool,cacheTTL,cacheSafe} from './core/cache-policy.js';
import {AdaptiveGate,ProviderRecovery,networkOutcome} from './core/adaptive-provider.js';
import {braveConfigured} from './providers/official.js';
import {QUALITY_FIELDS,qualityDay,qualityRates,directQuality,aggregateQuality} from './core/search-quality.js';
import {SPECIALIZED,SPECIALIZED_HOSTS} from './providers/specialized.js';
import {jinaRead,jinaSearch,jinaRerank} from './providers/jina.js';
import * as tv from './tavily/client.js';
import {webSearch,deepSearch,batchRead} from './providers/aggregate.js';
import {ResearchSessions,initializeResearch} from './research/session.js';
import {verifyPassages} from './research/passages.js';
import {TOOL_NAMES,VERSION} from './catalog.js';
import {SCHEMA_HASH,SCHEMA_VERSION} from './generated/tool-schema.js';
import {createTransport} from './transport.js';
import { DurableObject } from 'cloudflare:workers';
import {searchWeb,multiSearch,fetchPage,githubSearch} from './search.js';
import {withDeadline} from './core/deadline.js';
import {NetworkGate} from './core/network-gate.js';
import {failure} from './core/http.js';
import {cooldownUntil} from './core/retry-after.js';

// One consistency boundary per configured owner. Never expose this binding publicly.
export class SearchCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.inFlight=new Map();this.toolQueue=new NetworkGate(4,32);this.longToolQueue=new NetworkGate(1,32);this.network=new NetworkGate(4,32);this.providerNetworks=new Map();this.recovery=new ProviderRecovery();this.circuitMemo=new Map();this.lastProviderAttempt=new Map();
    this.research=new ResearchSessions(ctx.storage,(tool,args)=>this.executeValue(tool,args));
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
        CREATE TABLE IF NOT EXISTS monitor_runs(id INTEGER PRIMARY KEY,created INTEGER NOT NULL,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cache_meta(id INTEGER PRIMARY KEY,entries INTEGER NOT NULL,bytes INTEGER NOT NULL);
        INSERT INTO cache_meta(id,entries,bytes) VALUES(1,0,0) ON CONFLICT(id) DO NOTHING;`);
    });
  }
  async handleMcp(request) {
    if(new URL(request.url).origin!==this.env.PUBLIC_ORIGIN)return new Response('Invalid service origin',{status:421});
    // Only the owner-guarded front Worker holds this binding; this is not a public URL.
    this.mcpHandler??=createTransport({...this.env,LOCAL_COORDINATOR:this});
    return this.mcpHandler(request,{...this.env,LOCAL_COORDINATOR:this},this.ctx);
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
    const allowed=['tool','active_tool','serpapi','tavily','browser','page','github','jina_reader','jina_search','jina_rerank',...Object.values(SPECIALIZED_HOSTS)];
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
  async execute(tool,args) {
    const started=Date.now();let value,failed=0,qualityError;
    try{value=await this.executeValue(tool,args);
      // Brave Search plan permits inference but not retaining response-derived provenance.
      if(tool!=='brave_search'&&['web_search','deep_search','batch_read',...Object.keys(SPECIALIZED)].includes(tool)){
        try{const id=crypto.randomUUID(),sources=[];
          const scan=(x,depth=0)=>{if(!x||typeof x!=='object'||depth>5||sources.length>=40)return;if(Array.isArray(x)){for(const item of x)scan(item,depth+1);return;}for(const key of ['url','archive_url','source_url','official_pdf_url'])if(sources.length<40&&typeof x[key]==='string'){try{const u=new URL(x[key]);if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password){u.search='';u.hash='';if(!sources.includes(u.href))sources.push(u.href.slice(0,2048));}}catch{}}for(const k of ['results','sources','result','evidence'])scan(x[k],depth+1);};
          scan(value);const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
          const record={id,tool,created_at:new Date().toISOString(),sources,partial:!!value.partial,result_sha256:Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join(''),errors:(value.errors||[]).map(e=>({provider:e.provider,code:e.code,http_status:e.http_status}))};
          const sql=this.ctx.storage.sql;sql.exec('INSERT INTO evidence_ledger VALUES(?,?,?,?)',id,Date.now(),tool,JSON.stringify(record));sql.exec('DELETE FROM evidence_ledger WHERE id IN (SELECT id FROM evidence_ledger ORDER BY created DESC LIMIT -1 OFFSET 256)');value={...value,evidence_id:id};
        }catch{value={...value,evidence_ledger_unavailable:true};}
      }return{ok:true,value};}
    catch(error){failed=1;qualityError=error;return{ok:false,error:String(error?.message||'Tool failed.').slice(0,500),code:error?.code||'TOOL_FAILED',...(Number.isInteger(error?.status)?{status:error.status}:{}),...(error?.retryAfter?{retryAfter:error.retryAfter}:{})};}
    finally{if(tool!=='search_quality_report'){try{this.recordQuality(directQuality(tool,args,value,qualityError,Date.now()-started));}catch{/* Telemetry is best-effort. */}}this.snapshotMemo=null;if(tool!=='search_quality_report'&&(TOOL_NAMES.includes(tool)||['search','multi_search'].includes(tool))){
      const elapsed=Math.max(0,Math.min(60000,Date.now()-started));
      try{this.ctx.storage.sql.exec('INSERT INTO tool_metrics VALUES(?,1,?,?,?,?) ON CONFLICT(tool) DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,cache_hits=cache_hits+excluded.cache_hits,total_ms=total_ms+excluded.total_ms,max_ms=MAX(max_ms,excluded.max_ms)',tool,failed,['hit','coalesced'].includes(value?.cache?.status)?1:0,elapsed,elapsed);}catch{/* Metrics cannot override a tool result. */}
    }}
  }
  async executeValue(tool,args) {
    if(this.env.GLOBAL_KILL_SWITCH==='1')throw failure('SERVICE_DISABLED','Service is disabled.');
    // The production coordinator accepts only the current public catalog. Legacy
    // search helpers remain available to local regression fixtures, never remote clients.
    if(this.env.PUBLIC_ORIGIN&&!TOOL_NAMES.includes(tool))throw failure('UNKNOWN_TOOL','Tool is not exposed in this release.');
    if(tool==='research_session')return this.research.run(args);
    if(tool==='provider_health')return this.snapshot();
    if(tool==='search_quality_report')return this.qualityReport(args);
    if(tool==='evidence_ledger')return {records:this.ctx.storage.sql.exec('SELECT payload FROM evidence_ledger ORDER BY created DESC LIMIT ?',Math.min(100,Math.max(1,args.limit||20))).toArray().map(x=>JSON.parse(x.payload))};
    const timing={...Object.fromEntries(Object.keys(SPECIALIZED).map(n=>[n,[45000,12]])),archive_search:[55000,24],gdelt_news:[50000,24],search:[15000,3],multi_search:[20000,6],fetch_page:[12000,6],github_search:[10000,1],jina_read:[18000,1],jina_search:[18000,1],jina_rerank:[18000,1],web_search:[55000,32],deep_search:[55000,48],batch_read:[55000,24],verify_passages:[45000,8],tavily_search:[65000,1],tavily_extract:[65000,1],tavily_map:[160000,1],tavily_crawl:[160000,1],tavily_research:[20000,1],tavily_research_status:[20000,1],tavily_usage:[12000,1],tavily_logs:[20000,1],tavily_feedback:[20000,1]}[tool];
    if(!timing)throw failure('UNKNOWN_TOOL','Unknown tool.');
    if(this.env.GLOBAL_KILL_SWITCH==='1')throw failure('SERVICE_DISABLED','Service is disabled.');
    const enqueued=Date.now(),queueBudget=Math.min(20000,Math.floor(timing[0]/2)),controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(failure('ADMISSION_TIMEOUT','Tool queue wait expired; retry when capacity is available.')),queueBudget);
    let release,releaseLong;
    try{
      if(['tavily_map','tavily_crawl','tavily_research'].includes(tool))releaseLong=await this.longToolQueue.acquire(controller.signal);
      release=await this.toolQueue.acquire(controller.signal);
    }catch(error){releaseLong?.();throw error;}finally{clearTimeout(timer);}
    try{
      const id=crypto.randomUUID(),now=Date.now(),remaining=timing[0]-(now-enqueued),deadline=now+remaining;
      if(remaining<=0)throw failure('ADMISSION_TIMEOUT','Tool deadline expired in the queue.');
      const admissionResource='tool';
      const admitted=this.reserve(admissionResource,id,now,deadline);
      if(!admitted.ok)throw failure(admitted.code==='BUSY'?'ADMISSION_RETRY':admitted.code,'Persisted execution leases are still active; retry after they settle.');
      try{return await this.executeAdmitted(tool,args,[remaining,timing[1]],deadline);}finally{this.finish(admissionResource,id);}
    }finally{release?.();releaseLong?.();}
  }
  async executeAdmitted(tool,args,timing,deadline) {
    if(tool==='fetch_page'&&args.render_js)throw failure('BROWSER_DISABLED','Browser rendering is disabled.');
    const cacheable=cacheableTool(tool,args);
    if(tool.startsWith('tavily_')&&this.env.TAVILY_ENABLED==='0')throw failure('PROVIDER_DISABLED','Tavily is disabled.');
    const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['search-cache-v13',VERSION,this.env.JINA_RERANK_MODEL||'',this.env.OWNER_ID,this.env.TAVILY_ENABLED||'',this.env.SERPAPI_ENABLED||'',this.env.TAVILY_API_KEY||'',this.env.JINA_API_KEY||'',this.env.SERPAPI_API_KEY||'',tool,canonical(args)])));
    const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
    if(cacheable){const hit=this.readCache(key);if(hit)return{...hit.value,cache:{status:'hit',age_ms:Math.max(0,Date.now()-hit.created)}};if(this.inFlight.has(key)){const shared=await this.inFlight.get(key);return {...shared,cache:{status:"coalesced",age_ms:0}};}}
    const now=Date.now();
    if(cacheable){
      this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key IN (SELECT key FROM operation_claims WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      const claimed=this.ctx.storage.sql.exec('INSERT INTO operation_claims VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires WHERE expires<=? RETURNING key',key,deadline,now).toArray().length;
      if(!claimed)throw failure('BUSY','Identical operation is still pending.');
    }
    const beforeFetch=async(url,signal)=>{
      let resource,circuit,attemptStarted,recoveryTicket,recoveryAdmitted=false,releaseGlobal,releaseProvider;const release=()=>{releaseGlobal?.();releaseProvider?.();};
      try{
        signal.throwIfAborted();const host=new URL(url).hostname;
        resource=host==='storage.googleapis.com'&&/^\/data\.gdeltproject\.org\/gdeltv3\/gal\/\d{12}00\.gal\.json\.gz$/.test(new URL(url).pathname)?'gdelt_data':SPECIALIZED_HOSTS[host]||(host==='serpapi.com'?'serpapi':host==='api.github.com'?'github':host==='api.tavily.com'?'tavily':host==='r.jina.ai'?'jina_reader':host==='s.jina.ai'?'jina_search':host==='api.jina.ai'?'jina_rerank':'page');
        if(!this.providerNetworks.has(resource))this.providerNetworks.set(resource,new AdaptiveGate(['gdelt','gdelt_data','common_crawl','common_crawl_data','wayback','wayback_availability'].includes(resource)?1:2,32));
        releaseProvider=await this.providerNetworks.get(resource).acquire(signal);
        if(resource!=='page'){
          if(!this.circuitMemo.has(resource))this.circuitMemo.set(resource,this.ctx.storage.sql.exec('SELECT blocked_until,reason FROM provider_state WHERE resource=?',resource).toArray()[0]||null);
          circuit=this.circuitMemo.get(resource);recoveryTicket=this.recovery.admit(resource,circuit);recoveryAdmitted=true;
        }
        if(resource==='gdelt'){const last=this.lastProviderAttempt.has(resource)?this.lastProviderAttempt.get(resource):this.ctx.storage.sql.exec('SELECT last_attempt FROM provider_observations WHERE resource=?',resource).toArray()[0]?.last_attempt||0;const wait=last+5000-Date.now();if(wait>0){await new Promise((resolve,reject)=>{const cancel=()=>{clearTimeout(timer);reject(signal.reason);};const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},wait);signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();});}}
        releaseGlobal=await this.network.acquire(signal);
        attemptStarted=Date.now();this.lastProviderAttempt.set(resource,attemptStarted);
        let released=false;return(status,headers,outcome={})=>{if(released)return;released=true;try{
          const observed=networkOutcome(status,outcome);
          if(observed.abandon){this.recovery.abandon(resource,recoveryTicket);return;}
          const effectiveStatus=observed.status;
          this.lastProviderAttempt.set(resource,Date.now());
          this.providerNetworks.get(resource).observe(effectiveStatus,Date.now()-attemptStarted);
          if(resource!=='page'){
            const outcome=this.recovery.observe(resource,effectiveStatus,cooldownUntil(effectiveStatus,headers?.get('retry-after')),recoveryTicket);
            if(outcome.until){const state={blocked_until:outcome.until,reason:outcome.reason};this.circuitMemo.set(resource,state);this.ctx.storage.sql.exec('INSERT INTO provider_state VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET blocked_until=MAX(blocked_until,excluded.blocked_until),reason=excluded.reason',resource,state.blocked_until,state.reason);}
            else if(outcome.clear&&this.circuitMemo.get(resource)){this.ctx.storage.sql.exec('DELETE FROM provider_state WHERE resource=?',resource);this.circuitMemo.set(resource,null);}
          }
          this.ctx.storage.sql.exec('INSERT INTO provider_observations VALUES(?,?,?,?,1) ON CONFLICT(resource) DO UPDATE SET last_attempt=excluded.last_attempt,last_status=excluded.last_status,last_http_success=COALESCE(excluded.last_http_success,last_http_success),reservations=reservations+1',resource,Date.now(),effectiveStatus>=200&&effectiveStatus<300?Date.now():null,status||null);
          
        }finally{release();}};
      }catch(error){if(recoveryAdmitted)this.recovery.abandon(resource,recoveryTicket);release();throw error;}
    };
    const routingObservations={};
    if(['web_search','deep_search'].includes(tool)){try{
      for(const row of this.ctx.storage.sql.exec("SELECT provider,SUM(successes+errors) samples,SUM(successes) successes,SUM(latency_ms) latency_ms,SUM(latency_samples) latency_samples FROM search_quality WHERE day>=? AND provider IN ('tavily','jina') GROUP BY provider",qualityDay(Date.now())-6).toArray())routingObservations[row.provider]={...row,mean_latency_ms:row.latency_samples?row.latency_ms/row.latency_samples:0};
    }catch{/* Existing routing remains available. */}}
    const work=withDeadline(timing[0],async()=>{
      const tasks={...SPECIALIZED,search:searchWeb,multi_search:multiSearch,fetch_page:fetchPage,github_search:githubSearch,jina_read:jinaRead,jina_search:jinaSearch,jina_rerank:jinaRerank,web_search:webSearch,deep_search:deepSearch,batch_read:batchRead,verify_passages:verifyPassages,tavily_search:tv.tavilySearch,tavily_extract:tv.tavilyExtract,tavily_map:tv.tavilyMap,tavily_crawl:tv.tavilyCrawl,tavily_research:tv.tavilyResearch,tavily_research_status:tv.tavilyResearchStatus,tavily_usage:tv.tavilyUsage,tavily_logs:tv.tavilyLogs,tavily_feedback:tv.tavilyFeedback};
      const value=await tasks[tool](this.env,args);
      if(cacheable&&cacheSafe(value)){
        const ttl=cacheTTL(tool,args,value);
        this.writeCache(key,value,Date.now(),ttl);
      }
      return cacheable?{...value,cache:{status:'miss',age_ms:0}}:value;
    },timing[1],{forceNew:true,beforeFetch,routingObservations,observeQuality:(groups,errors)=>{try{this.recordQuality(aggregateQuality(tool,args,groups,errors));}catch{/* Telemetry is best-effort. */}}}).finally(()=>{
      if(cacheable){this.inFlight.delete(key);this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key=?',key);}
    });
    if(cacheable)this.inFlight.set(key,work);return work;
  }
  recordQuality(rows,now=Date.now()) {
    if(!rows.length)return;
    const day=qualityDay(now),sql=this.ctx.storage.sql;
    if(this.qualityPrunedDay!==day){sql.exec('DELETE FROM search_quality WHERE day<?',day-89);this.qualityPrunedDay=day;}
    const fields=QUALITY_FIELDS.join(','), placeholders=QUALITY_FIELDS.map(()=>'?').join(','), updates=QUALITY_FIELDS.map(k=>k+'='+k+'+excluded.'+k).join(',');
    for(const row of rows)sql.exec('INSERT INTO search_quality(day,provider,category,language,'+fields+') VALUES(?,?,?,?,'+placeholders+') ON CONFLICT(day,provider,category,language) DO UPDATE SET '+updates,day,row.provider,row.category,row.language,...QUALITY_FIELDS.map(k=>row[k]));
  }
  qualityReport(args={},now=Date.now()) {
    const days=Math.min(90,Math.max(1,args.days||30)),limit=Math.min(40,Math.max(1,args.limit||30)),day=qualityDay(now);
    const filters=['day>=?','day<=?'],bindings=[day-days+1,day];
    for(const k of ['provider','category','language'])if(args[k]){filters.push(k+'=?');bindings.push(args[k]);}
    const dimensions=(args.view==='daily'?'day,':'')+'provider,category,language',sums=QUALITY_FIELDS.map(k=>'SUM('+k+') AS '+k).join(',');
    const rows=this.ctx.storage.sql.exec('SELECT '+dimensions+','+sums+' FROM search_quality WHERE '+filters.join(' AND ')+' GROUP BY '+dimensions+' ORDER BY '+(args.view==='daily'?'day DESC,':'')+'samples DESC,provider,category,language LIMIT ?',...bindings,limit+1).toArray();
    return {schema:1,mode:'passive_only',days,retention_days:90,view:args.view||'summary',generated_at:new Date(now).toISOString(),additional_provider_requests:0,additional_ai_requests:0,truncated:rows.length>limit,rows:rows.slice(0,limit).map(r=>qualityRates(args.view==='daily'?{...r,day:new Date(r.day*86400000).toISOString().slice(0,10)}:r)),notes:['Counts from ordinary normalized search results; cache hits and coalesced requests excluded.','Success rate excludes skipped/unconfigured/cooldown calls; partial results counted separately.','Domain and date coverage are heuristic signals, not verified authority, relevance or publication date.','Exclusive contribution compares only successful providers for the same aggregate query, before merge; no cross-query ranking or recall claim.','No raw queries, URLs, titles or content retained by this telemetry. No scheduled probes or inference. Aggregated reliability and latency may prioritize provider dispatch; not a relevance score.','Only supported normalized URL-list tools included; specialized numeric datasets are excluded. No data until ordinary searches occur.']};
  }
  async runMonitorProbes() {
    const sql=this.ctx.storage.sql,now=Date.now();
    const save=report=>{sql.exec('INSERT INTO monitor_runs VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET created=excluded.created,payload=excluded.payload',Date.now(),JSON.stringify(report));return report;};
    if(this.env.GLOBAL_KILL_SWITCH==='1')return save({schema:1,status:'disabled',observed_at:new Date(now).toISOString(),probe_count:0,outcomes:[]});
    const previous=sql.exec('SELECT created FROM monitor_runs WHERE id=1').toArray()[0];
    if(previous&&now-previous.created<1800000)return {schema:1,status:'skipped_recent',probe_count:0};
    // A persisted lease fences duplicate cron deliveries and survives coordinator restart.
    const key='scheduled-provider-monitor';
    const acquired=sql.exec('INSERT INTO operation_claims VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires WHERE expires<=? RETURNING key',key,now+90000,now).toArray().length;
    if(!acquired)return {schema:1,status:'already_running',probe_count:0};
    const configured=[...(this.env.JINA_API_KEY?['jina']:[]),...(this.env.TAVILY_ENABLED!=='0'&&this.env.TAVILY_API_KEY?['tavily']:[]),'you_free'];
    const clean=x=>String(x||'PROBE_FAILED').replace(/[^A-Z0-9_-]/gi,'').slice(0,80);
    try {
      // Fixed public canary. Fresh bypasses result cache; no reranking or inference.
      // Existing admission, provider concurrency, circuits, retries and kill switches apply.
      const query='site:docs.python.org Python documentation tutorial';
      const outcomes=await Promise.all(configured.map(async provider=>{
        // Read each provider's own normalized results. Fused top-k evidence can
        // exclude a healthy provider and must never define its canary outcome.
        const [tool,args]=provider==='jina'?['jina_search',{query,language:'en',limit:3,max_chars_per_result:500,fresh:true}]:
          provider==='tavily'?['tavily_search',{query,topic:'general',language:'en',search_depth:'basic',max_results:3,include_domains:['docs.python.org'],include_answer:false,fresh:true}]:
          ['you_free_search',{query,limit:3,fresh:true}];
        const reply=await this.execute(tool,args);
        if(!reply.ok)return {provider,status:'failed',result_count:0,error_count:1,code:clean(reply.code)};
        const value=reply.value,count=Array.isArray(value?.results)?value.results.length:null;
        const errors=(value?.errors||[]).length,partial=!!(value?.partial||value?.incomplete_results);
        return {provider,status:errors||partial?'failed':count===null?'unknown':count?'passed':'empty',result_count:Math.min(100,count||0),error_count:errors||Number(partial),...(count===null?{code:'INVALID_RESULT_SCHEMA'}:{})};
      }));
      return save({schema:1,status:outcomes.every(p=>p.status==='passed')?'passed':'degraded',observed_at:new Date().toISOString(),probe_count:configured.length,additional_ai_requests:0,outcomes});
    } catch(e) {
      return save({schema:1,status:'degraded',observed_at:new Date().toISOString(),probe_count:configured.length,additional_ai_requests:0,outcomes:configured.map(provider=>({provider,status:'failed',result_count:0,error_count:1,code:clean(e?.code)}))});
    } finally {sql.exec('DELETE FROM operation_claims WHERE key=?',key);}
  }
  monitoringReport(now=Date.now()) {
    const day=qualityDay(now),sql=this.ctx.storage.sql;
    const sums=QUALITY_FIELDS.map(k=>'SUM('+k+') AS '+k).join(',');
    const select=(first,last)=>sql.exec('SELECT provider,category,language,'+sums+' FROM search_quality WHERE day>=? AND day<=? GROUP BY provider,category,language ORDER BY provider,category,language LIMIT 400',first,last).toArray();
    const current=select(day-1,day),baseline=select(day-8,day-2);
    const quality=qualityAlerts(current,baseline),providers=providerHealthSignals(this.snapshot().providers,now);
    const last=sql.exec('SELECT created,payload FROM monitor_runs WHERE id=1').toArray()[0];
    const scheduled_probes=last?{...JSON.parse(last.payload),age_ms:Math.max(0,now-last.created)}:{status:'not_observed',probe_count:0};
    const degraded=quality.alerts.length>0||providers.some(p=>p.status==='degraded');
    return {schema:1,generated_at:new Date(now).toISOString(),provider_probes:0,additional_ai_requests:0,
      status:degraded?'degraded':'observed',providers,quality,scheduled_probes,
      windows:{current_first_day:day-1,current_last_day:day,baseline_first_day:day-8,baseline_last_day:day-2},
      notes:['Provider signals come from ordinary traffic and fixed scheduled probes; unobserved or stale is not healthy and does not prove an outage.','Quality compares matching provider/category/language dimensions with at least ten current and ten baseline observations.','Alerts measure reliability, empty results and latency; they do not measure semantic relevance.']};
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
    // Legacy local fixture diagnostics are not part of the production catalog.
    if(!this.env.PUBLIC_ORIGIN&&this.env.SERPAPI_ENABLED==='1')providers.serpapi={configured:!!this.env.SERPAPI_API_KEY,last_observed:observations.serpapi||null,circuit:circuits.serpapi||null};
    providers.jina_reader={configured:true,authenticated:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_reader||null,circuit:circuits.jina_reader||null};
    providers.jina_search={configured:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_search||null,circuit:circuits.jina_search||null};
    providers.jina_rerank={configured:!!this.env.JINA_API_KEY,local_allowance_remaining:null,last_observed:observations.jina_rerank||null,circuit:circuits.jina_rerank||null};
    for(const name of new Set(Object.values(SPECIALIZED_HOSTS)))providers[name]={configured:name==='brave'?braveConfigured(this.env):true,last_observed:observations[name]||null,circuit:circuits[name]||null};
    const today=sql.exec('SELECT used FROM counters WHERE id=?','tool:day:'+Math.floor(now/86400000)).toArray()[0]?.used||0;
    return this.snapshotMemo={schema:3,version:VERSION,schema_sha256:SCHEMA_HASH,schema_version:SCHEMA_VERSION,tools:TOOL_NAMES,observed_at:now,snapshot_max_age_ms:10000,cache:meta,today_tool_admissions:today,tool_metrics:sql.exec('SELECT * FROM tool_metrics').toArray().filter(r=>TOOL_NAMES.includes(r.tool)),providers,adaptive_networks:Object.fromEntries([...this.providerNetworks].map(([name,gate])=>[name,gate.snapshot()])),recovery_mode:'traffic_driven_half_open',standalone_only:['bright_data','olostep','groundcheck','serpapi'],limits:{concurrent_tools:4,long_running_tools:1,queued_tools:32,queue_wait_max_ms:20000,global_network_concurrency:4,per_provider_concurrency:2,serialized_providers:["gdelt","gdelt_data","common_crawl","common_crawl_data","wayback","wayback_availability"],daily_tool_limit:null,credit_limit:null,provider_usage_limits:null},kill_switch:this.env.GLOBAL_KILL_SWITCH==='1',upstream_probes_performed:false};
  }
}
