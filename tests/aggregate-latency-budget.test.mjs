import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {webSearch,deepSearch} from '../src/providers/aggregate.js';
import {clearRemoteSessionCache} from '../src/providers/specialized.js';
import {withDeadline,currentRun,onDeadline} from '../src/core/deadline.js';

// latency_budget_ms is one absolute deadline for the whole aggregate: the initial provider
// wave, the keyless YOU.COM fallback and the Jina rerank all share it. Network is a stub of
// globalThis.fetch (no live calls). Slow upstreams never answer on their own: they settle only
// when their request signal aborts, so every timing below is driven by the budget alone.
// Tests marked [fails-on-base] fail on 27803c7, where only the initial wave was budgeted.
const BUDGET=2000,TOLERANCE=600;
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;clearRemoteSessionCache();try{return await body();}finally{globalThis.fetch=old;clearRemoteSessionCache();}}
// Fail the test on any unhandled rejection raised while it runs, including late losers, and on
// any timer the aggregate leaves armed once it has returned.
const timers=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length;
async function noUnhandled(body){
 const seen=[];const listener=e=>seen.push(e);process.on('unhandledRejection',listener);
 const before=timers();
 try{const value=await body();await sleep(100);assert.deepEqual(seen,[],'unhandled rejection: '+seen.map(e=>e?.stack||e).join('\n'));assert.ok(timers()<=before,'timers left armed: '+timers()+' > '+before);return value;}
 finally{process.off('unhandledRejection',listener);}
}
const ENV={TAVILY_API_KEY:'k',JINA_API_KEY:'k'};
const FOUND='alpha widget latency',EMPTY='beta gadget latency';
const row=(n,q)=>({url:'https://wave'+n+'.example/doc',title:'Wave '+n+' '+q,content:'Initial wave evidence for '+q});
// The YOU.COM free MCP endpoint: handshake answers at once; tools/call is delegated.
function you(init,call){
 const q=JSON.parse(init.body);
 if(q.method==='initialize')return j({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18'}});
 if(q.method==='notifications/initialized')return new Response(null,{status:202});
 return call(q);
}
const queryOf=init=>JSON.parse(init.body).query;
// Initial wave: Tavily finds rows for FOUND only, Jina finds nothing, so EMPTY needs the fallback.
function wave(u,init,{tavilyDelay=0}={}){
 if(u.hostname==='api.tavily.com')return sleep(tavilyDelay).then(()=>j({results:queryOf(init).includes(FOUND)?[row(1,FOUND),row(2,FOUND)]:[]}));
 if(u.hostname==='s.jina.ai')return j({code:200,data:[]});
 return null;
}
const errorFor=(res,provider,code)=>res.errors.find(e=>e.provider===provider&&e.code===code);

test('[fails-on-base] a slow YOU.COM fallback is aborted at the shared deadline and initial-wave results are returned',async()=>{
 let youSignal,youCalls=0;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  const w=wave(u,init,{tavilyDelay:1000});if(w)return w;
  if(u.hostname==='api.you.com')return you(init,()=>{youCalls++;youSignal=init.signal;return untilAborted(init.signal);});
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const started=Date.now();
  const res=await deepSearch(ENV,{queries:[FOUND,EMPTY],latency_budget_ms:BUDGET});
  const elapsed=Date.now()-started;
  // One budget: the wave used ~1000 ms, so the fallback only had the remaining ~1000 ms.
  assert.ok(elapsed<BUDGET+TOLERANCE,'elapsed '+elapsed+' ms exceeds the latency budget');
  assert.equal(youCalls,1,'the fallback must have been dispatched');
  assert.equal(youSignal.aborted,true,'the straggling fallback request must be aborted');
  assert.deepEqual(res.results.map(r=>r.url).sort(),['https://wave1.example/doc','https://wave2.example/doc']);
  assert.equal(res.partial,true);
  const late=errorFor(res,'you_free','LATENCY_BUDGET_EXCEEDED');
  assert.ok(late,'the aborted fallback is reported: '+JSON.stringify(res.errors));
  assert.equal(late.query,EMPTY);assert.ok(Number.isInteger(late.elapsed_ms));
  assert.ok(!res.providers.some(p=>p.provider==='you_free'));
 }));
});

test('[fails-on-base] a slow Jina rerank is aborted and the un-reranked completed results are returned within budget',async()=>{
 let rerankSignal,rerankCalls=0;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  const w=wave(u,init);if(w)return w;
  if(u.hostname==='api.jina.ai'&&u.pathname==='/v1/rerank'){rerankCalls++;rerankSignal=init.signal;return untilAborted(init.signal);}
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const started=Date.now();
  const res=await webSearch(ENV,{query:FOUND,rerank:true,latency_budget_ms:BUDGET});
  const elapsed=Date.now()-started;
  assert.ok(elapsed<BUDGET+TOLERANCE,'elapsed '+elapsed+' ms exceeds the latency budget');
  assert.equal(rerankCalls,1);assert.equal(rerankSignal.aborted,true,'the straggling rerank request must be aborted');
  assert.equal(res.reranked,false);assert.equal(res.partial,true);
  assert.equal(res.rerank_details,undefined);
  assert.deepEqual(res.results.map(r=>r.url),['https://wave1.example/doc','https://wave2.example/doc'],'un-reranked order is kept');
  assert.ok(res.results.every(r=>r.semantic_rank_score===undefined&&r.relevance_score===undefined));
  const late=errorFor(res,'jina-rerank','LATENCY_BUDGET_EXCEEDED');
  assert.ok(late,'the aborted rerank is reported: '+JSON.stringify(res.errors));
  assert.equal(late.query,FOUND);
 }));
});

