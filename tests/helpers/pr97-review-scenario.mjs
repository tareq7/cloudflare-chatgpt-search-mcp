// Executed by tests/pr97-review.test.mjs in a child process with the stub loader registered.
// Real SearchCoordinator, real SQLite, globalThis.fetch stubbed: no network, no provider credits.
// Each test reproduces a PR #97 review finding (numbered as in the PR description).
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlContext} from './sql-storage.mjs';
const {SearchCoordinator}=await import('../../src/coordinator.js');

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
function within(promise,ms){let timer;return Promise.race([promise,new Promise(r=>{timer=setTimeout(()=>r({timedOut:true}),ms);})]).finally(()=>clearTimeout(timer));}
async function until(check,ms=3000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('condition not reached');await sleep(5);}}
let route=()=>{throw new Error('Scenario must not reach the network');};
globalThis.fetch=async(url,init={})=>route(new URL(String(url)),init);
const ENV={OWNER_ID:'o',TAVILY_API_KEY:'k',JINA_API_KEY:'k'};
const row=(n,q)=>({url:'https://wave'+n+'.example/doc',title:'Wave '+n+' '+q,content:'Evidence for '+q});
const jinaRow=n=>({url:'https://jina'+n+'.example/doc',title:'Jina '+n,content:'Jina evidence '+n});
const one=(c,query,...bindings)=>c.ctx.storage.sql.exec(query,...bindings).toArray()[0];
const cacheRows=c=>c.ctx.storage.sql.exec('SELECT created,expires FROM result_cache').toArray();
const timers=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length;
function assertDrained(c){
 assert.equal(c.inFlight.size,0,'in-flight coalescing entries drained');
 assert.equal(one(c,'SELECT COUNT(*) n FROM operation_claims').n,0,'operation claims released');
 assert.equal(one(c,"SELECT COUNT(*) n FROM reservations WHERE state='active'").n,0,'execution leases finished');
 assert.equal(c.remoteRequests.size,0,'remote request registrations released');
 for(const [name,gate] of [['tool',c.toolQueue],['long tool',c.longToolQueue],['network',c.network],...c.providerNetworks,...c.pageHostNetworks]){
  assert.equal(gate.active,0,name+' gate has no active holder');assert.equal(gate.queue.length,0,name+' gate has no queued entry');
 }
}
async function settled(c,before){await sleep(150);assertDrained(c);assert.ok(timers()<=before,'timers left armed: '+timers()+' > '+before);}
const requestRow=(c,section,key)=>c.snapshot().request_telemetry?.[section]?.find(r=>r.key===key);
const storedRow=(c,tool)=>c.telemetryReport({traffic:'all'}).rows.find(r=>r.tool===tool);
const unhandled=[];process.on('unhandledRejection',e=>unhandled.push(e));
test.afterEach(()=>{assert.deepEqual(unhandled.splice(0),[],'no unhandled rejections');});

// Findings 1 and 7 (P1): one caller's cancellation must not cancel work another caller shares.
test('shared work: the first caller cancelling does not abort the request a coalesced caller still awaits',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 let calls=0,upstream,answer;
 route=(u,init)=>{calls++;upstream=init.signal;return new Promise((resolve,reject)=>{answer=()=>resolve(j({code:200,data:[jinaRow(1)]}));init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});});};
 const first=new AbortController(),second=new AbortController();
 const a=c.execute('jina_search',{query:'shared isolation'},{signal:first.signal});
 await until(()=>calls===1);
 const b=c.execute('jina_search',{query:'shared isolation'},{signal:second.signal});
 await until(()=>[...c.inFlight.values()][0]?.subscribers===2);
 first.abort();
 const ra=await within(a,1000);
 assert.ok(!ra.timedOut,'the cancelling caller settles at once');
 assert.equal(ra.ok,false);assert.equal(ra.code,'CANCELLED');
 assert.equal(upstream.aborted,false,'the shared upstream request keeps running for the other caller');
 answer();
 const rb=await within(b,1000);
 assert.equal(rb.ok,true,JSON.stringify(rb));
 assert.equal(rb.value.cache.status,'coalesced');
 assert.deepEqual(rb.value.results.map(r=>r.url),['https://jina1.example/doc']);
 assert.equal(calls,1,'one upstream request served both callers');
 await settled(c,before);
 assert.equal(cacheRows(c).length,1,'the completed shared result is cached normally');
 const tools=requestRow(c,'tools','jina_search');
 assert.equal(tools.outcomes.cancelled,1);assert.equal(tools.outcomes.cache_hit,1,'the coalesced caller');
});

