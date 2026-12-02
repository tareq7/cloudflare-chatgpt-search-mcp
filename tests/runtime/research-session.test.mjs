import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('research session persists, fences duplicate revisions and cancellation, isolates owners', {timeout:60000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-research-'));let mf,searches=0,reads=0,hold=false,entered,release;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  const options={modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-key'},outboundService:async req=>{
   const h=new URL(req.url).hostname;
   if(h==='api.tavily.com'){
    searches++;
    if(hold){entered?.();await new Promise(r=>{release=r;});}
    return Response.json({results:[{url:'https://one.example.com/measurement',title:'Storage latency measurement',content:'storage latency measurements'},{url:'https://two.example.org/report',title:'Storage latency evidence',content:'storage latency research'}]});
   }
   assert.ok(['one.example.com','two.example.org'].includes(h),h);reads++;
   return new Response('<html><head><title>Storage latency measurements</title></head><body><main><p>'+('Storage latency benchmark measurement under load. '.repeat(12))+'Unique evidence at '+h+'</p></main></body></html>',{headers:{'content-type':'text/html'}});
  }};
  mf=new Miniflare(convertV4MiniflareOptions(options));
  const call=async(args,owner='research-owner')=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['research_session',args],owner})});assert.equal(r.status,200);return r.json();};
  const start={action:'start',query:'storage latency',request_key:'research-start-0001',min_domains:2,max_rounds:3,max_sources:4};
  const s=await call(start);assert.equal(s.ok,true);const id=s.value.job_id;
  assert.equal((await call(start)).value.job_id,id);assert.equal(searches,0);
  assert.equal((await call({...start,query:'different'})).code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await call({action:'status',job_id:id},'other-owner')).code,'RESEARCH_NOT_FOUND');
  // Persisted admission contention rejects the step before any upstream dispatch.
  const reserve=async(method,args)=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method,args,owner:'research-owner'})});return r.json();};
  const now=Date.now();for(let i=0;i<4;i++)assert.equal((await reserve('reserve',['tool','occupied-'+i,now,now+45000])).ok,true);
  const busy=await call({action:'advance',job_id:id,expected_revision:0});assert.equal(busy.ok,true);assert.equal(busy.value.retryable,true);assert.equal(busy.value.revision,0);assert.equal(busy.value.searches.length,0);assert.equal(searches,0);
  for(let i=0;i<4;i++)await reserve('finish',['tool','occupied-'+i]);
  const a=await call({action:'advance',job_id:id,expected_revision:0});assert.equal(a.ok,true);assert.equal(a.value.revision,1);assert.equal(searches,1);
  const stale=await call({action:'advance',job_id:id,expected_revision:0});assert.equal(stale.value.revision_changed,true);assert.equal(searches,1);
  await mf.dispose();mf=new Miniflare(convertV4MiniflareOptions(options));
  const restored=await call({action:'status',job_id:id});assert.equal(restored.value.revision,1);assert.equal(searches,1);
  let value=restored.value;for(let i=0;i<7&&!['complete','exhausted'].includes(value.status);i++){const r=await call({action:'advance',job_id:id,expected_revision:value.revision});assert.equal(r.ok,true,JSON.stringify(r));value=r.value;}
  assert.equal(value.status,'complete');assert.equal(value.goal.met,true);assert.equal(value.passage_source_domains.length,2);assert.equal(searches,3);assert.equal(reads,2);
  assert.equal((await call({action:'delete',job_id:id})).value.status,'deleted');assert.equal((await call({action:'status',job_id:id})).code,'RESEARCH_NOT_FOUND');
  // A different query: research searches may reuse cached provider results, and this check needs a live request.
  const another=await call({...start,query:'storage latency under load',request_key:'research-cancel-0002'});const next=another.value.job_id;
  hold=true;const waiting=new Promise(r=>{entered=r;});const inflight=call({action:'advance',job_id:next,expected_revision:0});await waiting;
  const duplicate=await call({action:'advance',job_id:next,expected_revision:0});assert.equal(duplicate.value.in_flight,true);assert.equal(searches,4);
  const cancel=await call({action:'cancel',job_id:next});assert.equal(cancel.value.status,'cancelled');
  release();const late=await inflight;assert.equal(late.value.status,'cancelled');assert.equal(late.value.stale_step_discarded,true);
  const final=await call({action:'status',job_id:next});assert.equal(final.value.status,'cancelled');assert.equal(final.value.searches.length,0);
 }finally{release?.();await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

// Real coordinator + aggregate path for opt-in sessions, with and without a Jina key.
async function optInSession(extraBindings,jina){
 const root=await mkdtemp(join(tmpdir(),'search-research-rerank-'));let mf;const seen={tavily:0,jina:[]};
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-key',...extraBindings},outboundService:async req=>{
   const u=new URL(req.url),h=u.hostname;
   if(h==='api.tavily.com'){seen.tavily++;return Response.json({results:[{url:'https://one.example.com/measurement',title:'Storage latency measurement',content:'storage latency measurements'},{url:'https://two.example.org/report',title:'Storage latency evidence',content:'storage latency research'}]});}
   if(h.endsWith('jina.ai')){seen.jina.push(h+u.pathname);return jina(req);}
   assert.ok(['one.example.com','two.example.org'].includes(h),h);
   return new Response('<html><head><title>Storage latency measurements</title></head><body><main><p>'+('Storage latency benchmark measurement under load. '.repeat(12))+'Unique evidence at '+h+'</p></main></body></html>',{headers:{'content-type':'text/html'}});
  }}));
  const call=async args=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['research_session',args],owner:'research-owner'})});assert.equal(r.status,200);const body=await r.json();assert.equal(body.ok,true,JSON.stringify(body));return body.value;};
  let value=await call({action:'start',query:'storage latency',request_key:'research-rerank-0001',min_domains:2,max_rounds:6,max_sources:8,stop_when_sufficient:true});
  for(let i=0;i<20&&!['complete','exhausted'].includes(value.status);i++)value=await call({action:'advance',job_id:value.job_id,expected_revision:value.revision});
  return {value,seen};
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
}

