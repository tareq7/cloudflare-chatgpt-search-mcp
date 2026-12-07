import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {withDeadline} from '../src/core/deadline.js';
import {webSearch} from '../src/providers/aggregate.js';
import {jinaSearch} from '../src/providers/jina.js';
import {clearRemoteSessionCache} from '../src/providers/specialized.js';
import * as telemetry from '../src/core/telemetry.js';

// D12/D20: one deadline and one cancellation signal bound the whole request; passive,
// bounded request telemetry separates admission wait from network time; failed, cancelled
// and timed-out work is never cached as complete. Network is a stub of globalThis.fetch:
// slow upstreams never answer on their own and settle only when their request signal aborts.
// Tests marked [fails-on-base] fail on 2c07939.
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
async function until(check,ms=2000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('condition not reached');await sleep(5);}}
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;clearRemoteSessionCache();try{return await body();}finally{globalThis.fetch=old;clearRemoteSessionCache();}}
const timers=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length;
// Fail on any unhandled rejection (late losers included) and on any timer left armed.
async function noLeaks(body){
 const seen=[];const listener=e=>seen.push(e);process.on('unhandledRejection',listener);
 const before=timers();
 try{const value=await body();await sleep(100);assert.deepEqual(seen,[],'unhandled rejection: '+seen.map(e=>e?.stack||e).join('\n'));assert.ok(timers()<=before,'timers left armed: '+timers()+' > '+before);return value;}
 finally{process.off('unhandledRejection',listener);}
}
const ENV={TAVILY_API_KEY:'k',JINA_API_KEY:'k'};
const row=(n,q)=>({url:'https://wave'+n+'.example/doc',title:'Wave '+n+' '+q,content:'Evidence for '+q});
function you(init,call){
 const q=JSON.parse(init.body);
 if(q.method==='initialize')return j({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18'}});
 if(q.method==='notifications/initialized')return new Response(null,{status:202});
 return call(q);
}
const youEmpty=init=>you(init,()=>j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[]}}}}));

test('[fails-on-base] withDeadline: an external AbortSignal aborts the in-flight request and rejects CANCELLED',async()=>{
 let upstream;
 await mockFetch(async(url,init)=>{upstream=init.signal;return untilAborted(init.signal);},()=>noLeaks(async()=>{
  const controller=new AbortController(),started=Date.now();
  const pending=withDeadline(5000,()=>jinaSearch(ENV,{query:'cancel me'}),1,{signal:controller.signal});
  await until(()=>upstream);controller.abort();
  await assert.rejects(pending,{code:'CANCELLED'});
  assert.ok(Date.now()-started<1000,'cancellation must not wait for the deadline');
  assert.equal(upstream.aborted,true,'the in-flight provider request is aborted');
 }));
});

test('[fails-on-base] withDeadline: an already-aborted signal never starts the task',async()=>{
 const controller=new AbortController();controller.abort();let started=false;
 await assert.rejects(withDeadline(5000,async()=>{started=true;},1,{signal:controller.signal}),{code:'CANCELLED'});
 assert.equal(started,false);
});

test('[fails-on-base] Jina keeps a cancellation classified as CANCELLED instead of JINA_UNAVAILABLE',async()=>{
 let upstream,inner;
 await mockFetch(async(url,init)=>{upstream=init.signal;return untilAborted(init.signal);},()=>noLeaks(async()=>{
  const controller=new AbortController();
  const pending=withDeadline(5000,()=>jinaSearch(ENV,{query:'cancel classification'}).catch(e=>{inner=e;throw e;}),1,{signal:controller.signal});
  await until(()=>upstream);controller.abort();
  await assert.rejects(pending,{code:'CANCELLED'});
  await until(()=>inner);
  assert.equal(inner.code,'CANCELLED','the provider error seen by callers inside the run');
 }));
});