test('shared work: a short first deadline does not limit a later subscriber',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 let calls=0,upstream,answer;
 route=(u,init)=>{calls++;upstream=init.signal;return new Promise((resolve,reject)=>{answer=()=>resolve(j({code:200,data:[jinaRow(4)]}));init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});});};
 const a=c.executeValue('jina_search',{query:'independent shared deadline'},undefined,{deadlineAt:Date.now()+400}).then(value=>({value}),error=>({error}));
 await until(()=>calls===1);
 const b=c.execute('jina_search',{query:'independent shared deadline'});
 await until(()=>[...c.inFlight.values()][0]?.subscribers===2);
 const ra=await within(a,1500);
 assert.equal(ra.error?.code,'DEADLINE_EXCEEDED');
 await sleep(100);
 assert.equal(upstream.aborted,false);
 answer();
 const rb=await within(b,1000);
 assert.equal(rb.ok,true,JSON.stringify(rb));
 assert.equal(rb.value.cache.status,'coalesced');
 assert.deepEqual(rb.value.results.map(r=>r.url),['https://jina4.example/doc']);
 assert.equal(calls,1);
 await settled(c,before);
 assert.equal(cacheRows(c).length,1);
});

test('shared work: a coalesced caller cancelling leaves the first caller\'s request running',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 let calls=0,upstream,answer;
 route=(u,init)=>{calls++;upstream=init.signal;return new Promise((resolve,reject)=>{answer=()=>resolve(j({code:200,data:[jinaRow(2)]}));init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});});};
 const second=new AbortController();
 const a=c.execute('jina_search',{query:'waiter leaves'});
 await until(()=>calls===1);
 const b=c.execute('jina_search',{query:'waiter leaves'},{signal:second.signal});
 await until(()=>[...c.inFlight.values()][0]?.subscribers===2);
 second.abort();
 const rb=await within(b,1000);
 assert.equal(rb.code,'CANCELLED');
 assert.equal(upstream.aborted,false);
 answer();
 const ra=await a;
 assert.equal(ra.ok,true);assert.equal(ra.value.cache.status,'miss');
 await settled(c,before);
});

test('shared work: the shared request is aborted only when every caller has cancelled, and nothing is cached',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 let calls=0,upstream;
 route=(u,init)=>{calls++;upstream=init.signal;return untilAborted(init.signal);};
 const first=new AbortController(),second=new AbortController();
 const a=c.execute('jina_search',{query:'everyone leaves'},{signal:first.signal});
 await until(()=>calls===1);
 const b=c.execute('jina_search',{query:'everyone leaves'},{signal:second.signal});
 await until(()=>[...c.inFlight.values()][0]?.subscribers===2);
 first.abort();await sleep(30);
 assert.equal(upstream.aborted,false,'one caller is still waiting');
 second.abort();
 const [ra,rb]=await Promise.all([within(a,1000),within(b,1000)]);
 for(const r of [ra,rb]){assert.equal(r.ok,false);assert.equal(r.code,'CANCELLED');}
 assert.equal(upstream.aborted,true,'the last caller leaving aborts the shared request');
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[]);
 assert.equal(requestRow(c,'providers','jina_search').outcomes.cancelled,1);
 assert.equal(storedRow(c,'jina_search').outcomes.skipped,2);
 assert.equal(c.snapshot().tool_metrics.find(r=>r.tool==='jina_search').errors,0);
});

