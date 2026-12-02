import test from 'node:test';
import assert from 'node:assert/strict';
import {webSearch} from '../src/providers/aggregate.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';

// PR69 reconciliation regressions. These import only modules that exist at the v1.13.0 bundle
// (b7395f8), so the same file can be run against the unmodified bundle sources: every test
// marked [fails-on-base] must fail there and pass after the repair. Network is a stub of
// globalThis.fetch (no live calls); parsing, gating and routing run the real code.
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

test('[fails-on-base] unfinished provider jobs are aborted when latency_budget_ms ends the search',async()=>{
 let slowSignal;
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='api.tavily.com')return j({results:[{url:'https://fast.example/doc',title:'Fast',content:'latency budget cancel test'}]});
  if(u.hostname==='s.jina.ai'){slowSignal=init.signal;await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));}
  throw new Error('Unexpected '+url);
 },async()=>{
  const started=Date.now();
  const res=await webSearch({TAVILY_API_KEY:'k',JINA_API_KEY:'k'},{query:'latency budget cancel test',latency_budget_ms:2000});
  assert.ok(Date.now()-started<5000);
  assert.equal(res.partial,true);assert.equal(res.results[0].url,'https://fast.example/doc');
  assert.ok(res.errors.some(e=>e.provider==='jina'&&e.code==='LATENCY_BUDGET_EXCEEDED'));
  assert.ok(slowSignal,'the slow request must have been dispatched');
  assert.equal(slowSignal.aborted,true,'the straggler request must be aborted, not left running');
 });
});
test('a caller deadline or cancellation aborts in-flight provider jobs and the partial snapshot is returned (guard)',async()=>{
 let slowSignal;
 await mockFetch(async(url,init)=>{
  if(new URL(url).hostname==='s.jina.ai'){slowSignal=init.signal;await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));}
  throw new Error('Unexpected '+url);
 },async()=>{
  for(const budget of [undefined,20000]){
   slowSignal=undefined;
   const res=await withDeadline(300,()=>webSearch({JINA_API_KEY:'k'},{query:'cancel test',...(budget?{latency_budget_ms:budget}:{})}),Infinity,{forceNew:true});
   assert.equal(res.partial,true);assert.ok(res.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
   assert.equal(slowSignal?.aborted,true,'budget '+budget);
  }
 });
});
test('request attempts used by budgeted provider jobs are charged to the caller run (guard)',async()=>{
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.hostname==='api.tavily.com')return j({results:[{url:'https://fast.example/doc',title:'Fast',content:'attempt accounting test'}]});
  if(u.hostname==='s.jina.ai')return j({code:200,data:[{url:'https://jina.example/doc',title:'J',content:'attempt accounting test'}]});
  throw new Error('Unexpected '+url);
 },async()=>{
  const used=await withDeadline(30000,async()=>{await webSearch({TAVILY_API_KEY:'k',JINA_API_KEY:'k'},{query:'attempt accounting test',latency_budget_ms:5000});return currentRun().attempts;},50,{forceNew:true});
  assert.equal(used,2);
 });
});
