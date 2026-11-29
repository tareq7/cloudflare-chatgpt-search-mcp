import {jinaRead,jinaSearch} from './providers/jina.js';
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
    this.inFlight=new Map();this.network=new NetworkGate(2,8);
    ctx.blockConcurrencyWhile(async () => {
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
    const policy={tool:{day:500},serpapi:{rolling:200,hour:40},tavily:{rolling:800},browser:{day:6},page:{day:100},github:{day:500},jina_reader:{day:100},jina_search:{day:100}}[resource];
    if(!policy||!/^[A-Za-z0-9_-]{1,128}$/.test(id)||!Number.isSafeInteger(now)||!Number.isSafeInteger(deadline)||deadline<=now||deadline>now+60000) return {ok:false,code:'INVALID_RESERVATION'};
    if(this.env.GLOBAL_KILL_SWITCH==='1') return {ok:false,code:'SERVICE_DISABLED'};
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql,key=resource+':'+id;
      if(sql.exec('SELECT id FROM reservations WHERE id=?',key).toArray().length)return{ok:false,code:'RESERVATION_EXISTS'};
      sql.exec('DELETE FROM reservations WHERE id IN (SELECT id FROM reservations WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      sql.exec('DELETE FROM counters WHERE id IN (SELECT id FROM counters WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      if(resource==='tool'&&sql.exec("SELECT id FROM reservations WHERE resource='tool' AND state='active' AND deadline>? LIMIT 4",now).toArray().length>=4)return{ok:false,code:'BUSY'};
      const windows=[];
      if(policy.day)windows.push([resource+':day:'+Math.floor(now/86400000),policy.day,(Math.floor(now/86400000)+1)*86400000]);
      if(policy.hour)windows.push([resource+':hour:'+Math.floor(now/3600000),policy.hour,(Math.floor(now/3600000)+1)*3600000]);
      for(const [window,limit]of windows){const used=sql.exec('SELECT used FROM counters WHERE id=?',window).toArray()[0]?.used||0;if(used>=limit)return{ok:false,code:'QUOTA_EXHAUSTED'};}
      for(const [period,limit]of [[86400000,policy.rollingDay],[31*86400000,policy.rolling]])if(limit){const used=sql.exec('SELECT COUNT(*) AS used FROM reservations WHERE resource=? AND created>?',resource,now-period).one().used;if(used>=limit)return{ok:false,code:'QUOTA_EXHAUSTED'};}
      sql.exec("INSERT INTO reservations VALUES(?,?,?,?,?,'active')",key,resource,now,now+32*86400000,deadline);
      for(const [window,,expires]of windows)sql.exec('INSERT INTO counters VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET used=used+1',window,expires);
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
    const started=Date.now();let value,failed=0;
    try{value=await this.executeValue(tool,args);return{ok:true,value};}
    catch(error){failed=1;return{ok:false,error:String(error?.message||'Tool failed.').slice(0,500),code:error?.code||'TOOL_FAILED'};}
    finally{this.snapshotMemo=null;if(['search','multi_search','fetch_page','github_search','jina_read','jina_search'].includes(tool)){
      const elapsed=Math.max(0,Math.min(60000,Date.now()-started));
      try{this.ctx.storage.sql.exec('INSERT INTO tool_metrics VALUES(?,1,?,?,?,?) ON CONFLICT(tool) DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,cache_hits=cache_hits+excluded.cache_hits,total_ms=total_ms+excluded.total_ms,max_ms=MAX(max_ms,excluded.max_ms)',tool,failed,value?.cache?.status==='hit'?1:0,elapsed,elapsed);}catch{/* Metrics cannot override a tool result. */}
    }}
  }
  async executeValue(tool,args) {
    const timing={search:[15000,3],multi_search:[20000,6],fetch_page:[12000,6],github_search:[10000,1],jina_read:[18000,1],jina_search:[18000,1]}[tool];
    if(!timing)throw failure('UNKNOWN_TOOL','Unknown tool.');
    if(this.env.GLOBAL_KILL_SWITCH==='1')throw failure('SERVICE_DISABLED','Service is disabled.');
    const id=crypto.randomUUID(),now=Date.now(),deadline=now+timing[0];
    const admitted=this.reserve('tool',id,now,deadline);if(!admitted.ok)throw failure(admitted.code,'Tool admission limit reached.');
    try{return await this.executeAdmitted(tool,args,timing,deadline);}finally{this.finish('tool',id);}
  }
  async executeAdmitted(tool,args,timing,deadline) {
    if(tool==='fetch_page'&&args.render_js)throw failure('BROWSER_DISABLED','Browser rendering is disabled.');
    const cacheable=['search','multi_search'].includes(tool);
    const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['search-v6',this.env.OWNER_ID,tool,canonical(args)])));
    const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
    if(cacheable){const hit=this.readCache(key);if(hit)return{...hit.value,cache:{status:'hit',age_ms:Math.max(0,Date.now()-hit.created)}};if(this.inFlight.has(key))return this.inFlight.get(key);}
    const now=Date.now();
    if(cacheable){
      this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key IN (SELECT key FROM operation_claims WHERE expires<=? ORDER BY expires LIMIT 8)',now);
      const claimed=this.ctx.storage.sql.exec('INSERT INTO operation_claims VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires WHERE expires<=? RETURNING key',key,deadline,now).toArray().length;
      if(!claimed)throw failure('BUSY','Identical operation is still pending.');
    }
    const beforeFetch=async(url,signal)=>{
      const release=await this.network.acquire(signal);let resource,reservation;
      try{
        signal.throwIfAborted();const host=new URL(url).hostname;
        resource=host==='serpapi.com'?'serpapi':host==='api.github.com'?'github':host==='api.tavily.com'?'tavily':host==='r.jina.ai'?'jina_reader':host==='s.jina.ai'?'jina_search':'page';
        let circuit=resource==='page'?null:this.ctx.storage.sql.exec('SELECT blocked_until,reason FROM provider_state WHERE resource=?',resource).toArray()[0];
        if(circuit?.blocked_until>Date.now())throw failure('PROVIDER_COOLDOWN','Upstream provider is temporarily paused.');
        reservation=crypto.randomUUID();const result=this.reserve(resource,reservation,Date.now(),Math.max(Date.now()+1,deadline));
        if(!result.ok)throw failure(result.code,'Upstream request allowance exhausted.');
        let released=false;return(status,headers)=>{if(released)return;released=true;try{
          if(resource!=='page'&&(status===429||status>=500)){this.ctx.storage.sql.exec('INSERT INTO provider_state VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET blocked_until=MAX(blocked_until,excluded.blocked_until),reason=excluded.reason',resource,cooldownUntil(status,headers?.get('retry-after')),status===429?'rate_limited':'unavailable');}
          this.ctx.storage.sql.exec('INSERT INTO provider_observations VALUES(?,?,?,?,1) ON CONFLICT(resource) DO UPDATE SET last_attempt=excluded.last_attempt,last_status=excluded.last_status,last_http_success=COALESCE(excluded.last_http_success,last_http_success),reservations=reservations+1',resource,Date.now(),status>=200&&status<300?Date.now():null,status||null);
          this.finish(resource,reservation);
        }finally{release();}};
      }catch(error){release();throw error;}
    };
    const work=withDeadline(timing[0],async()=>{
      const tasks={search:searchWeb,multi_search:multiSearch,fetch_page:fetchPage,github_search:githubSearch,jina_read:jinaRead,jina_search:jinaSearch};
      const value=await tasks[tool](this.env,args);
      if(cacheable&&!value.errors?.length){const ttl=!value.results?.length?60000:args.mode==='technical'?21600000:args.mode==='news'?120000:args.mode==='commerce'?300000:1800000;this.writeCache(key,value,Date.now(),ttl);}
      return cacheable?{...value,cache:{status:'miss',age_ms:0}}:value;
    },timing[1],{forceNew:true,beforeFetch}).finally(()=>{
      if(cacheable){this.inFlight.delete(key);this.ctx.storage.sql.exec('DELETE FROM operation_claims WHERE key=?',key);}
    });
    if(cacheable)this.inFlight.set(key,work);return work;
  }
  snapshot() {
    if(this.snapshotMemo&&Date.now()-this.snapshotMemo.observed_at<10000)return this.snapshotMemo;
    const sql=this.ctx.storage.sql,now=Date.now(),meta=sql.exec('SELECT entries,bytes FROM cache_meta WHERE id=1').one();
    const observations=Object.fromEntries(sql.exec('SELECT * FROM provider_observations').toArray().map(row=>[row.resource,row]));
    const circuits=Object.fromEntries(sql.exec('SELECT * FROM provider_state').toArray().map(row=>[row.resource,{blocked_until:row.blocked_until,reason:row.reason,active:row.blocked_until>now}]));
    const providers={};
    for(const [name,enabled,secret,limit]of [['serpapi','SERPAPI_ENABLED','SERPAPI_API_KEY',200],['tavily','TAVILY_ENABLED','TAVILY_API_KEY',800]]){
      const used=sql.exec('SELECT COUNT(*) AS used FROM reservations WHERE resource=? AND created>?',name,now-31*86400000).one().used;
      providers[name]={configured:this.env[enabled]==='1'&&!!this.env[secret],...(name==='tavily'?{free_account_verified:this.env.TAVILY_FREE_ACCOUNT_CONFIRMED==='1'}:{}),rolling31day_reserved:used,local_allowance_remaining:Math.max(0,limit-used),last_observed:observations[name]||null,circuit:circuits[name]||null};
    }
    providers.jina_reader={configured:true,authenticated:!!this.env.JINA_API_KEY,last_observed:observations.jina_reader||null,circuit:circuits.jina_reader||null};
    providers.jina_search={configured:!!this.env.JINA_API_KEY,last_observed:observations.jina_search||null,circuit:circuits.jina_search||null};
    const today=sql.exec('SELECT used FROM counters WHERE id=?','tool:day:'+Math.floor(now/86400000)).toArray()[0]?.used||0;
    return this.snapshotMemo={schema:2,observed_at:now,snapshot_max_age_ms:10000,cache:meta,today_tool_admissions:today,tool_metrics:sql.exec('SELECT * FROM tool_metrics').toArray(),providers,limits:{tool_day:500,serpapi_rolling31days:200,serpapi_hour:40,tavily_rolling31days:800},kill_switch:this.env.GLOBAL_KILL_SWITCH==='1',upstream_probes_performed:false};
  }
}