// Finding 9: a caller that cancels while the cache key is digested must not get a cache hit.
test('cache hit: an aborted caller gets CANCELLED, never a cached result',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let calls=0;
 route=()=>{calls++;return j({code:200,data:[jinaRow(3)]});};
 const warm=await c.execute('jina_search',{query:'cached answer'});
 assert.equal(warm.ok,true);assert.equal(cacheRows(c).length,1);
 const hit=await c.execute('jina_search',{query:'cached answer'});
 assert.equal(hit.value.cache.status,'hit','the entry is served to a live caller');
 // Abort while executeAdmitted awaits the cache-key digest.
 const during=new AbortController();
 const pending=c.executeAdmitted('jina_search',{query:'cached answer'},[18000,1],Date.now()+18000,during.signal);
 during.abort();
 await assert.rejects(pending,{code:'CANCELLED'});
 const already=new AbortController();already.abort(new DOMException('gone','AbortError'));
 const r=await c.execute('jina_search',{query:'cached answer'},{signal:already.signal});
 assert.equal(r.ok,false);assert.equal(r.code,'CANCELLED');
 assert.equal(calls,1,'no further upstream request');
 await settled(c,before);
});

// Findings 4 and 8 (stored telemetry) and 15 (the result itself): a cancelled aggregate returns
// its partial snapshot, is stored as skipped (not partial) and is never cached.
test('cancelled aggregate: partial result returned, stored as skipped, provider attempts counted once',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let jinaSignal;
 route=(u,init)=>{
  if(u.hostname==='api.tavily.com')return j({results:[row(1,'omega'),row(2,'omega')]});
  if(u.hostname==='s.jina.ai'){jinaSignal=init.signal;return untilAborted(init.signal);}
  throw new Error('Unexpected '+u);
 };
 const controller=new AbortController();
 const pending=c.execute('web_search',{query:'omega cancelled aggregate'},{signal:controller.signal});
 await until(()=>jinaSignal);await sleep(50);controller.abort('client went away');
 const r=await within(pending,1500);
 assert.equal(r.ok,true,JSON.stringify(r));
 assert.equal(r.value.partial,true);
 assert.deepEqual(r.value.results.map(x=>x.url).sort(),['https://wave1.example/doc','https://wave2.example/doc']);
 assert.ok(r.value.errors.some(e=>e.provider==='jina'&&e.code==='CANCELLED'),JSON.stringify(r.value.errors));
 assert.ok(!r.value.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[]);
 const stored=storedRow(c,'web_search');
 assert.equal(stored.outcomes.skipped,1,'stored as a cancellation: '+JSON.stringify(stored.outcomes));
 assert.equal(stored.outcomes.partial,0);
 assert.equal(c.snapshot().tool_metrics.find(r=>r.tool==='web_search').errors,0);
 assert.equal(requestRow(c,'tools','web_search').outcomes.cancelled,1);
 assert.equal(requestRow(c,'tools','web_search').outcomes.partial,0);
 const tavily=requestRow(c,'provider_results','tavily'),jina=requestRow(c,'provider_results','jina');
 assert.equal(tavily.count,1);assert.equal(tavily.outcomes.ok,1);
 assert.equal(jina.count,1);assert.equal(jina.outcomes.cancelled,1);assert.equal(jina.outcomes.failed,0);
 const quality=c.qualityReport({traffic:'all'}).rows;
 const jinaQuality=quality.find(q=>q.provider==='jina');
 assert.equal(jinaQuality.errors,0,'a cancellation never lowers provider quality');assert.equal(jinaQuality.skipped,1);
});

