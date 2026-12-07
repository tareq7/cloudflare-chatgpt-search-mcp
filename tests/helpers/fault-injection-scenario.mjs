// Executed by tests/fault-injection.test.mjs in a child process with the stub loader registered.
// Real SearchCoordinator, real provider adapters, real SQLite (node:sqlite). globalThis.fetch is a
// router over mocked upstreams: an unexpected host throws, so no request can reach a real endpoint.
// Spec §28 scenarios exercised end to end through the coordinator (admission, circuit, cache).
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlContext} from './sql-storage.mjs';
const {SearchCoordinator}=await import('../../src/coordinator.js');
const {classifyError}=await import('../../src/core/telemetry.js');

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
async function until(check,ms=3000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('condition not reached');await sleep(5);}}
let route=()=>{throw new Error('Scenario must not reach the network');};
const hits=[];
globalThis.fetch=async(url,init={})=>{const u=new URL(String(url));hits.push(u.hostname);return route(u,init);};
const count=host=>hits.filter(h=>h===host).length;
const ENV={OWNER_ID:'o',TAVILY_API_KEY:'k',JINA_API_KEY:'k'};
const tavilyRow=n=>({url:'https://tavily'+n+'.example/doc',title:'Tavily '+n+' widget throughput',content:'widget throughput evidence '+n});
const jinaRow=n=>({url:'https://jina'+n+'.example/doc',title:'Jina '+n+' widget throughput',content:'widget throughput evidence '+n});
const youDown=()=>new Response('down',{status:503});
const coordinator=(env=ENV)=>new SearchCoordinator(sqlContext().ctx,env);
const one=(c,query,...bindings)=>c.ctx.storage.sql.exec(query,...bindings).toArray()[0];
const circuit=(c,resource)=>one(c,'SELECT blocked_until,reason FROM provider_state WHERE resource=?',resource);
const cacheRows=c=>c.ctx.storage.sql.exec('SELECT key FROM result_cache').toArray();
const providerRow=(c,section,key)=>c.snapshot().request_telemetry?.[section]?.find(r=>r.key===key);
const errorOf=(value,provider)=>value.errors.find(e=>e.provider===provider);
test.beforeEach(()=>{hits.length=0;});

test('HTTP 429 with Retry-After opens the provider circuit for the requested time; the next call sends no Tavily request',async()=>{
 const c=coordinator(),t0=Date.now();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({detail:'slow down'},429,{'retry-after':'120'});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  throw new Error('Unexpected '+u);
 };
 const first=await c.execute('web_search',{query:'alpha widget throughput'});
 assert.equal(first.ok,true);assert.equal(first.value.partial,true);
 assert.equal(errorOf(first.value,'tavily').http_status,429);assert.equal(errorOf(first.value,'tavily').retry_after,'120');
 const row=circuit(c,'tavily');
 assert.equal(row.reason,'rate_limited');
 assert.ok(row.blocked_until>=t0+120000&&row.blocked_until<=Date.now()+120000,'cooldown follows Retry-After: '+(row.blocked_until-t0));
 const sent=count('api.tavily.com');
 const second=await c.execute('web_search',{query:'beta widget throughput'});
 assert.equal(count('api.tavily.com'),sent,'circuit open: no Tavily request');
 const blocked=errorOf(second.value,'tavily');
 assert.equal(blocked.code,'PROVIDER_COOLDOWN');
 assert.ok(Number(blocked.retry_after)>=115&&Number(blocked.retry_after)<=120,'remaining cooldown is reported: '+blocked.retry_after);
 assert.ok(second.value.results.length>=1,'the other provider still answers');
});

test('credit accounting: a cooldown refusal is counted as refused locally, not as a request sent (D20)',async()=>{
 const {creditAccounting}=await import('../../src/core/telemetry.js');
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({detail:'slow down'},429,{'retry-after':'120'});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  throw new Error('Unexpected '+u);
 };
 await c.execute('web_search',{query:'nu widget throughput'});
 const sent=count('api.tavily.com');
 await c.execute('web_search',{query:'xi widget throughput'});
 assert.equal(count('api.tavily.com'),sent,'the second call is refused by the open circuit');
 const t=creditAccounting(c.requestTelemetry.snapshot()).providers.tavily;
 assert.equal(t.requests_sent,sent,JSON.stringify(t));
 assert.ok(t.refused_locally>=1,JSON.stringify(t));
 assert.equal(t.attempts,t.requests_sent+t.refused_locally);
});

