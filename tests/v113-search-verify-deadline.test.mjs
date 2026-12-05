import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {searchAndVerify,VERIFY_BUDGET} from '../src/research/orchestrate.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

// Deterministic deadline boundaries: Date and setTimeout are mocked together and time
// moves only when a stub calls tick(), so expiry happens at an exact point in the flow.
// Search and verification are stubs; no test reaches the network.
const valid=value=>TOOL_OUTPUT_SCHEMAS.search_and_verify.safeParse(value).success;
const flush=()=>new Promise(r=>setImmediate(r));
async function withFakeClock(body){
 mock.timers.enable({apis:['setTimeout','Date']});
 try{return await body(ms=>mock.timers.tick(ms));}finally{mock.timers.reset();}
}
const untilAborted=()=>new Promise((_,reject)=>{const signal=currentRun().signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
const row=(url,unit,query='q')=>({url,title:'T '+url,content:'c',independence_unit:unit,queries:[query]});
const searchResult=results=>({queries:['q'],routing:{category:'general'},providers:[{provider:'tavily',query:'q'}],errors:[],partial:false,results});
const passage={start:0,end:10,matched_terms:1,quote_match:false,flags:[],quarantined:false,untrusted_excerpt:'excerpt'};
const verified=url=>({url,title:'V '+url,extraction:'direct',source_flags:[],passages:[passage]});

// ---- Defect 1: composite deadline ----

test('search_and_verify returns a composite deadline result without starting search when the deadline already passed',async()=>{
 await withFakeClock(async()=>{
  let searches=0,inner;
  await withDeadline(1000,async()=>{
   currentRun().deadlineAt=Date.now()-1; // deadline boundary already crossed, timer not yet fired
   inner=await searchAndVerify({},{query:'q'},{search:async()=>{searches++;return searchResult([row('https://a.example/1','a.example')]);},verify:async()=>{throw new Error('verify must not run');}});
   return inner;
  });
  assert.equal(searches,0,'runSearch must not start after the composite deadline');
  assert.ok(valid(inner),'deadline result must satisfy the composite schema');
  assert.equal(inner.partial,true);
  assert.deepEqual(inner.verified_sources,[]);
  assert.equal(inner.summary.attempted_verifications,0);
  assert.ok(inner.search.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
 });
});

test('search_and_verify does not start search when the composite run is already aborted',async()=>{
 await withFakeClock(async tick=>{
  let searches=0,inner;
  await withDeadline(1000,async()=>{
   tick(1000); // the composite deadline fires before the nested search starts
   assert.equal(currentRun().signal.aborted,true);
   inner=await searchAndVerify({},{query:'q'},{search:async()=>{searches++;return searchResult([]);}});
  }).catch(()=>{});
  assert.equal(searches,0);
  assert.ok(valid(inner));
  assert.equal(inner.partial,true);
 });
});

test('a timeout during the nested search preserves the outer onDeadline and returns a composite partial result',async()=>{
 await withFakeClock(async tick=>{
  let outerCalls=0,outerThis;
  const res=await withDeadline(1000,()=>{
   const run=currentRun();
   run.onDeadline=function(){outerCalls++;outerThis=this;};
   return searchAndVerify({},{query:'q'},{
    search:async()=>{
     // Mirrors runSearch: it installs its own legacy snapshot on the current run.
     const results=[row('https://a.example/1','a.example')];
     currentRun().onDeadline=()=>({...searchResult(results),errors:[{code:'DEADLINE_EXCEEDED'}],partial:true});
     const pending=untilAborted();tick(1000);return pending;
    },
    verify:async()=>{throw new Error('verify must not run after the deadline');},
   });
  });
  assert.equal(outerCalls,1,'outer onDeadline fires exactly once');
  assert.equal(typeof outerThis,'object');
  assert.ok(valid(res),'timed-out result must satisfy the composite schema: '+JSON.stringify(res).slice(0,200));
  assert.equal(res.partial,true);
  assert.deepEqual(res.search.results.map(r=>r.url),['https://a.example/1'],'search progress is kept');
  assert.equal(res.search.partial,true);
  assert.deepEqual(res.verified_sources,[]);
  await flush();
  assert.equal(outerCalls,1);
 });
});

test('the real runSearch nested in search_and_verify cannot overwrite the composite snapshot',async()=>{
 const oldFetch=globalThis.fetch;
 try{
  await withFakeClock(async tick=>{
   let outerCalls=0,fetches=0;
   globalThis.fetch=(_url,init={})=>{fetches++;const p=new Promise((_,reject)=>init.signal?.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));setImmediate(()=>tick(1000));return p;};
   const res=await withDeadline(1000,()=>{
    currentRun().onDeadline=()=>{outerCalls++;};
    return searchAndVerify({TAVILY_API_KEY:'k'},{query:'cloudflare workers limits',providers:['tavily']},{verify:async()=>{throw new Error('verify must not run');}});
   });
   assert.ok(fetches>=1);
   assert.equal(outerCalls,1);
   assert.ok(valid(res),'composite schema: '+JSON.stringify(res).slice(0,200));
   assert.equal(res.partial,true);
   assert.ok(res.search.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
  });
 }finally{globalThis.fetch=oldFetch;}
});

test('a timeout during verification returns finished search and verification progress and ignores late completions',async()=>{
 await withFakeClock(async tick=>{
  let releaseLate,lateCalls=0;const late=new Promise(r=>{releaseLate=r;});
  let firstDone;const first=new Promise(r=>{firstDone=r;});
  const res=await withDeadline(1000,()=>searchAndVerify({},{query:'q',verify_top:3},{
   search:async()=>searchResult([row('https://a.example/1','a.example'),row('https://b.example/1','b.example'),row('https://c.example/1','c.example')]),
   verify:async(_env,a)=>{
    if(a.url.includes('a.example')){firstDone();return verified(a.url);}
    if(a.url.includes('b.example')){await first;await flush();const p=untilAborted();tick(1000);return p;}
    await late;lateCalls++;return verified(a.url); // ignores abort and settles after the timeout
   },
  }));
  assert.ok(valid(res));
  assert.equal(res.partial,true);
  assert.deepEqual(res.verified_sources.map(v=>v.url),['https://a.example/1']);
  assert.equal(res.summary.verified_count,1);
  assert.equal(res.summary.attempted_verifications,3);
  const timedOut=res.verification_errors.filter(e=>e.code==='DEADLINE_EXCEEDED').map(e=>e.url).sort();
  assert.deepEqual(timedOut,['https://b.example/1','https://c.example/1'],'unfinished verifications are reported');
  const frozen=JSON.stringify(res);
  releaseLate();await flush();await flush();
  assert.equal(lateCalls,1);
  assert.equal(JSON.stringify(res),frozen,'late verification must not mutate the returned deadline result');
 });
});

test('search_and_verify leaves no stale deadline callback after it resolves',async()=>{
 await withFakeClock(async tick=>{
  let outerCalls=0,inner;const outer=()=>{outerCalls++;};
  await assert.rejects(withDeadline(1000,async()=>{
   currentRun().onDeadline=outer;
   inner=await searchAndVerify({},{query:'q'},{search:async()=>{currentRun().onDeadline=()=>({stale:'search'});return searchResult([row('https://a.example/1','a.example')]);},verify:async(_e,a)=>verified(a.url)});
   assert.equal(currentRun().onDeadline,outer,'caller onDeadline is restored');
   assert.equal(currentRun().deadlineCallbacks.length,0,'no registered callback outlives the call');
   const p=untilAborted();tick(1000);return p; // caller keeps working past the deadline
  }),e=>e.code==='DEADLINE_EXCEEDED','a resolved search_and_verify must not supply a stale snapshot');
  assert.equal(outerCalls,1);
  assert.equal(inner.partial,false);
 });
});

test('nested search keeps the caller deadline, cache and telemetry hooks, and leaves requests for verification',async()=>{
 const providerCache={get:()=>null,set:()=>true},observeQuality=()=>{},beforeFetch=async()=>{},routingObservations={tavily:{samples:1}};
 let seen;
 const parent=await withDeadline(5000,async()=>{
  const run=currentRun();run.providerCache=providerCache;
  await searchAndVerify({},{query:'q'},{search:async()=>{const c=currentRun();seen={deadlineAt:c.deadlineAt,maxAttempts:c.maxAttempts,cache:c.providerCache,observeQuality:c.observeQuality,beforeFetch:c.beforeFetch,routingObservations:c.routingObservations,signal:c.signal};c.attempts+=2;return searchResult([]);}});
  return run;
 },6,{forceNew:true,observeQuality,beforeFetch,routingObservations});
 assert.ok(seen.deadlineAt<=parent.deadlineAt);
 // v1.14: two requests per verification slot (verify_top defaults to 2) are kept for reading sources.
 assert.equal(seen.maxAttempts,6-2*VERIFY_BUDGET.reserved_requests_per_source);
 assert.equal(seen.cache,providerCache);
 assert.equal(seen.observeQuality,observeQuality);
 assert.equal(seen.beforeFetch,beforeFetch);
 assert.equal(seen.routingObservations,routingObservations);
 assert.equal(parent.attempts,2,'nested search attempts are charged to the caller');
});

test('search errors still propagate unchanged when no deadline is involved',async()=>{
 await assert.rejects(withDeadline(5000,()=>searchAndVerify({},{query:'q'},{search:async()=>{throw Object.assign(new Error('bad'),{code:'INVALID_DATE_RANGE'});}})),e=>e.code==='INVALID_DATE_RANGE');
 await assert.rejects(searchAndVerify({},{query:'q'},{search:async()=>{throw Object.assign(new Error('bad'),{code:'INVALID_DATE_RANGE'});}}),e=>e.code==='INVALID_DATE_RANGE');
});

// ---- Defect 2: independence from the final verified URL ----

test('independence units come from the final verified URL so a redirect alias cannot inflate the count',async()=>{
 const res=await searchAndVerify({},{query:'q',verify_top:3},{
  search:async()=>searchResult([row('https://alias.example/go','alias.example'),row('https://www.origin.example/a','origin.example'),row('https://other.example/x','other.example')]),
  verify:async(_env,a)=>a.url.includes('alias.example')?{...verified('https://news.origin.example/landing'),requested_url:a.url}:verified(a.url),
 });
 assert.ok(valid(res));
 const alias=res.verified_sources.find(v=>v.requested_url==='https://alias.example/go');
 assert.equal(alias.independence_unit,'origin.example','unit follows the redirect target');
 assert.equal(alias.requested_independence_unit,'alias.example');
 assert.deepEqual([...res.distinct_verified_units].sort(),['origin.example','other.example']);
 assert.equal(res.summary.distinct_verified_units,2);
 assert.equal(res.summary.verified_count,3);
 assert.equal(res.summary.redirected_unit_count,1);
});

test('a redirect within the same unit or without a usable final URL keeps the requested unit',async()=>{
 const res=await searchAndVerify({},{query:'q',verify_top:2},{
  search:async()=>searchResult([row('https://a.example/1','a.example'),row('https://b.example/1','b.example')]),
  verify:async(_env,a)=>a.url.includes('a.example')?verified('https://www.a.example/moved'):{...verified(a.url),url:undefined},
 });
 assert.deepEqual(res.verified_sources.map(v=>v.independence_unit).sort(),['a.example','b.example']);
 assert.ok(res.verified_sources.every(v=>!('requested_independence_unit' in v)));
 assert.equal(res.summary.distinct_verified_units,2);
 assert.equal(res.summary.redirected_unit_count,0);
});