test('[fails-on-base] aggregate cancelled mid-flight returns completed results flagged partial and labels the cancellation',async()=>{
 let jinaSignal;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='api.tavily.com')return j({results:[row(1,'alpha'),row(2,'alpha')]});
  if(u.hostname==='s.jina.ai'){jinaSignal=init.signal;return untilAborted(init.signal);}
  throw new Error('Unexpected '+url);
 },()=>noLeaks(async()=>{
  const controller=new AbortController(),started=Date.now();
  const pending=withDeadline(10000,()=>webSearch(ENV,{query:'alpha cancellation case'}),32,{signal:controller.signal});
  await until(()=>jinaSignal);await sleep(50);controller.abort();
  const res=await pending;
  assert.ok(Date.now()-started<2000);
  assert.equal(jinaSignal.aborted,true,'the straggling provider request is aborted');
  assert.equal(res.partial,true);
  assert.deepEqual(res.results.map(r=>r.url).sort(),['https://wave1.example/doc','https://wave2.example/doc']);
  assert.ok(res.errors.some(e=>e.provider==='jina'&&e.code==='CANCELLED'),JSON.stringify(res.errors));
  assert.ok(!res.errors.some(e=>e.code==='DEADLINE_EXCEEDED'),'a cancellation is not reported as a deadline: '+JSON.stringify(res.errors));
 }));
});

test('aggregate deadline expiry keeps the deadline classification',async()=>{
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='api.tavily.com')return j({results:[row(1,'beta')]});
  if(u.hostname==='s.jina.ai')return untilAborted(init.signal);
  throw new Error('Unexpected '+url);
 },()=>noLeaks(async()=>{
  const res=await withDeadline(400,()=>webSearch(ENV,{query:'beta deadline case'}),32);
  assert.equal(res.partial,true);
  assert.ok(res.errors.some(e=>e.provider==='jina'&&e.code==='DEADLINE_EXCEEDED'),JSON.stringify(res.errors));
 }));
});

test('aggregate fault injection: 429 with and without Retry-After, 503, partial and empty results stay classified',async()=>{
 for(const [label,tavily,expected] of [
  ['429 with Retry-After',()=>j({detail:'slow down'},429,{'retry-after':'7'}),{http_status:429,retry_after:'7'}],
  ['429 without Retry-After',()=>j({detail:'slow down'},429),{http_status:429}],
  ['503',()=>j({detail:'down'},503),{http_status:503}],
 ]){
  await mockFetch(async(url,init)=>{
   const u=new URL(url);
   if(u.hostname==='api.tavily.com')return tavily();
   if(u.hostname==='s.jina.ai')return j({code:200,data:[{url:'https://jina.example/doc',title:'Jina gamma',content:'gamma evidence'}]});
   if(u.hostname==='api.you.com')return youEmpty(init);
   throw new Error('Unexpected '+url);
  },()=>noLeaks(async()=>{
   const res=await withDeadline(10000,()=>webSearch(ENV,{query:'gamma fault case'}),32);
   assert.equal(res.partial,true,label+': one failed provider makes the result partial');
   assert.deepEqual(res.results.map(r=>r.url),['https://jina.example/doc'],label+': the healthy provider still answers');
   const error=res.errors.find(e=>e.provider==='tavily');
   assert.ok(error,label);
   assert.equal(error.http_status,expected.http_status,label);
   assert.equal(error.retry_after,expected.retry_after,label);
  }));
 }
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='api.tavily.com')return j({results:[]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[]});
  if(u.hostname==='api.you.com')return youEmpty(init);
  throw new Error('Unexpected '+url);
 },()=>noLeaks(async()=>{
  const res=await withDeadline(10000,()=>webSearch(ENV,{query:'delta empty case'}),32);
  assert.deepEqual(res.results,[]);
  assert.equal(res.partial,false,'an empty answer from healthy providers is an empty success, not a failure');
  assert.deepEqual(res.errors,[]);
 }));
});