test('HTTP 500, 503 and 521 are bounded transient failures: classified unavailable, circuit opened, never cached',async()=>{
 for(const status of [500,503,521]){
  const c=coordinator();hits.length=0;
  route=u=>{
   if(u.hostname==='api.tavily.com')return j({error:'upstream'},status);
   if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(status)]});
   throw new Error('Unexpected '+u);
  };
  const r=await c.execute('web_search',{query:'gamma widget throughput '+status});
  assert.equal(r.ok,true);assert.equal(r.value.partial,true);
  assert.equal(errorOf(r.value,'tavily').http_status,status);
  assert.equal(count('api.tavily.com'),1,status+': no unbounded retry loop');
  assert.equal(circuit(c,'tavily').reason,'unavailable',status);
  assert.ok(circuit(c,'tavily').blocked_until>Date.now(),status);
  assert.ok(providerRow(c,'providers','tavily').outcomes.unavailable>=1,status);
  assert.deepEqual(cacheRows(c),[],status+': partial result not cached');
 }
});

test('HTTP 404 is a missing record, not an outage: no circuit, distinct telemetry, next call still dispatches',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({detail:'not found'},404);
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  throw new Error('Unexpected '+u);
 };
 const r=await c.execute('web_search',{query:'delta widget throughput'});
 assert.equal(errorOf(r.value,'tavily').http_status,404);
 assert.equal(circuit(c,'tavily'),undefined,'404 opens no circuit');
 const row=providerRow(c,'providers','tavily');
 assert.equal(row.outcomes.unavailable||0,0,'404 is not counted as unavailable');
 assert.equal(row.outcomes.failed,1);
 await c.execute('web_search',{query:'epsilon widget throughput'});
 assert.equal(count('api.tavily.com'),2,'the provider is still used after a 404');
});

test('HTTP 401, 402 and 403 are classified as access or entitlement failures and open no outage circuit',async()=>{
 for(const [tavilyStatus,jinaStatus,jinaCode] of [[401,402,'JINA_CREDITS_EXHAUSTED'],[403,401,'JINA_AUTH_FAILED'],[402,403,'JINA_AUTH_FAILED']]){
  const c=coordinator();
  route=u=>{
   if(u.hostname==='api.tavily.com')return j({detail:'denied'},tavilyStatus);
   if(u.hostname==='s.jina.ai')return j({code:jinaStatus,message:'denied'},jinaStatus);
   if(u.hostname==='api.you.com')return youDown();
   throw new Error('Unexpected '+u);
  };
  const r=await c.execute('web_search',{query:'zeta widget throughput '+tavilyStatus});
  const tavily=errorOf(r.value,'tavily'),jina=errorOf(r.value,'jina');
  assert.equal(tavily.code,'TAVILY_HTTP_'+tavilyStatus);assert.equal(tavily.http_status,tavilyStatus);
  assert.equal(jina.code,jinaCode);assert.equal(jina.http_status,jinaStatus);
  for(const e of [tavily,jina])assert.equal(classifyError(e),'auth_or_quota',JSON.stringify(e));
  assert.equal(circuit(c,'tavily'),undefined);assert.equal(circuit(c,'jina_search'),undefined);
 }
});

test('malformed JSON with HTTP 200 is an invalid response, not an outage and not a success',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return new Response('<html>not json',{status:200,headers:{'content-type':'application/json'}});
  if(u.hostname==='s.jina.ai')return new Response('{"code":200,"data":[',{status:200,headers:{'content-type':'application/json'}});
  if(u.hostname==='api.you.com')return youDown();
  throw new Error('Unexpected '+u);
 };
 const r=await c.execute('web_search',{query:'eta widget throughput'});
 assert.equal(errorOf(r.value,'tavily').code,'TAVILY_INVALID_RESPONSE');
 assert.equal(errorOf(r.value,'jina').code,'JINA_INVALID_RESPONSE');
 assert.equal(r.value.partial,true);assert.deepEqual(r.value.results,[]);
 assert.equal(circuit(c,'tavily'),undefined,'a 200 with a bad body is not an upstream outage');
 assert.deepEqual(cacheRows(c),[],'an invalid response is never cached');
 assert.equal(classifyError(errorOf(r.value,'tavily')),'upstream_error');
});

test('multiple provider failures: the remaining provider results are returned, flagged partial, each failure named',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({error:'x'},503);
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1),jinaRow(2)]});
  // GitHub fails explicitly (503), so its error is asserted rather than a mock throw.
  if(u.hostname==='api.github.com')return j({message:'Service unavailable'},503);
  throw new Error('Unexpected '+u);
 };
 hits.length=0;
 const r=await c.execute('web_search',{query:'theta widget throughput',providers:['tavily','jina','github']});
 assert.equal(r.ok,true);assert.equal(r.value.partial,true);
 assert.ok(r.value.results.length>=2);
 // Both failing providers were called and are reported, each with its own code.
 assert.ok(count('api.tavily.com')>=1&&count('api.github.com')>=1,JSON.stringify(hits));
 const tavily=errorOf(r.value,'tavily'),github=errorOf(r.value,'github');
 assert.ok(tavily&&github,JSON.stringify(r.value.errors));
 assert.notEqual(github.code,undefined);assert.equal(r.value.no_results_reason,undefined);
});