// Finding 14: a coded abort reason that is not CANCELLED (the MCP SDK's ConnectionClosed, ABORT_ERR)
// is a cancellation, not a provider or tool failure.
test('a coded, non-CANCELLED abort reason is normalized to CANCELLED end to end',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let upstream;
 route=(u,init)=>{upstream=init.signal;return untilAborted(init.signal);};
 const controller=new AbortController();
 const pending=c.execute('jina_search',{query:'coded abort'},{signal:controller.signal});
 await until(()=>upstream);
 controller.abort(Object.assign(new Error('Connection closed'),{code:'ABORT_ERR'}));
 const r=await within(pending,1000);
 assert.equal(r.ok,false);assert.equal(r.code,'CANCELLED',JSON.stringify(r));
 await settled(c,before);
 assert.equal(storedRow(c,'jina_search').outcomes.skipped,1);
 assert.equal(c.snapshot().tool_metrics.find(r=>r.tool==='jina_search').errors,0);
 assert.equal(requestRow(c,'providers','jina_search').outcomes.cancelled,1);
});

// Finding 5 / priority 6: Jina 5xx keeps its status, so it is counted as unavailable.
test('Jina HTTP 503 is an error with its status and is counted as unavailable in every section',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();
 route=u=>{if(u.hostname==='s.jina.ai')return j({error:'down'},503);if(u.hostname==='api.tavily.com')return j({results:[row(5,'sigma')]});throw new Error('Unexpected '+u);};
 const r=await c.execute('jina_search',{query:'sigma outage'});
 assert.equal(r.ok,false);assert.equal(r.code,'JINA_UNAVAILABLE',JSON.stringify(r));assert.equal(r.status,503,JSON.stringify(r));
 assert.equal(requestRow(c,'tools','jina_search').outcomes.unavailable,1);
 await settled(c,before);
 // A fresh coordinator: the 503 above rightly opened the Jina circuit on the first one.
 const d=new SearchCoordinator(sqlContext().ctx,ENV);
 const w=await d.execute('web_search',{query:'sigma outage aggregate'});
 assert.equal(w.ok,true);
 assert.equal(w.value.errors.find(e=>e.provider==='jina')?.http_status,503,JSON.stringify(w.value.errors));
 assert.equal(requestRow(d,'provider_results','jina').outcomes.unavailable,1);
 assert.equal(requestRow(d,'provider_results','jina').outcomes.failed,0);
 assert.equal(requestRow(d,'provider_results','tavily').outcomes.ok,1);
 await settled(d,before);
});

// Finding 11 / priority 8: Durable Object RPC carries plain data; the object enforces the deadline
// and honours an explicit cancelRequest() call.
test('remote request: timeout_ms is enforced by the coordinator with its own timer',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();let upstream;
 route=(u,init)=>{upstream=init.signal;return untilAborted(init.signal);};
 const started=Date.now();
 const r=await within(c.execute('jina_search',{query:'remote deadline'},{request_id:'req-deadline-1',timeout_ms:250}),2000);
 assert.ok(!r.timedOut);
 assert.ok(Date.now()-started<1200,'bounded by timeout_ms, not the 18 s tool budget');
 assert.equal(r.ok,false);assert.equal(r.code,'DEADLINE_EXCEEDED');
 assert.equal(upstream.aborted,true,'the in-flight provider request is aborted at the deadline');
 await settled(c,before);
 assert.equal(requestRow(c,'tools','jina_search').outcomes.timeout,1);
});

