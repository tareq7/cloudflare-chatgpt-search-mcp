import test from 'node:test';
import assert from 'node:assert/strict';
import {worldBank,federalRegister} from '../src/providers/official.js';
import {withDeadline} from '../src/core/deadline.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {TOOL_SCHEMA} from '../src/generated/tool-schema.js';

const json=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mocked(fn,body){const before=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=before;}}
const row=(over={})=>({indicator:{id:'NY.GDP.MKTP.CD',value:'GDP (current US$)'},country:{id:'SA',value:'Saudi Arabia'},countryiso3code:'SAU',date:'2022',value:1,unit:'',obs_status:'',...over});
const page=rows=>json([{page:1,pages:1,per_page:20,total:rows.length,lastupdated:'2026-01-01'},rows]);
const args={country:'SAU',indicator:'NY.GDP.MKTP.CD',start_year:2020,end_year:2023};
const noSleep={sleep:async()=>{}};

test('D11: World Bank drops records whose country, indicator or year do not match the request',async()=>{
 const rows=[row({date:'2021'}),row({countryiso3code:'BRA',country:{id:'BR',value:'Brazil'}}),row({indicator:{id:'SP.POP.TOTL',value:'Population'}}),row({date:'2019'}),row({date:'2024'}),row({date:2022}),row({date:'20x2'}),row({date:null}),row({date:'2023'})];
 await mocked(async()=>page(rows),async()=>{
  const r=await worldBank({},args,noSleep);
  assert.deepEqual(r.results.map(x=>x.year),['2021','2023']);
  assert.ok(r.results.every(x=>x.country_code==='SAU'&&x.indicator==='NY.GDP.MKTP.CD'));
  assert.equal(r.dropped_records,7);assert.equal(r.partial,true);
 });
});
test('D11: two-letter country requests match the ISO2 id and indicator codes compare case-insensitively',async()=>{
 await mocked(async()=>page([row({date:'2020'})]),async()=>{
  const r=await worldBank({},{...args,country:'sa',indicator:'ny.gdp.mktp.cd'},noSleep);
  assert.equal(r.results.length,1);assert.equal(r.dropped_records,0);assert.equal(r.partial,false);
 });
});
test('D11: World Bank error message arrays become a typed error with a sanitized message',async()=>{
 const payload=[{message:[{id:'120',key:'Invalid value',value:'The provided parameter value is not valid <script>secret</script>'}]}];
 await mocked(async()=>json(payload),async()=>{
  await assert.rejects(worldBank({},args,noSleep),e=>{
   assert.equal(e.code,'UPSTREAM_API_ERROR');assert.equal(e.upstream_error_id,'120');
   assert.ok(!/script|secret/.test(e.message));assert.ok(e.message.length<=200);return true;
  });
 });
});
test('D11: one bounded retry recovers a transient 503 and the delay is injectable',async()=>{
 let calls=0;const delays=[];
 await mocked(async()=>++calls===1?json({},503):page([row()]),async()=>{
  const r=await worldBank({},args,{sleep:async ms=>{delays.push(ms);}});
  assert.equal(r.results.length,1);assert.equal(calls,2);assert.equal(delays.length,1);assert.ok(delays[0]<=2000);
 });
});
test('D11: at most one retry, for 429/502/503/504 without Retry-After only',async()=>{
 for(const status of [429,502,503,504]){
  let calls=0;
  await mocked(async()=>{calls++;return json({},status);},async()=>{
   await assert.rejects(worldBank({},args,noSleep),e=>e.code==='UPSTREAM_HTTP'&&e.status===status&&e.attempts===2);
   assert.equal(calls,2,String(status));
  });
 }
 for(const status of [400,404,500]){
  let calls=0;
  await mocked(async()=>{calls++;return json({},status);},async()=>{await assert.rejects(worldBank({},args,noSleep));assert.equal(calls,1,String(status));});
 }
});
// A timeout or a Retry-After response opens a provider cooldown of at least 30 s in the
// coordinator (src/core/retry-after.js), so a retry could only be refused or bypass it.
test('D11: a network timeout is not retried and the original error is returned',async()=>{
 let calls=0;
 await mocked(async()=>{calls++;throw Object.assign(new Error('Network response deadline exceeded.'),{code:'DEADLINE_EXCEEDED'});},async()=>{
  await assert.rejects(worldBank({},args,noSleep),e=>e.code==='DEADLINE_EXCEEDED'&&e.attempts===undefined);
  assert.equal(calls,1);
 });
});
test('D11: a response with Retry-After is never retried and keeps its status and Retry-After',async()=>{
 for(const retryAfter of ['1','120']){
  let calls=0;const delays=[];
  await mocked(async()=>{calls++;return json({},429,{'retry-after':retryAfter});},async()=>{
   await assert.rejects(worldBank({},args,{sleep:async ms=>{delays.push(ms);}}),e=>e.code==='UPSTREAM_HTTP'&&e.status===429&&e.retryAfter===retryAfter);
   assert.equal(calls,1,retryAfter);assert.deepEqual(delays,[]);
  });
 }
});
// Provider admission sees the same decision the provider acts on: a failure is
// announced as retry_pending only when the retry is actually sent.
const admission=(log,refuse=()=>false)=>async()=>{
 if(refuse(log.length))throw Object.assign(new Error('Upstream provider is temporarily paused.'),{code:'PROVIDER_COOLDOWN',retryAfter:'60'});
 return (status,headers,outcome={})=>log.push({status,retry_pending:!!outcome.retry_pending});
};
test('D11: the remaining tool time is checked when the failure arrives, before the retry',async()=>{
 // Enough time: the failure is announced as retry_pending and the retry is sent.
 let calls=0,log=[];
 await mocked(async()=>++calls===1?json({},503):page([row()]),async()=>{
  const r=await withDeadline(45000,()=>worldBank({},args,noSleep),Infinity,{beforeFetch:admission(log)});
  assert.equal(r.results.length,1);assert.equal(calls,2);
  assert.deepEqual(log,[{status:503,retry_pending:true},{status:200,retry_pending:false}]);
 });
 // 23 s at the start (enough before the request), but the 503 takes 2.6 s: 20.4 s remain,
 // less than the delay plus a full 20 s request. No retry, and the failure is reported
 // to admission as an ordinary failure so the provider circuit counts it.
 calls=0;log=[];
 await mocked(async()=>{calls++;await new Promise(r=>setTimeout(r,2600));return json({},503);},async()=>{
  await assert.rejects(withDeadline(23000,()=>worldBank({},args,noSleep),Infinity,{beforeFetch:admission(log)}),e=>e.code==='UPSTREAM_HTTP'&&e.status===503);
  assert.equal(calls,1,'no retry without time for the delay and another request');
  assert.deepEqual(log,[{status:503,retry_pending:false}]);
 });
});
test('D11: a retry refused by provider admission is not sent and the original error is preserved',async()=>{
 let calls=0;const log=[];
 await mocked(async()=>{calls++;return json({},503);},async()=>{
  await assert.rejects(withDeadline(45000,()=>worldBank({},args,noSleep),Infinity,{beforeFetch:admission(log,n=>n>=1)}),e=>{
   assert.equal(e.code,'UPSTREAM_HTTP');assert.equal(e.status,503);assert.equal(e.attempts,1);assert.match(e.hint,/paused/);return true;
  });
  assert.equal(calls,1);assert.deepEqual(log,[{status:503,retry_pending:true}]);
 });
});
test('D11: World Bank output discloses dropped records and upstream pagination, and matches the published schema',async()=>{
 const meta=(p,pages,total)=>({page:p,pages,per_page:3,total,lastupdated:'2026-01-01'});
 await mocked(async()=>json([meta(1,3,8),[row({date:'2021'}),row({date:'2019'}),row({date:'2022'})]]),async()=>{
  const r=await worldBank({},args,noSleep);
  assert.equal(r.returned_records,2);assert.equal(r.dropped_records,1);assert.equal(r.partial,true);
  assert.equal(r.total,8,'total stays the upstream count');assert.equal(r.pages,3);
  assert.equal(r.more_results_available,true);assert.equal(r.next_page,2);
  assert.equal(TOOL_OUTPUT_SCHEMAS.world_bank_indicator.safeParse(r).success,true);
 });
 await mocked(async()=>json([meta(3,3,8),[row({date:'2021'}),row({date:'2022'})]]),async()=>{
  const r=await worldBank({},{...args,page:3},noSleep);
  assert.equal(r.returned_records,2);assert.equal(r.dropped_records,0);assert.equal(r.partial,false);
  assert.equal(r.more_results_available,false);assert.equal(r.next_page,null);
  assert.equal(TOOL_OUTPUT_SCHEMAS.world_bank_indicator.safeParse(r).success,true);
 });
 // Missing or malformed upstream page counts are reported as unknown, not guessed.
 await mocked(async()=>json([{page:1,lastupdated:'2026-01-01'},[row()]]),async()=>{
  const r=await worldBank({},args,noSleep);
  assert.equal(r.more_results_available,null);assert.equal(r.next_page,null);
 });
 const published=TOOL_SCHEMA.find(t=>t.name==='world_bank_indicator').outputSchema;
 for(const field of ['dropped_records','partial','returned_records','more_results_available','next_page'])assert.ok(published.properties[field],field+' is declared');
 for(const field of ['dropped_records','partial','returned_records'])assert.ok(published.required.includes(field),field+' is required');
 assert.match(published.properties.total.description,/upstream/i);assert.match(published.properties.pages.description,/upstream/i);
 assert.equal(TOOL_OUTPUT_SCHEMAS.world_bank_indicator.safeParse({provider:'world_bank',source_url:'https://api.worldbank.org/',retrieved_at:'2026-01-01T00:00:00Z',results:[],dropped_records:'1',partial:'no',returned_records:0,more_results_available:null,next_page:null}).success,false,'typed fields are checked');
});

test('D13: Federal Register orders query searches by relevance',async()=>{
 await mocked(async url=>{const u=new URL(url);assert.equal(u.searchParams.get('order'),'relevance');assert.equal(u.searchParams.get('conditions[term]'),'tariffs');return json({count:0,results:[]});},
  ()=>federalRegister({},{query:'tariffs',type:'RULE'}));
});
test('D13: Federal Register date or type browsing without a term stays newest-first',async()=>{
 for(const a of [{start_date:'2026-01-01',end_date:'2026-02-01'},{type:'NOTICE'},{query:'   '}]){
  await mocked(async url=>{const u=new URL(url);assert.equal(u.searchParams.get('order'),'newest');assert.equal(u.searchParams.get('conditions[term]'),null);return json({count:0,results:[]});},
   ()=>federalRegister({},a));
 }
});