const allDown=u=>{
 if(u.hostname==='api.tavily.com')return j({error:'x'},521);
 if(u.hostname==='s.jina.ai')return j({error:'x'},503);
 if(u.hostname==='api.you.com')return youDown();
 throw new Error('Unexpected '+u);
};
test('all providers fail: no results, partial, every attempted provider named with its status, nothing cached',async()=>{
 const c=coordinator();route=allDown;
 const r=await c.execute('web_search',{query:'iota widget throughput'});
 assert.deepEqual(r.value.results,[]);assert.equal(r.value.partial,true);
 assert.equal(errorOf(r.value,'tavily').http_status,521);
 assert.equal(errorOf(r.value,'jina').http_status,503);
 assert.ok(errorOf(r.value,'you_free'),'the keyless fallback was tried and its failure reported');
 assert.deepEqual(cacheRows(c),[]);
});

// Open defect FI-01 (spec §18 D12, §28 "All providers fail"): web_search with no usable coverage from
// any provider returns ok:true with an ordinary partial result; only the agent `search` tool says
// no_results_reason:'sources_failed'. The tool outcome is telemetered as partial, not as a failure.
test('all providers fail: web_search reports an explicit sources-failed status',async()=>{
 const c=coordinator();route=allDown;
 const r=await c.execute('web_search',{query:'kappa widget throughput'});
 assert.equal(r.value.no_results_reason,'sources_failed',JSON.stringify(Object.keys(r.value||{})));
 assert.equal(r.value.partial,true);
});

test('circuit recovery: one half-open probe at a time; a successful probe clears the circuit, a failed one reopens it',async()=>{
 for(const probeStatus of [200,503]){
  const c=coordinator(),past=Date.now()-1;hits.length=0;
  c.ctx.storage.sql.exec('INSERT INTO provider_state VALUES(?,?,?)','tavily',past,'unavailable');
  let releaseProbe;const probe=new Promise(r=>{releaseProbe=r;});
  route=async u=>{
   if(u.hostname==='api.tavily.com'){await probe;return probeStatus===200?j({results:[tavilyRow(1)]}):j({error:'x'},probeStatus);}
   if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
   throw new Error('Unexpected '+u);
  };
  const probing=c.execute('web_search',{query:'lambda widget throughput '+probeStatus});
  await until(()=>count('api.tavily.com')===1);
  const concurrent=await c.execute('web_search',{query:'mu widget throughput '+probeStatus});
  assert.equal(errorOf(concurrent.value,'tavily').code,'PROVIDER_RECOVERING','a second request during the probe is held back');
  assert.equal(count('api.tavily.com'),1,'only one probe request reaches the provider');
  releaseProbe();await probing;
  if(probeStatus===200){
   assert.equal(circuit(c,'tavily'),undefined,'a successful probe clears the circuit');
   await c.execute('web_search',{query:'nu widget throughput'});
   assert.equal(count('api.tavily.com'),2,'normal traffic resumes');
  }else{
   assert.ok(circuit(c,'tavily').blocked_until>Date.now(),'a failed probe reopens the circuit');
   await c.execute('web_search',{query:'xi widget throughput'});
   assert.equal(count('api.tavily.com'),1,'no request while reopened');
  }
 }
});

test('queue full: a predictable BUSY response with no upstream request; held work is released on cancel',async()=>{
 const c=coordinator();const signals=[];
 route=(u,init)=>{signals.push(init.signal);return untilAborted(init.signal);};
 const controllers=[],pending=[];
 // Capacity: 4 running tools plus 32 queued (coordinator toolQueue).
 for(let i=0;i<36;i++){const controller=new AbortController();controllers.push(controller);pending.push(c.execute('fetch_page',{url:'https://hold'+i+'.example/page'},{signal:controller.signal}));}
 await until(()=>signals.length===4);
 const before=hits.length,started=Date.now();
 const busy=await c.execute('fetch_page',{url:'https://overflow.example/page'});
 assert.equal(busy.ok,false);assert.equal(busy.code,'BUSY');
 assert.ok(Date.now()-started<500,'rejected at once, not after a queue wait');
 assert.equal(hits.length,before,'the rejected request sends nothing upstream');
 assert.equal(classifyError({code:busy.code}),'busy');
 for(const controller of controllers)controller.abort();
 const settled=await Promise.all(pending);
 assert.ok(settled.every(r=>r.ok===false&&r.code==='CANCELLED'));
 assert.ok(signals.every(s=>s.aborted),'in-flight upstream requests are aborted');
 await sleep(50);
 assert.equal(c.toolQueue.active,0);assert.equal(c.toolQueue.queue.length,0);
 assert.equal(one(c,"SELECT COUNT(*) n FROM reservations WHERE state='active'").n,0);
});