test('remote request: cancelRequest aborts the matching request, also when it arrives first',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();const upstream=[];
 route=(u,init)=>{upstream.push(init.signal);return untilAborted(init.signal);};
 const pending=c.execute('jina_search',{query:'remote cancel'},{request_id:'req-cancel-1',timeout_ms:18000});
 await until(()=>upstream.length===1);
 assert.equal(c.cancelRequest('req-unknown-1'),false);
 assert.equal(c.cancelRequest('req-cancel-1'),true);
 const r=await within(pending,1000);
 assert.equal(r.code,'CANCELLED');assert.equal(upstream[0].aborted,true);
 assert.equal(c.cancelRequest('req-early-1'),false,'nothing running yet');
 const early=await within(c.execute('jina_search',{query:'remote cancel early'},{request_id:'req-early-1',timeout_ms:18000}),1000);
 assert.equal(early.code,'CANCELLED');assert.equal(upstream.length,1,'a pre-cancelled request never reaches the network');
 for(const bad of [undefined,null,42,'',{},'x'.repeat(65),'has space'])assert.equal(c.cancelRequest(bad),false);
 await settled(c,before);
 assert.equal(c.remoteCancels.size,1,'the unknown id stays a bounded tombstone');
});

// Findings 6 and 16: research_session is one request: its nested calls get the caller's signal
// and the request deadline, a cancelled step is never committed, and the call is in telemetry.
async function startResearch(c){
 const start=await c.execute('research_session',{action:'start',query:'research cancellation case',request_key:'research-key-0001'});
 assert.equal(start.ok,true,JSON.stringify(start));
 return start.value;
}
test('research: cancelling an advance aborts its nested search and does not commit the step',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();const upstream=[];
 route=(u,init)=>{upstream.push(init.signal);return untilAborted(init.signal);};
 const job=await startResearch(c);
 const controller=new AbortController();
 const pending=c.execute('research_session',{action:'advance',job_id:job.job_id,expected_revision:job.revision},{signal:controller.signal});
 await until(()=>upstream.length>=1);await sleep(30);
 controller.abort();
 const r=await within(pending,1500);
 assert.ok(!r.timedOut,'the advance settles at once');
 assert.equal(r.ok,false);assert.equal(r.code,'CANCELLED',JSON.stringify(r));
 assert.ok(upstream.every(s=>s.aborted),'the nested provider requests are aborted');
 const status=await c.execute('research_session',{action:'status',job_id:job.job_id});
 assert.equal(status.value.revision,job.revision,'the cancelled step was not committed');
 assert.equal(status.value.in_flight,false,'its lease was released');
 assert.equal(status.value.searches.length,0);
 await settled(c,before);
 assert.deepEqual(cacheRows(c),[]);
 const tools=requestRow(c,'tools','research_session');
 assert.ok(tools,'research calls appear in request telemetry');
 assert.equal(tools.outcomes.cancelled,1);assert.equal(tools.outcomes.ok,2,'the start and the status read');
 assert.equal(storedRow(c,'research_session').outcomes.skipped,1);
});

test('research: nested calls share the research request deadline',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();const upstream=[];
 route=(u,init)=>{upstream.push(init.signal);return untilAborted(init.signal);};
 const job=await startResearch(c);
 const started=Date.now();
 const r=await within(c.executeValue('research_session',{action:'advance',job_id:job.job_id,expected_revision:job.revision,max_steps:3},undefined,{deadlineAt:Date.now()+400}),3000);
 assert.ok(!r.timedOut);
 assert.ok(Date.now()-started<1500,'the 55 s web_search budget is capped by the research deadline: '+(Date.now()-started)+' ms');
 assert.equal(r.steps_run,1,'no further step starts after the request deadline');
 assert.ok(upstream.every(s=>s.aborted));
 await settled(c,before);
});

test('research: a deadline remotely enforced via timeout_ms bounds a research advance',async()=>{
 const c=new SearchCoordinator(sqlContext().ctx,ENV);const before=timers();const upstream=[];
 route=(u,init)=>{upstream.push(init.signal);return untilAborted(init.signal);};
 const job=await startResearch(c);
 const started=Date.now();
 const r=await within(c.execute('research_session',{action:'advance',job_id:job.job_id,expected_revision:job.revision},{request_id:'req-research-1',timeout_ms:300}),3000);
 assert.ok(!r.timedOut);assert.ok(Date.now()-started<1500);
 assert.ok(upstream.length>0&&upstream.every(s=>s.aborted));
 await settled(c,before);
});
