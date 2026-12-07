// World Bank through the real owner coordinator (Durable Object, SQLite, provider
// gate and circuit). The bounded retry reaches World Bank only through provider
// admission: it waits for its delay, a failed retry pauses World Bank, a cooldown
// opened by Retry-After (or by a concurrent failure) is never bypassed, and the
// remaining tool time is checked when the failure arrives, not before the request.
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const args=indicator=>({country:'SAU',indicator,start_year:2020,end_year:2023});
const series=indicator=>Response.json([{page:1,pages:1,per_page:20,total:1,lastupdated:'2026-01-01'},[{indicator:{id:indicator,value:'Fixture'},country:{id:'SA',value:'Saudi Arabia'},countryiso3code:'SAU',date:'2022',value:1,unit:'',obs_status:''}]]);
const fail=(status,headers={})=>new Response('error',{status,headers});
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('World Bank retry through the owner coordinator: delay, circuit, cooldown and fresh deadline check',{timeout:180000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'world-bank-coordinator-'));
 // Scripted replies per indicator; every World Bank request is logged with its time.
 const replies=new Map(),calls=[];
 const reply=(indicator,...handlers)=>replies.set(indicator,handlers);
 const count=indicator=>calls.filter(c=>c.indicator===indicator).length;
 let mf;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner'},
   outboundService:async request=>{
    const url=new URL(request.url);
    if(url.hostname!=='api.worldbank.org')return fail(500);
    const indicator=decodeURIComponent(url.pathname.split('/').at(-1));
    calls.push({indicator,at:Date.now()});
    const next=replies.get(indicator)?.shift();
    return next?next(indicator):series(indicator);
   }}));
  const call=async(owner,indicator)=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['world_bank_indicator',args(indicator)],owner})});assert.equal(r.status,200);return r.json();};

  // (i) A transient 503 without Retry-After: the retry waits for its delay, passes
  // provider admission and reaches World Bank.
  await t.test('(i) a transient 503 is retried after its delay through provider admission',async()=>{
   reply('RETRY.OK',()=>fail(503));
   const recovered=await call('retry','RETRY.OK');
   assert.equal(recovered.ok,true,JSON.stringify(recovered));assert.equal(recovered.value.results.length,1);
   assert.equal(count('RETRY.OK'),2,'the retry reached World Bank');
   const [first,second]=calls.filter(c=>c.indicator==='RETRY.OK');
   assert.ok(second.at-first.at>=450,'the retry waits for its delay ('+(second.at-first.at)+' ms)');
  });

  // A failed retry still opens the circuit: the next request is not dispatched.
  await t.test('a failed retry still opens the circuit',async()=>{
   reply('OUTAGE',()=>fail(503),()=>fail(503));
   const outage=await call('outage','OUTAGE');
   assert.equal(outage.ok,false);assert.equal(outage.code,'UPSTREAM_HTTP');assert.equal(outage.status,503);assert.equal(count('OUTAGE'),2);
   const paused=await call('outage','AFTER.OUTAGE');
   assert.equal(paused.code,'PROVIDER_COOLDOWN');assert.equal(count('AFTER.OUTAGE'),0,'a failed retry still pauses World Bank');
  });

  // Retry-After opens a coordinator cooldown (at least 30 s): no retry is attempted
  // during it, and the caller receives the original upstream error, not PROVIDER_COOLDOWN.
  await t.test('Retry-After is not retried and its cooldown is honoured',async()=>{
   reply('RETRY.AFTER',()=>fail(503,{'retry-after':'1'}));
   const throttled=await call('retry-after','RETRY.AFTER');
   assert.equal(throttled.ok,false);assert.equal(throttled.code,'UPSTREAM_HTTP');assert.equal(throttled.status,503);assert.equal(throttled.retryAfter,'1');
   assert.equal(count('RETRY.AFTER'),1,'no retry against an open cooldown');
   const cooling=await call('retry-after','AFTER.RETRY.AFTER');
   assert.equal(cooling.code,'PROVIDER_COOLDOWN');assert.equal(count('AFTER.RETRY.AFTER'),0,'the cooldown is honoured, not bypassed');
  });

  // A concurrent failure pauses World Bank during the retry delay: the retry is
  // refused by admission, never dispatched, and the original error is preserved.
  await t.test('a cooldown opened during the retry delay refuses the retry',async()=>{
   let bothArrived,aFailed;const arrived=new Promise(r=>{bothArrived=r;}),failedA=new Promise(r=>{aFailed=r;});let pending=2;
   const inFlight=()=>{if(--pending===0)bothArrived();};
   reply('CONCURRENT.A',async()=>{inFlight();await arrived;aFailed();return fail(503);});
   reply('CONCURRENT.B',async()=>{inFlight();await failedA;await wait(50);return fail(503,{'retry-after':'120'});});
   const [a,b]=await Promise.all([call('concurrent','CONCURRENT.A'),call('concurrent','CONCURRENT.B')]);
   assert.equal(b.code,'UPSTREAM_HTTP');assert.equal(b.status,503);
   assert.equal(a.ok,false);assert.equal(a.code,'UPSTREAM_HTTP',JSON.stringify(a));assert.equal(a.status,503);assert.match(a.hint,/paused/);
   assert.equal(count('CONCURRENT.A'),1,'the retry was refused by provider admission, not sent');
  });

  // (ii) The remaining time is checked when the failure arrives. Two slow requests
  // hold both World Bank slots, so the third waits about 10 s for admission and
  // fails after another 15.5 s: about 19.5 s of its 45 s remain, less than the
  // 20.5 s that the delay and a full retry need. It is not retried, and because
  // no retry was announced, its failure pauses World Bank.
  await t.test('(ii) the remaining time is rechecked when the failure arrives',async()=>{
   reply('SLOW.ONE',async i=>{await wait(10000);return series(i);});
   reply('SLOW.TWO',async i=>{await wait(10000);return series(i);});
   reply('LATE.FAIL',async()=>{await wait(15500);return fail(503);});
   const slow=[call('deadline','SLOW.ONE'),call('deadline','SLOW.TWO')];
   await wait(200);
   const late=await call('deadline','LATE.FAIL');
   assert.ok((await Promise.all(slow)).every(r=>r.ok));
   assert.equal(late.ok,false);assert.equal(late.code,'UPSTREAM_HTTP',JSON.stringify(late));assert.equal(late.status,503);
   assert.equal(count('LATE.FAIL'),1,'no retry without time for the delay and another full request');
   const afterLate=await call('deadline','AFTER.LATE');
   assert.equal(afterLate.code,'PROVIDER_COOLDOWN');assert.equal(count('AFTER.LATE'),0,'an unretried failure opens the circuit');
  });
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
