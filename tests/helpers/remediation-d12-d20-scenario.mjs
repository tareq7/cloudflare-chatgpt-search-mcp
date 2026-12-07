// Executed by tests/remediation-d12-d20.test.mjs in a child process with the stub loader
// registered. Real coordinator code, real SQLite, globalThis.fetch stubbed: no network.
// Tests marked [fails-on-base] fail on 2c07939.
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlContext} from './sql-storage.mjs';
const {SearchCoordinator}=await import('../../src/coordinator.js');

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
// Bounds a wait without leaving its own timer armed (the scenarios count armed timers).
function within(promise,ms){let timer;return Promise.race([promise,new Promise(r=>{timer=setTimeout(()=>r({timedOut:true}),ms);})]).finally(()=>clearTimeout(timer));}
async function until(check,ms=3000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('condition not reached');await sleep(5);}}
let route=()=>{throw new Error('Scenario must not reach the network');};
globalThis.fetch=async(url,init={})=>route(new URL(String(url)),init);
const ENV={OWNER_ID:'o',TAVILY_API_KEY:'k',JINA_API_KEY:'k'};
const row=(n,q)=>({url:'https://wave'+n+'.example/doc',title:'Wave '+n+' '+q,content:'Evidence for '+q});
const jinaRow=n=>({url:'https://jina'+n+'.example/doc',title:'Jina '+n,content:'Jina evidence '+n});
function you(init,call){
 const q=JSON.parse(init.body);
 if(q.method==='initialize')return j({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18'}});
 if(q.method==='notifications/initialized')return new Response(null,{status:202});
 return call(q);
}
const one=(c,query,...bindings)=>c.ctx.storage.sql.exec(query,...bindings).toArray()[0];
const cacheRows=c=>c.ctx.storage.sql.exec('SELECT created,expires FROM result_cache').toArray();
const timers=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length;
// No pending work survives a settled request: queues, gates, leases, claims and coalescing entries.
function assertDrained(c){
 assert.equal(c.inFlight.size,0,'in-flight coalescing entries drained');
 assert.equal(one(c,'SELECT COUNT(*) n FROM operation_claims').n,0,'operation claims released');
 assert.equal(one(c,"SELECT COUNT(*) n FROM reservations WHERE state='active'").n,0,'execution leases finished');
 for(const [name,gate] of [['tool',c.toolQueue],['long tool',c.longToolQueue],['network',c.network],...c.providerNetworks,...c.pageHostNetworks]){
  assert.equal(gate.active,0,name+' gate has no active holder');assert.equal(gate.queue.length,0,name+' gate has no queued entry');
 }
}
async function settled(c,before){
 await sleep(150);
 assertDrained(c);
 assert.ok(timers()<=before,'timers left armed: '+timers()+' > '+before);
}
const providerRow=(c,section,key)=>c.snapshot().request_telemetry?.[section]?.find(r=>r.key===key);
const unhandled=[];process.on('unhandledRejection',e=>unhandled.push(e));
test.afterEach(()=>{assert.deepEqual(unhandled.splice(0),[],'no unhandled rejections');});

test('[fails-on-base] deadline expiry: the partial snapshot is returned and the abandoned run is not cached as complete',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);let jinaSignal;const before=timers();
 route=(u,init)=>{
  if(u.hostname==='api.tavily.com')return j({results:[row(1,'alpha'),row(2,'alpha')]});
  if(u.hostname==='s.jina.ai'){jinaSignal=init.signal;return untilAborted(init.signal);}
  throw new Error('Unexpected '+u);
 };
 const started=Date.now();
 const res=await c.executeAdmitted('web_search',{query:'alpha widget latency',limit:5},[400,32],Date.now()+400);
 assert.ok(Date.now()-started<1200,'the tool deadline bounds the request');
 assert.equal(res.partial,true);
 assert.ok(res.errors.some(e=>e.provider==='jina'&&e.code==='DEADLINE_EXCEEDED'),JSON.stringify(res.errors));
 assert.equal(jinaSignal.aborted,true,'the straggling provider request is aborted');
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[],'the late, incomplete continuation of an expired run must not be cached');
});