test('[fails-on-base] request telemetry is bounded, enumerated and never throws',()=>{
 const {RequestTelemetry,REQUEST_OUTCOMES}=telemetry;
 assert.equal(typeof RequestTelemetry,'function','RequestTelemetry is exported');
 for(const o of ['ok','empty','partial','rate_limited','unavailable','timeout','cancelled'])assert.ok(REQUEST_OUTCOMES.includes(o),o);
 const t=new RequestTelemetry({maxKeys:8});
 for(let i=0;i<1000;i++)assert.equal(typeof t.record('providers','p'+i,'ok',{queue_ms:i,network_ms:i}),'boolean');
 for(const bad of [[null,'x','ok'],['providers',{},'ok'],['providers','x'.repeat(500),'ok'],['nope','x','ok'],['providers','__proto__','ok'],['providers','constructor','ok']])assert.doesNotThrow(()=>t.record(...bad));
 assert.doesNotThrow(()=>t.record('providers','p0','not-a-class',{queue_ms:NaN,network_ms:-5,other_ms:1e12}));
 assert.doesNotThrow(()=>t.record('providers','p0','ok',null));
 const snap=t.snapshot();
 assert.equal(snap.providers.length,8,'keys per section are capped');
 assert.ok(snap.dropped_keys>=992);
 const p0=snap.providers.find(r=>r.key==='p0');
 assert.equal(p0.outcomes.failed,1,'unknown outcome classes are reported as failed, never added');
 assert.deepEqual(Object.keys(p0.outcomes),[...REQUEST_OUTCOMES]);
 assert.ok(!Object.hasOwn(p0,'other_ms')&&!JSON.stringify(p0).includes('other'),'only enumerated phases are kept');
 const size=JSON.stringify(snap).length;
 for(let i=0;i<5000;i++)t.record('providers','p'+(i%8),REQUEST_OUTCOMES[i%REQUEST_OUTCOMES.length],{queue_ms:i,network_ms:i*2});
 assert.ok(JSON.stringify(t.snapshot()).length<=size*1.2,'storage does not grow with the number of samples');
 assert.equal(telemetry.requestOutcome(undefined,{code:'CANCELLED'}),'cancelled');
 assert.equal(telemetry.requestOutcome(undefined,{code:'DEADLINE_EXCEEDED'}),'timeout');
 assert.equal(telemetry.requestOutcome(undefined,{code:'LATENCY_BUDGET_EXCEEDED'}),'timeout');
 assert.equal(telemetry.requestOutcome(undefined,{code:'TAVILY_HTTP_429',status:429}),'rate_limited');
 assert.equal(telemetry.requestOutcome(undefined,{code:'JINA_RATE_LIMITED'}),'rate_limited');
 assert.equal(telemetry.requestOutcome(undefined,{code:'X',http_status:503}),'unavailable');
 assert.equal(telemetry.requestOutcome({results:[],partial:true}),'partial');
 assert.equal(telemetry.requestOutcome({results:[]}),'empty');
 assert.equal(telemetry.requestOutcome({results:[{}]}),'ok');
 assert.equal(telemetry.fetchOutcome(429,{}),'rate_limited');
 assert.equal(telemetry.fetchOutcome(503,{}),'unavailable');
 assert.equal(telemetry.fetchOutcome(200,{completed:true}),'ok');
 assert.equal(telemetry.fetchOutcome(undefined,{cancelled:true},{code:'CANCELLED'}),'cancelled');
 assert.equal(telemetry.fetchOutcome(undefined,{cancelled:true},{code:'DEADLINE_EXCEEDED'}),'timeout');
 assert.equal(telemetry.fetchOutcome(200,{timed_out:true,completed:false}),'timeout');
});

test('[fails-on-base] a cancellation is stored as skipped, never as a tool-health, provider-quality or extraction failure',async()=>{
 const {countsAsToolHealthFailure}=await import('../src/core/error-catalog.js');
 const {directQuality}=await import('../src/core/search-quality.js');
 const error={code:'CANCELLED'};
 assert.equal(telemetry.classifyError(error),'skipped','stored outcome classes are unchanged; a cancellation is not an upstream_error');
 assert.equal(countsAsToolHealthFailure(error),false);
 const [row]=directQuality('jina_search',{query:'mu'},undefined,error,40);
 assert.equal(row.skipped,1);assert.equal(row.errors,0,'a client hang-up never lowers provider routing health');assert.equal(row.latency_samples,0);
 assert.deepEqual(telemetry.extractionOutcomes('fetch_page',null,error),[],'a cancelled read is not an extraction attempt');
});