test('cache hit: an identical second call sends no provider request',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({results:[tavilyRow(1)]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  if(u.hostname==='api.jina.ai')return j({results:[{index:0,relevance_score:0.9},{index:1,relevance_score:0.5}]});
  throw new Error('Unexpected '+u);
 };
 const args={query:'omicron widget throughput',rerank:false};
 const first=await c.execute('web_search',args);
 assert.equal(first.value.partial,false,JSON.stringify(first.value.errors));
 const sent=hits.length;
 const second=await c.execute('web_search',args);
 assert.equal(second.value.cache.status,'hit');
 assert.equal(hits.length,sent,'no provider call on a cache hit');
 assert.deepEqual(second.value.results.map(r=>r.url),first.value.results.map(r=>r.url));
});

test('duplicate concurrent request: one upstream run is shared (coalesced)',async()=>{
 const c=coordinator();let release;const gate=new Promise(r=>{release=r;});
 route=async u=>{
  await gate;
  if(u.hostname==='api.tavily.com')return j({results:[tavilyRow(1)]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  throw new Error('Unexpected '+u);
 };
 const args={query:'pi widget throughput',rerank:false};
 const a=c.execute('web_search',args);
 await until(()=>hits.length===2);
 const b=c.execute('web_search',args);
 await sleep(20);release();
 const [ra,rb]=await Promise.all([a,b]);
 assert.equal(count('api.tavily.com'),1);assert.equal(count('s.jina.ai'),1);
 assert.deepEqual(new Set([ra.value.cache.status,rb.value.cache.status]),new Set(['miss','coalesced']));
});

test('invalid input, disabled providers and the kill switch send no upstream request',async()=>{
 route=()=>{throw new Error('must not dispatch');};
 const c=coordinator();
 const cases=[
  [c,'web_search',{query:'rho widget',start_date:'2099-01-01'},'INVALID_DATE_RANGE'],
  [c,'fetch_page',{url:'http://127.0.0.1/admin'},'URL_BLOCKED'],
  [c,'fetch_page',{url:'https://user:pw@example.com/'},'URL_BLOCKED'],
  [c,'not_a_tool',{},'UNKNOWN_TOOL'],
  [coordinator({...ENV,TAVILY_ENABLED:'0'}),'tavily_search',{query:'rho widget'},'PROVIDER_DISABLED'],
  [coordinator({...ENV,GLOBAL_KILL_SWITCH:'1'}),'web_search',{query:'rho widget'},'SERVICE_DISABLED'],
 ];
 for(const [target,tool,args,code] of cases){
  const r=await target.execute(tool,args);
  assert.equal(r.ok,false,tool);assert.equal(r.code,code,tool+' '+JSON.stringify(r));
 }
 assert.deepEqual(hits,[],'no request reached any upstream');
});

test('oversized provider response: bounded and classified RESPONSE_TOO_LARGE, other results kept, no outage circuit',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return new Response(JSON.stringify({results:[{url:'https://big.example/',title:'big',content:'x'.repeat(2100000)}]}),{status:200,headers:{'content-type':'application/json'}});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
  throw new Error('Unexpected '+u);
 };
 const r=await c.execute('web_search',{query:'sigma widget throughput',rerank:false});
 assert.equal(errorOf(r.value,'tavily').code,'RESPONSE_TOO_LARGE');
 assert.ok(r.value.results.some(x=>x.url.startsWith('https://jina1.example')),'the other provider results are kept');
 assert.equal(circuit(c,'tavily'),undefined,'a locally refused body is not an upstream outage');
 assert.ok(JSON.stringify(r.value).length<60000,'serialized output stays bounded');
});

// Open defect FI-02 (spec §28 "Oversized response", D19 error classification): Jina's adapter relabels the
// local RESPONSE_TOO_LARGE refusal as JINA_UNAVAILABLE, so an upstream that answered is reported as unavailable.
test('oversized Jina response keeps the RESPONSE_TOO_LARGE classification',async()=>{
 const c=coordinator();
 route=u=>{
  if(u.hostname==='api.tavily.com')return j({results:[tavilyRow(1)]});
  if(u.hostname==='s.jina.ai')return new Response(JSON.stringify({code:200,data:[{url:'https://big.example/',title:'big',content:'x'.repeat(1600000)}]}),{status:200,headers:{'content-type':'application/json'}});
  throw new Error('Unexpected '+u);
 };
 const r=await c.execute('web_search',{query:'tau widget throughput',rerank:false});
 assert.equal(circuit(c,'jina_search'),undefined);
 assert.equal(errorOf(r.value,'jina').code,'RESPONSE_TOO_LARGE');
});
