import test from 'node:test';
import assert from 'node:assert/strict';
import {webSearch} from '../src/providers/aggregate.js';
import {gdeltNews} from '../src/providers/specialized.js';
import {httpText} from '../src/core/http.js';
import {withDeadline} from '../src/core/deadline.js';
const mock=async(fn,body)=>{const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}};
const jina=results=>Response.json({code:200,data:results});
test('content deduplication inspects available excerpts before final display clipping',async()=>{
 const prefix=('The device has a screen protector warranty and careful test results for customers. ').repeat(20);
 await mock(async()=>jina([{url:'https://one.example.com/a',title:'Device warranty',content:prefix+'One final observation is unique.'},{url:'https://two.example.com/b',title:'Device warranty',content:prefix+'Another report disagrees and has a different final observation.'}]),async()=>{
  const r=await webSearch({JINA_API_KEY:'fixture'},{query:'device warranty',providers:['jina'],limit:2,max_chars_per_result:200});
  assert.equal(r.results.length,2);assert.ok(r.results.every(x=>x.content.length<=200));
 });
});
test('verification retains conflicting original provider quotations for the same URL',async()=>{
 const a='The Example Agency reports a device warranty duration of 24 months in 2026.';
 const b='The Example Agency reports a device warranty duration of 12 months in 2026.';
 await mock(async url=>new URL(url).hostname==='s.jina.ai'?jina([{url:'https://example.com/claim',title:'Agency warranty',content:a}]):Response.json({results:[{url:'https://example.com/claim',title:'Agency warranty',content:b}]}),async()=>{
  const claims=[{subject:'Example Agency',metric:'warranty',value:24,unit:'months',time:'2026',source_url:'https://example.com/claim',quote:a},{subject:'Example Agency',metric:'warranty',value:12,unit:'months',time:'2026',source_url:'https://example.com/claim',quote:b}];
  const r=await webSearch({JINA_API_KEY:'fixture',TAVILY_API_KEY:'fixture',TAVILY_ENABLED:'1'},{query:'agency warranty',limit:3,max_chars_per_result:200,verify_claims:true,claims});
  assert.equal(r.verification.conflicts.length,1);assert.equal(r.verification.truth_verified,false);
  assert.equal(r.verification.conflicts[0].values.length,2);
 });
});
test('expanded queries carry their own Arabic and French provider language',async()=>{
 const calls=[];
 await mock(async url=>{calls.push(new URL(url));return jina([{url:'https://example.com/'+calls.length,title:'Warranty',content:'Evidence.'}]);},async()=>{
  const r=await webSearch({JINA_API_KEY:'fixture'},{query:'screen protector warranty',language:'en',providers:['jina'],expansion_languages:['ar','fr'],limit:5});
  assert.equal(r.queries.length,3);assert.deepEqual(calls.map(u=>u.searchParams.get('hl')).sort(),['ar','en','fr']);
 });
});
test('routed GDELT respects relative window and ISO language; explicit batches cannot be ignored',async()=>{
 await mock(async url=>{const u=new URL(url);assert.equal(u.searchParams.get('timespan'),'24h');assert.equal(u.searchParams.get('query'),'football sourcelang:arabic');return Response.json({articles:[]});},async()=>{
  await webSearch({},{query:'football',providers:['gdelt'],language:'ar',time_range:'day'});
 });
 await assert.rejects(gdeltNews({},{query:'test',batches:['20260630201600'],search_in:'doc'}),{code:'INVALID_ARGUMENT'});
});
test('cancelled network admission reports no dispatched request',async()=>{
 const parent=new AbortController();let sent=false,releaseMeta;
 await mock(async()=>{sent=true;return new Response('unexpected');},async()=>{
  await assert.rejects(withDeadline(2000,()=>httpText('https://example.com/',{signal:parent.signal}),2,{beforeFetch:async()=>{parent.abort(new Error('cancel'));return(_s,_h,meta)=>{releaseMeta=meta;};}}));
 });
 assert.equal(sent,false);assert.equal(releaseMeta.dispatched,false);assert.equal(releaseMeta.cancelled,true);
});
