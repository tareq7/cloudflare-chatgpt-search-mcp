import test from 'node:test';
import assert from 'node:assert/strict';
import {webSearch,mergeEvidence} from '../src/providers/aggregate.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';

// PR69 reconciliation regressions. These import only modules that exist at the v1.13.0 bundle
// (b7395f8), so the same file can be run against the unmodified bundle sources: every test
// marked [fails-on-base] must fail there and pass after the repair. Network is a stub of
// globalThis.fetch (no live calls); parsing, gating and routing run the real code.
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

test('[fails-on-base] mergeEvidence keeps a provider-declared truncation flag on short content',()=>{
 for(const flag of ['truncated','content_truncated','source_truncated']){
  const merged=mergeEvidence([{provider:'tavily',query:'q',results:[{url:'https://a.example/x',title:'A',content:'short clipped text',[flag]:true}]}],10,3,1000,{});
  assert.equal(merged[0].content_truncated,true,flag);
 }
 const clean=mergeEvidence([{provider:'tavily',query:'q',results:[{url:'https://a.example/x',title:'A',content:'short complete text'}]}],10,3,1000,{});
 assert.equal(clean[0].content_truncated,false);
});
test('[fails-on-base] a provider cache hit keeps clipped evidence marked truncated',async()=>{
 const store=new Map();let network=0;
 const providerCache={get:k=>store.get(k)??null,set:(k,v)=>{store.set(k,JSON.parse(JSON.stringify(v)));return true;}};
 const long='Storage latency evidence sentence. '.repeat(220);
 const args={query:'storage latency cache',max_chars_per_result:9000};
 await mockFetch(async url=>{network++;if(new URL(url).hostname==='api.tavily.com')return j({results:[{url:'https://cache.example/doc',title:'Doc',content:long}]});throw new Error('Unexpected '+url);},async()=>{
  const first=await withDeadline(30000,async()=>{currentRun().providerCache=providerCache;return webSearch({TAVILY_API_KEY:'k'},args);},Infinity,{forceNew:true});
  const calls=network;assert.ok(calls>0);
  const second=await withDeadline(30000,async()=>{currentRun().providerCache=providerCache;return webSearch({TAVILY_API_KEY:'k'},args);},Infinity,{forceNew:true});
  assert.equal(network,calls,'second search must be served from the provider cache');
  assert.equal(first.results[0].content_truncated,false,'the live row (7.7 KB) fits the caller limit of 9000');
  assert.equal(second.results[0].content_truncated,true,'cache clipping must not present clipped text as complete');
  assert.equal(second.partial,true);
 });
});