// The MCP SDK aborts ctx.mcpReq.signal on notifications/cancelled and on a closed connection.
test('[fails-on-base] the MCP request signal reaches the in-process coordinator; RPC stubs get plain data, never an AbortSignal',async()=>{
 const {createServer}=await import('../src/server.js');
 const seen=[];const execute=async(tool,args,meta)=>{seen.push({tool,meta});return {ok:true,value:{results:[],partial:false}};};
 const controller=new AbortController();
 const local=createServer({PUBLIC_ORIGIN:'https://fixture.example.com',OWNER_ID:'o',LOCAL_COORDINATOR:{execute}});
 const tool=local._registeredTools.web_search;
 await tool.handler(tool.inputSchema.parse({query:'kappa'}),{mcpReq:{signal:controller.signal}});
 assert.equal(seen[0].meta?.signal,controller.signal,'the request signal is passed to the coordinator');
 const page=local._registeredTools.fetch_page;
 await page.handler(page.inputSchema.parse({url:'https://kappa.example/'}),{mcpReq:{signal:controller.signal}});
 assert.equal(seen[1].meta?.signal,controller.signal);
 const remote=createServer({PUBLIC_ORIGIN:'https://fixture.example.com',OWNER_ID:'o',SEARCH_COORDINATOR:{getByName:()=>({execute})}});
 await remote._registeredTools.web_search.handler(tool.inputSchema.parse({query:'kappa'}),{mcpReq:{signal:controller.signal}});
 // PR #97 review: the remote call carries a cancel id and a bounded deadline as plain data.
 const meta=seen[2].meta;
 assert.ok(meta&&!Object.values(meta).some(v=>v instanceof AbortSignal),'an AbortSignal is never sent over Durable Object RPC');
 assert.deepEqual(Object.keys(meta).sort(),['request_id','timeout_ms']);
 assert.match(meta.request_id,/^[A-Za-z0-9_-]{8,64}$/);
 assert.equal(meta.timeout_ms,55000,'the web_search request budget');
 assert.deepEqual(structuredClone(meta),meta,'RPC arguments are structured-clonable');
});

test('[fails-on-base] without a coordinator, a cancelled MCP request aborts the local in-flight fetch',async()=>{
 const {createServer}=await import('../src/server.js');
 let upstream;
 await mockFetch(async(url,init)=>{upstream=init.signal;return untilAborted(init.signal);},()=>noLeaks(async()=>{
  const server=createServer({OWNER_ID:'o'}),tool=server._registeredTools.fetch_page,controller=new AbortController();
  const pending=tool.handler(tool.inputSchema.parse({url:'https://lambda.example/'}),{mcpReq:{signal:controller.signal}});
  await until(()=>upstream);const started=Date.now();controller.abort();
  let timer;const out=await Promise.race([pending,new Promise(r=>{timer=setTimeout(()=>r({timedOut:true}),2000);})]).finally(()=>clearTimeout(timer));
  assert.ok(!out.timedOut,'the local request must not run to its 12 s deadline');
  assert.ok(Date.now()-started<1000);
  assert.equal(out.isError,true);assert.equal(out.structuredContent.code,'CANCELLED');
  assert.equal(upstream.aborted,true);
 }));
});

// The coordinator paths run the real SearchCoordinator on node:sqlite with Workers-only packages
// stubbed, in a child process so the loader cannot affect other tests.
const root=fileURLToPath(new URL('..',import.meta.url));
const BOUND_MS=120000;
test('coordinator: deadline, cancellation, cache and request telemetry under fault injection',async()=>{
 // The child is its own test run: an inherited NODE_TEST_CONTEXT would make it report to this
 // runner instead and exit 0 whatever its tests did.
 const {NODE_TEST_CONTEXT,...env}=process.env;
 const r=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['--no-warnings','--import','./tests/helpers/coordinator-stub-register.mjs','--test','--test-reporter=spec','tests/helpers/remediation-d12-d20-scenario.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',d=>{stdout+=d;});child.stderr.setEncoding('utf8').on('data',d=>{stderr+=d;});
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('scenario exceeded '+BOUND_MS+' ms\nstdout: '+stdout+'\nstderr: '+stderr));},BOUND_MS);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
 });
 assert.equal(r.status,0,r.stdout+'\n'+r.stderr);
});
