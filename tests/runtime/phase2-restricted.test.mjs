import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare,convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {join} from 'node:path';
test('origin-restricted source returns nonretryable SOURCE_ACCESS_RESTRICTED without Reader bypass, caching or provider-health accounting',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-restricted-'));let mf;const dispatched=[];
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',JINA_API_KEY:'fixture-key'},outboundService:async req=>{
   const h=new URL(req.url).hostname;dispatched.push(h);
   if(h==='restricted.example.com')return new Response('Unavailable For Legal Reasons',{status:451,headers:{'content-type':'text/plain'}});
   if(h==='open.example.org')return new Response('<html><head><title>Storage latency</title></head><body><main><p>'+('Storage latency benchmark measurement under load. '.repeat(12))+'</p></main></body></html>',{headers:{'content-type':'text/html'}});
   return new Response('unexpected host '+h,{status:500});
  }}));
  const call=async(method,args=[],owner='restricted-owner')=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method,args,owner})});assert.equal(r.status,200);return r.json();};
  const args={url:'https://restricted.example.com/a',query:'storage latency'};
  for(const n of [1,2]){
   const r=await call('execute',['verify_passages',args]);
   assert.equal(r.ok,false,'call '+n);assert.equal(r.code,'SOURCE_ACCESS_RESTRICTED');assert.equal(r.status,451);assert.equal(r.retryable,false);
   assert.equal(dispatched.filter(h=>h==='restricted.example.com').length,n,'each call re-dispatches to the origin (no negative caching)');
  }
  assert.equal(dispatched.includes('r.jina.ai'),false,'Reader must never be asked for restricted content');
  assert.deepEqual([...new Set(dispatched)],['restricted.example.com']);
  const snap=await call('snapshot');
  const row=snap.tool_metrics.find(r=>r.tool==='verify_passages');
  assert.equal(row.calls,2);assert.equal(row.errors,0,'origin restrictions are not provider-health failures');
  assert.equal(snap.providers.jina_reader?.circuit?.blocked_until??0,0,'no Reader circuit is opened');
  for(const [name,p] of Object.entries(snap.providers))assert.ok(!(p?.circuit?.blocked_until>Date.now()),'no blocked circuit for '+name);
  // A readable origin on the same coordinator still verifies, and counts normally.
  const ok=await call('execute',['verify_passages',{url:'https://open.example.org/a',query:'storage latency'}]);
  assert.equal(ok.ok,true);assert.equal(ok.value.extraction_provenance.content_origin,'origin_response');assert.equal(ok.value.truncation.basis,'none');
  assert.equal(dispatched.includes('r.jina.ai'),false);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