test('keyless opt-in research skips rerank, completes, and never contacts Jina', {timeout:60000}, async()=>{
 const {value,seen}=await optInSession({},()=>assert.fail('no Jina request is allowed without JINA_API_KEY'));
 assert.equal(value.status,'complete',JSON.stringify(value.stop_criteria));
 assert.equal(value.stop_criteria.sufficient,true);assert.equal(value.stop_criteria.early_stop_gates.counter_evidence_search_ok,true);
 assert.ok(value.searches.length>=2);assert.ok(value.searches.some(s=>s.method==='counter_evidence'));
 assert.ok(!JSON.stringify(value.searches).includes('JINA_KEY_REQUIRED'));
 for(const s of value.searches){assert.equal(s.partial,false);assert.deepEqual(s.errors,[]);assert.equal(s.rerank.reason,'JINA_KEY_NOT_CONFIGURED');assert.equal(s.rerank.requested,false);}
 assert.ok(value.stop_criteria.advisories.some(a=>/reranking was skipped because JINA_API_KEY is not configured/.test(a)));
 assert.deepEqual(seen.jina,[]);assert.ok(seen.tavily>=2);
});

test('keyed opt-in research still blocks completion on a real Jina rerank failure', {timeout:60000}, async()=>{
 // Jina search routing may also be active with a key; fail it too so only the gate decides.
 const {value,seen}=await optInSession({JINA_API_KEY:'fixture-jina'},()=>new Response('unavailable',{status:503}));
 assert.ok(seen.jina.includes('api.jina.ai/v1/rerank'),JSON.stringify(seen.jina));
 assert.notEqual(value.status,'complete');assert.equal(value.status,'exhausted');
 assert.ok(value.searches.some(s=>s.errors.some(e=>e.provider==='jina-rerank')),JSON.stringify(value.searches));
 assert.equal(value.stop_criteria.early_stop_gates.counter_evidence_search_ok,false);
 for(const s of value.searches)assert.equal('rerank' in s,false);
});