test('[fails-on-base] an expired budget never starts the fallback or the rerank',async()=>{
 // The clock jumps past the deadline while the initial wave is answering; no timer fires,
 // so only the remaining-budget check can stop the later stages from starting.
 const realNow=Date.now;let offset=0,waveCalls=0,youCalls=0,rerankCalls=0;
 Date.now=()=>realNow()+offset;
 try{
  await mockFetch(async(url,init)=>{
   const u=new URL(url);
   if(u.hostname==='api.tavily.com'||u.hostname==='s.jina.ai'){if(++waveCalls===4)offset+=BUDGET+1000;return wave(u,init);}
   if(u.hostname==='api.you.com'){youCalls++;return you(init,()=>j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[{url:'https://you.example/doc',title:'You',description:EMPTY}]}}}}));}
   if(u.hostname==='api.jina.ai'){rerankCalls++;return j({results:[{index:0,relevance_score:0.9}]});}
   throw new Error('Unexpected '+url);
  },()=>noUnhandled(async()=>{
   const res=await deepSearch(ENV,{queries:[FOUND,EMPTY],rerank:true,latency_budget_ms:BUDGET});
   assert.equal(waveCalls,4);
   assert.equal(youCalls,0,'fallback must not be called once the budget is spent');
   assert.equal(rerankCalls,0,'rerank must not be called once the budget is spent');
   assert.deepEqual(res.results.map(r=>r.url).sort(),['https://wave1.example/doc','https://wave2.example/doc']);
   assert.equal(res.reranked,false);assert.equal(res.partial,true);
   assert.ok(errorFor(res,'you_free','LATENCY_BUDGET_EXCEEDED')?.query===EMPTY,JSON.stringify(res.errors));
   assert.ok(errorFor(res,'jina-rerank','LATENCY_BUDGET_EXCEEDED'),JSON.stringify(res.errors));
  }));
 }finally{Date.now=realNow;}
});

test('typed provider errors keep their codes and shape inside a latency budget (guard)',async()=>{
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  const w=wave(u,init);if(w)return w;
  if(u.hostname==='api.you.com')return you(init,()=>j({error:'unavailable'},503));
  if(u.hostname==='api.jina.ai')return j({detail:'slow down'},429,{'retry-after':'7'});
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const res=await deepSearch(ENV,{queries:[FOUND,EMPTY],rerank:true,latency_budget_ms:BUDGET});
  const you503=res.errors.find(e=>e.provider==='you_free');
  assert.equal(you503.code,'UPSTREAM_HTTP');assert.equal(you503.http_status,503);assert.equal(you503.query,EMPTY);
  const rerank429=res.errors.filter(e=>e.provider==='jina-rerank');
  assert.equal(rerank429.length,2);
  for(const e of rerank429){assert.equal(e.code,'JINA_RATE_LIMITED');assert.equal(e.http_status,429);assert.equal(e.retry_after,'7');assert.equal(e.message,'Provider or source request failed.');}
  assert.ok(!res.errors.some(e=>e.code==='LATENCY_BUDGET_EXCEEDED'));
  assert.equal(res.reranked,false);assert.equal(res.results.length,2);
 }));
});

test('[fails-on-base] a caller deadline during a budgeted stage propagates its own typed error, not a generic one',async()=>{
 // With latency_budget_ms set, the caller deadline (not the budget) ends the search during the
 // fallback: the exact abort reason reaches the caller and the aggregate does not continue.
 let parentReason,thrown,rerankCalls=0;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  const w=wave(u,init);if(w)return w;
  if(u.hostname==='api.you.com')return you(init,()=>untilAborted(init.signal));
  if(u.hostname==='api.jina.ai'){rerankCalls++;return j({results:[{index:0,relevance_score:0.9}]});}
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const res=await withDeadline(400,async()=>{
   const signal=currentRun().signal;
   try{return await deepSearch(ENV,{queries:[FOUND,EMPTY],rerank:true,latency_budget_ms:20000});}
   catch(e){thrown=e;parentReason=signal.reason;throw e;}
  },Infinity,{forceNew:true});
  await sleep(50);
  assert.ok(thrown,'the aggregate must stop when the caller deadline aborts it');
  assert.equal(thrown,parentReason,'the caller abort reason is propagated unchanged');
  assert.ok(thrown instanceof Error);assert.equal(thrown.code,'DEADLINE_EXCEEDED');
  assert.equal(rerankCalls,0);
  assert.equal(res.partial,true);assert.ok(res.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
  assert.deepEqual(res.results.map(r=>r.url).sort(),['https://wave1.example/doc','https://wave2.example/doc']);
 }));
});

