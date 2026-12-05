// SEC EDGAR through the real owner coordinator (Durable Object, SQLite, provider
// circuit): the bounded retry reaches SEC, a failed retry still pauses SEC,
// refusals are not retryable, and filings cached with a contact are not served
// once the contact is removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const hit={_id:'0000789019-25-000077:msft-10k_20250630.htm',_source:{form:'10-K',file_date:'2025-07-30',period_ending:'2025-06-30',display_names:['MICROSOFT CORP (MSFT)'],ciks:['0000789019'],adsh:'0000789019-25-000077'}};
const args={query:'Microsoft',mode:'filings',forms:['10-K'],start_date:'2025-01-01',end_date:'2025-12-31',limit:2};

test('SEC through the owner coordinator: retry, circuit, refusal and contact-aware cache',{timeout:120000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'sec-coordinator-'));
 const replies=[];let secCalls=0;
 const start=async bindings=>{
  const options={modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',...bindings},
   outboundService:async request=>{
    const host=new URL(request.url).hostname;
    if(host==='api.gleif.org')return Response.json({data:[{id:'INR2EJN1ERAN0W5ZP974',attributes:{entity:{legalName:{name:'MICROSOFT CORPORATION'},jurisdiction:'US-WA',legalAddress:{country:'US'},status:'ACTIVE'},registration:{status:'ISSUED'}}}]});
    if(host!=='efts.sec.gov')return new Response('unexpected',{status:500});
    secCalls++;const next=replies.shift()||200;
    return next===200?Response.json({hits:{hits:[hit]}}):new Response('error',{status:next});
   }};
  const mf=new Miniflare(convertV4MiniflareOptions(options));
  const call=async(owner,a=args)=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['sec_edgar_search',a],owner})});assert.equal(r.status,200);return r.json();};
  return {mf,call};
 };
 let mf;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  const contact={SEC_CONTACT_EMAIL:'research@search-owner.dev'};
  let c=await start(contact);mf=c.mf;
  // One transient 500: the retry reaches SEC and succeeds.
  replies.push(500,200);secCalls=0;
  const recovered=await c.call('retry');
  assert.equal(recovered.ok,true,JSON.stringify(recovered));assert.equal(recovered.value.results.length,1);assert.equal(secCalls,2,'the retry reached SEC');
  // Two 500s: a specific error, and SEC is paused afterwards.
  replies.push(500,500);secCalls=0;
  const failed=await c.call('outage',{...args,query:'Contoso'});
  assert.equal(failed.ok,false);assert.equal(failed.code,'UPSTREAM_HTTP');assert.equal(failed.status,500);assert.equal(secCalls,2);
  assert.match(failed.error,/HTTP 500 \(an SEC server error\) on both attempts/);assert.match(failed.hint,/mode "entity"/);
  secCalls=0;
  const paused=await c.call('outage',{...args,query:'Fabrikam'});
  assert.equal(paused.code,'PROVIDER_COOLDOWN');assert.equal(secCalls,0,'a failed retry still opens the circuit');
  // 403 is a refusal: not retried and not retryable.
  replies.push(403);secCalls=0;
  const refused=await c.call('refusal');
  assert.equal(refused.ok,false);assert.equal(refused.status,403);assert.equal(refused.retryable,false);assert.match(refused.hint,/SEC_CONTACT_EMAIL/);assert.equal(secCalls,1);
  // Warm a cache entry with a contact ...
  secCalls=0;
  assert.equal((await c.call('cache')).ok,true);assert.equal((await c.call('cache')).value.cache.status,'hit');assert.equal(secCalls,1);
  await mf.dispose();mf=undefined;
  // ... then restart without one: the cached filings are not served.
  c=await start({});mf=c.mf;secCalls=0;
  const unconfigured=await c.call('cache');
  assert.equal(unconfigured.ok,false);assert.equal(unconfigured.code,'PROVIDER_NOT_CONFIGURED');assert.equal(secCalls,0);
  const both=await c.call('cache',{...args,mode:'both'});
  assert.equal(secCalls,0);
  assert.equal(both.ok,true,JSON.stringify(both).slice(0,300));assert.equal(both.value.entities.length,1);
  assert.deepEqual(both.value.errors.map(e=>[e.provider,e.code]),[['sec_edgar','PROVIDER_NOT_CONFIGURED']]);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