test('[fails-on-base] HTTP 429 (with and without Retry-After) and 503 are never cached and are classified per provider',async()=>{
 for(const [label,tavily,retryAfter] of [['with Retry-After',()=>j({detail:'slow'},429,{'retry-after':'7'}),'7'],['without Retry-After',()=>j({detail:'slow'},429),undefined]]){
  const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
  route=u=>{
   if(u.hostname==='api.tavily.com')return tavily();
   if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});
   throw new Error('Unexpected '+u);
  };
  const r=await c.execute('web_search',{query:'gamma rate limit '+label});
  assert.equal(r.ok,true,label);assert.equal(r.value.partial,true,label);
  const error=r.value.errors.find(e=>e.provider==='tavily');
  assert.equal(error.http_status,429,label);assert.equal(error.retry_after,retryAfter,label);
  await settled(c,before);
  assert.deepEqual(cacheRows(c),[],label+': a partial result caused by a 429 is not cached');
  const tavilyRow=providerRow(c,'providers','tavily');
  assert.ok(tavilyRow?.outcomes.rate_limited>=1,label+': fetch outcome rate_limited: '+JSON.stringify(c.snapshot().request_telemetry));
  assert.equal(providerRow(c,'provider_results','tavily')?.outcomes.rate_limited,1,label);
  assert.equal(providerRow(c,'provider_results','jina')?.outcomes.ok,1,label);
  assert.equal(providerRow(c,'tools','web_search')?.outcomes.partial,1,label);
 }
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 route=u=>{if(u.hostname==='s.jina.ai')return j({error:'down'},503);throw new Error('Unexpected '+u);};
 const r=await c.execute('jina_search',{query:'gamma unavailable'});
 assert.equal(r.ok,false);
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[],'a 503 failure is not cached');
 assert.equal(providerRow(c,'providers','jina_search')?.outcomes.unavailable,1,'fetch outcome unavailable');
});

test('empty successful results are cached as before, with the short empty-result TTL',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 route=(u,init)=>{
  if(u.hostname==='api.tavily.com')return j({results:[]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[]});
  if(u.hostname==='api.you.com')return you(init,()=>j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[]}}}}));
  throw new Error('Unexpected '+u);
 };
 const r=await c.execute('web_search',{query:'delta empty case'});
 assert.equal(r.ok,true);assert.deepEqual(r.value.results,[]);assert.equal(r.value.partial,false);
 await settled(c,before);
 const rows=cacheRows(c);
 assert.equal(rows.length,1);assert.equal(rows[0].expires-rows[0].created,60000);
});

test('[fails-on-base] empty and partial provider results are recorded per provider',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);
 route=(u,init)=>{
  if(u.hostname==='api.tavily.com')return j({results:[]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[]});
  if(u.hostname==='api.you.com')return you(init,()=>j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[]}}}}));
  throw new Error('Unexpected '+u);
 };
 await c.execute('web_search',{query:'delta empty telemetry'});
 assert.equal(providerRow(c,'provider_results','tavily')?.outcomes.empty,1);
 assert.equal(providerRow(c,'provider_results','jina')?.outcomes.empty,1);
 assert.equal(providerRow(c,'tools','web_search')?.outcomes.empty,1);
});

test('[fails-on-base] cancellation while queued removes the queue entry at once; cancellation in flight aborts the fetch',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();const upstream=[];
 route=(u,init)=>{upstream.push(init.signal);return untilAborted(init.signal);};
 const holders=[0,1,2,3].map(i=>{const controller=new AbortController();return {controller,result:c.execute('fetch_page',{url:'https://hold'+i+'.example/page'},{signal:controller.signal})};});
 await until(()=>c.toolQueue.active===4&&upstream.length===4);
 const queued=new AbortController();
 const waiting=c.execute('fetch_page',{url:'https://queued.example/page'},{signal:queued.signal});
 await until(()=>c.toolQueue.queue.length===1);
 let started=Date.now();queued.abort();
 const outcome=await within(waiting,1500);
 assert.ok(!outcome.timedOut,'a cancelled queued request settles promptly, not at the queue deadline');
 assert.equal(outcome.ok,false);assert.equal(outcome.code,'CANCELLED');
 assert.ok(Date.now()-started<500);
 assert.equal(c.toolQueue.queue.length,0,'the cancelled queue entry is removed');
 assert.equal(upstream.length,4,'the cancelled queued request never reached the network');
 started=Date.now();
 for(const h of holders)h.controller.abort();
 const results=await Promise.all(holders.map(h=>h.result));
 assert.ok(Date.now()-started<1000,'in-flight cancellation does not wait for the tool deadline');
 for(const r of results){assert.equal(r.ok,false);assert.equal(r.code,'CANCELLED');}
 assert.ok(upstream.every(s=>s.aborted),'every in-flight provider fetch is aborted');
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[]);
 assert.equal(providerRow(c,'tools','fetch_page')?.outcomes.cancelled,5,JSON.stringify(c.snapshot().request_telemetry));
 assert.equal(providerRow(c,'providers','page')?.outcomes.cancelled,4);
 const stored=c.telemetryReport({traffic:'all'}).rows.find(r=>r.tool==='fetch_page');
 assert.equal(stored.outcomes.skipped,5,'stored classes are unchanged: cancellations are skipped calls');
 assert.equal(stored.outcomes.upstream_error,0);
 assert.equal(c.snapshot().tool_metrics.find(r=>r.tool==='fetch_page').errors,0,'cancellations are not tool-health failures');
 assert.deepEqual(c.telemetryReport({traffic:'all'}).extraction,[],'cancelled reads are not extraction attempts');
});

