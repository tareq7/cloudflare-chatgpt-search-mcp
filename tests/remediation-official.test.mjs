import test from 'node:test';
import assert from 'node:assert/strict';
import {worldBank,federalRegister} from '../src/providers/official.js';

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
test('D11: at most one retry, for 429/502/503/504 or timeout only',async()=>{
 for(const status of [429,502,503,504]){
  let calls=0;
  await mocked(async()=>{calls++;return json({},status);},async()=>{
   await assert.rejects(worldBank({},args,noSleep),e=>e.code==='UPSTREAM_HTTP'&&e.status===status);
   assert.equal(calls,2,String(status));
  });
 }
 for(const status of [400,404,500]){
  let calls=0;
  await mocked(async()=>{calls++;return json({},status);},async()=>{await assert.rejects(worldBank({},args,noSleep));assert.equal(calls,1,String(status));});
 }
 let calls=0;
 await mocked(async()=>{if(++calls===1)throw Object.assign(new Error('Network response deadline exceeded.'),{code:'DEADLINE_EXCEEDED'});return page([row()]);},async()=>{
  assert.equal((await worldBank({},args,noSleep)).results.length,1);assert.equal(calls,2);
 });
});
test('D11: retry honours a short Retry-After and skips the retry when it exceeds the cap',async()=>{
 let calls=0;const delays=[];
 await mocked(async()=>++calls===1?json({},429,{'retry-after':'1'}):page([row()]),async()=>{
  await worldBank({},args,{sleep:async ms=>{delays.push(ms);}});
  assert.equal(calls,2);assert.deepEqual(delays,[1000]);
 });
 calls=0;delays.length=0;
 await mocked(async()=>{calls++;return json({},429,{'retry-after':'120'});},async()=>{
  await assert.rejects(worldBank({},args,{sleep:async ms=>{delays.push(ms);}}),e=>e.status===429&&e.retryAfter==='120');
  assert.equal(calls,1);assert.deepEqual(delays,[]);
 });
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