test('[fails-on-base] stage callbacks stay isolated from sibling stages and from the caller run',async()=>{
 const runs={},calls={wave:0,fallback:0,parent:0};let parentRun,unregister;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='s.jina.ai'){
   // A provider inside the initial wave registers its own snapshot on the run it sees.
   runs.wave=currentRun();onDeadline(()=>{calls.wave++;return 'wave-snapshot';});
   return j({code:200,data:[]});
  }
  const w=wave(u,init);if(w)return w;
  if(u.hostname==='api.you.com')return you(init,()=>{
   // A provider inside the fallback overrides the legacy hook and registers a callback.
   runs.fallback=currentRun();currentRun().onDeadline=()=>'fallback-legacy';onDeadline(()=>{calls.fallback++;return 'fallback-snapshot';});
   return untilAborted(init.signal);
  });
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const res=await withDeadline(30000,async()=>{
   parentRun=currentRun();unregister=onDeadline(()=>{calls.parent++;return 'parent-snapshot';});
   const value=await deepSearch(ENV,{queries:[FOUND,EMPTY],latency_budget_ms:BUDGET});
   assert.equal(getEventListeners(parentRun.signal,'abort').length,0,'stage runs must unlink from the caller signal');
   return value;
  },Infinity,{forceNew:true});
  unregister();
  assert.ok(runs.wave&&runs.fallback,'both stages must have run');
  assert.notEqual(runs.wave,parentRun);assert.notEqual(runs.fallback,parentRun);assert.notEqual(runs.fallback,runs.wave,'sibling stages must not share a run');
  assert.equal(runs.fallback.signal.aborted,true);assert.equal(runs.wave.signal.aborted,false,'a later stage expiry must not abort an earlier sibling');
  assert.equal(calls.fallback,1,'the fallback stage callback runs once at its own expiry');
  assert.equal(calls.wave,0,'the wave callback must not run for a sibling expiry');
  assert.equal(calls.parent,0,'the caller callback must not run for a stage expiry');
  assert.equal(parentRun.signal.aborted,false,'a stage expiry must not abort the caller');
  assert.equal(parentRun.deadlineCallbacks.length,0);
  // The stage snapshot value must never replace the aggregate's own response.
  assert.ok(Array.isArray(res.results));assert.deepEqual(res.queries,[FOUND,EMPTY]);
  assert.ok(errorFor(res,'you_free','LATENCY_BUDGET_EXCEEDED'));
 }));
});

test('a caller abort signal is linked into the fallback and rerank stages, not replaced (guard)',async()=>{
 for(const stage of ['fallback','rerank']){
  let seen,parentSignal;
  await mockFetch(async(url,init)=>{
   const u=new URL(url);
   const w=wave(u,init);if(w)return w;
   if(u.hostname==='api.you.com')return you(init,()=>{if(stage!=='fallback')return j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[]}}}});seen=init.signal;return untilAborted(init.signal);});
   if(u.hostname==='api.jina.ai'){seen=init.signal;return untilAborted(init.signal);}
   throw new Error('Unexpected '+url);
  },()=>noUnhandled(async()=>{
   const started=Date.now();
   const res=await withDeadline(400,()=>{parentSignal=currentRun().signal;return stage==='fallback'?deepSearch(ENV,{queries:[FOUND,EMPTY],latency_budget_ms:20000}):webSearch(ENV,{query:FOUND,rerank:true,latency_budget_ms:20000});},Infinity,{forceNew:true});
   assert.ok(Date.now()-started<400+TOLERANCE,stage+': the caller deadline must win over a longer latency budget');
   assert.equal(seen?.aborted,true,stage+': the in-flight request must observe the caller abort');
   assert.equal(seen.reason,parentSignal.reason,stage+': the caller abort reason must reach the request unchanged');
   assert.equal(res.partial,true);assert.ok(res.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
   assert.ok(res.results.length>=1);
  }));
 }
});

test('a budgeted search with fast stages fuses the rerank and still returns complete results (guard)',async()=>{
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  const w=wave(u,init);if(w)return w;
  if(u.hostname==='api.jina.ai')return j({results:[{index:1,relevance_score:0.9},{index:0,relevance_score:0.2}]});
  throw new Error('Unexpected '+url);
 },()=>noUnhandled(async()=>{
  const res=await webSearch(ENV,{query:FOUND,rerank:true,latency_budget_ms:BUDGET});
  assert.equal(res.reranked,true);assert.equal(res.results[0].url,'https://wave2.example/doc');
  assert.ok(!res.errors.some(e=>e.code==='LATENCY_BUDGET_EXCEEDED'));
  assert.equal(res.rerank_details.length,1);
 }));
});