test('[fails-on-base] an aggregate cancelled mid-flight returns a partial result, aborts stragglers and caches nothing',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let jinaSignal;
 route=(u,init)=>{
  if(u.hostname==='api.tavily.com')return j({results:[row(1,'epsilon')]});
  if(u.hostname==='s.jina.ai'){jinaSignal=init.signal;return untilAborted(init.signal);}
  throw new Error('Unexpected '+u);
 };
 const controller=new AbortController();
 const pending=c.execute('web_search',{query:'epsilon cancel case'},{signal:controller.signal});
 await until(()=>jinaSignal);await sleep(50);
 const started=Date.now();controller.abort();
 const r=await within(pending,1500);
 assert.ok(!r.timedOut,'cancellation settles promptly');
 assert.ok(Date.now()-started<500);
 // PR #97 review: the promised partial snapshot, not a CANCELLED error, must come back.
 assert.equal(r.ok,true,JSON.stringify(r));
 assert.equal(r.value.partial,true);
 assert.deepEqual(r.value.results.map(x=>x.url),['https://wave1.example/doc'],'the completed provider results are retained');
 assert.ok(r.value.errors.some(e=>e.provider==='jina'&&e.code==='CANCELLED'),JSON.stringify(r.value.errors));
 assert.equal(jinaSignal.aborted,true);
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[]);
 assert.equal(providerRow(c,'tools','web_search')?.outcomes.cancelled,1);
 assert.equal(providerRow(c,'providers','jina_search')?.outcomes.cancelled,1);
});

test('[fails-on-base] request telemetry separates admission wait from network time per provider',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 route=async u=>{if(u.hostname!=='s.jina.ai')throw new Error('Unexpected '+u);await sleep(250);return j({code:200,data:[jinaRow(1)]});};
 // The Jina search gate admits two requests at a time: the third waits for a slot.
 const results=await Promise.all([1,2,3].map(i=>c.execute('jina_search',{query:'eta separation '+i})));
 for(const r of results)assert.equal(r.ok,true);
 await settled(c,before);
 const snap=c.snapshot().request_telemetry;
 const jina=snap.providers.find(r=>r.key==='jina_search');
 assert.equal(jina.count,3);assert.equal(jina.outcomes.ok,3);
 assert.ok(jina.queue_ms.max_ms>=150,'one request waited for admission: '+JSON.stringify(jina));
 assert.ok(jina.network_ms.max_ms>=200,'network time is measured');
 assert.ok(jina.network_ms.max_ms<450,'network time excludes the admission wait: '+JSON.stringify(jina));
 const tool=snap.tools.find(r=>r.key==='jina_search');
 assert.equal(tool.count,3);assert.ok(tool.queue_ms.max_ms<150,'the tool queue had free slots');assert.ok(tool.run_ms.max_ms>=400);
 const text=JSON.stringify(snap);
 assert.equal(text.includes('eta separation'),false,'no query text is retained');
 assert.equal(text.includes('jina1.example'),false,'no result URL is retained');
});

test('[fails-on-base] telemetry is passive: a failing observation write or recorder never changes the result',async()=>{
 const {ctx}=sqlContext(),exec=ctx.storage.sql.exec;
 ctx.storage.sql.exec=(query,...bindings)=>{if(/INSERT INTO provider_observations/.test(query))throw new Error('rows written limit exceeded');return exec(query,...bindings);};
 const c=new SearchCoordinator(ctx,ENV);const before=timers();
 route=u=>{if(u.hostname==='s.jina.ai')return j({code:200,data:[jinaRow(1)]});throw new Error('Unexpected '+u);};
 const r=await c.execute('jina_search',{query:'theta passive'});
 assert.equal(r.ok,true,'a failed observation write must not fail the request: '+JSON.stringify(r));
 assert.deepEqual(r.value.results.map(x=>x.url),['https://jina1.example/doc']);
 await settled(c,before);
 const d=new SearchCoordinator(sqlContext().ctx,ENV);
 d.requestTelemetry={record(){throw new Error('recorder failed');},snapshot(){throw new Error('recorder failed');}};
 const s=await d.execute('jina_search',{query:'theta passive recorder'});
 assert.equal(s.ok,true,JSON.stringify(s));
 assert.doesNotThrow(()=>d.snapshot());
});

test('[fails-on-base] a coalesced waiter is bounded by its own deadline, not the leader\'s',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let calls=0;
 route=(u,init)=>{calls++;return untilAborted(init.signal);};
 const leader=c.executeAdmitted('jina_search',{query:'iota shared'},[2500,1],Date.now()+2500).then(v=>({v}),e=>({e}));
 await until(()=>calls===1);
 const started=Date.now();
 const waiter=await c.executeAdmitted('jina_search',{query:'iota shared'},[300,1],Date.now()+300).then(v=>({v}),e=>({e}));
 assert.ok(Date.now()-started<900,'waited '+(Date.now()-started)+' ms past a 300 ms deadline');
 assert.equal(waiter.e?.code,'DEADLINE_EXCEEDED');
 assert.equal(calls,1,'the waiter shares the leader\'s request instead of duplicating it');
 assert.equal((await leader).e?.code,'DEADLINE_EXCEEDED');
 await settled(c,before);
});
