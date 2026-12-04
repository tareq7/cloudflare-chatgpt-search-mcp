// Regression: Wikipedia/Wikidata HTTP 200 semantic API errors, warnings and
// malformed payloads are typed provider errors, never a cacheable empty success.
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {wikiLookup} from '../src/providers/verticals.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

test('wiki_lookup surfaces HTTP 200 MediaWiki/Wikidata error objects as typed provider errors, not empty success',async()=>{
 const wdOk={searchinfo:{search:'Riyadh'},search:[{id:'Q3692',label:'Riyadh',description:'capital of Saudi Arabia'}],success:1};
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.hostname==='en.wikipedia.org')return j({error:{code:'maxlag',info:'Waiting for a database server: 7 seconds lagged.'},servedby:'mw1'});
  if(u.hostname==='www.wikidata.org')return j(wdOk);
  throw new Error('Unexpected '+url);
 },async()=>{
  const res=await wikiLookup({},{query:'Riyadh'});
  assert.ok(TOOL_OUTPUT_SCHEMAS.wiki_lookup.safeParse(res).success);
  assert.equal(res.partial,true);
  assert.equal(res.errors.length,1);
  assert.equal(res.errors[0].provider,'wikipedia');
  assert.equal(res.errors[0].code,'UPSTREAM_API_ERROR');
  assert.equal(res.errors[0].upstream_code,'maxlag');
  assert.equal(res.wikidata[0].id,'Q3692');
 });
 // Both sides returning API errors is a failure, never an empty success.
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.hostname==='en.wikipedia.org')return j({error:{code:'readonly',info:'The wiki is in read-only mode.'}});
  return j({error:{code:'badvalue',info:'Unrecognized value.'}});
 },async()=>{
  await assert.rejects(wikiLookup({},{query:'Riyadh'}),{code:'UPSTREAM_API_ERROR'});
  await assert.rejects(wikiLookup({},{query:'Riyadh',include_wikidata:false}),{code:'UPSTREAM_API_ERROR'});
 });
});

test('wiki_lookup rejects malformed payloads and reports warnings as partial',async()=>{
 const malformed=[[],'not an object',{unexpected:true},{query:{pages:{'1':{title:'x'}}}},{query:'x'}];
 for(const body of malformed){
  await mockFetch(async()=>j(body),async()=>{
   await assert.rejects(wikiLookup({},{query:'x',include_wikidata:false}),{code:'INVALID_RESPONSE'},JSON.stringify(body));
  });
 }
 for(const body of [{searchinfo:{search:'x'}},{search:{}},null]){
  await mockFetch(async url=>new URL(url).hostname==='www.wikidata.org'?j(body):j({batchcomplete:true}),async()=>{
   const res=await wikiLookup({},{query:'x'});
   assert.equal(res.partial,true,JSON.stringify(body));
   assert.deepEqual(res.errors.map(e=>[e.provider,e.code]),[['wikidata','INVALID_RESPONSE']]);
  });
 }
 await mockFetch(async url=>new URL(url).hostname==='www.wikidata.org'?j({search:[],success:1}):j({batchcomplete:true,warnings:{main:{warnings:'Unrecognized parameter: foo.'}},query:{pages:[{index:1,title:'Riyadh',fullurl:'https://en.wikipedia.org/wiki/Riyadh',extract:'Capital.'}]}}),async()=>{
  const res=await wikiLookup({},{query:'Riyadh'});
  assert.equal(res.results.length,1,'warning keeps the returned pages');
  assert.equal(res.partial,true);
  assert.deepEqual(res.errors.map(e=>[e.provider,e.code]),[['wikipedia','UPSTREAM_API_WARNING']]);
 });
});

test('wiki_lookup keeps a genuinely empty valid result as an empty success',async()=>{
 for(const wiki of [{batchcomplete:true},{batchcomplete:true,query:{pages:[]}},{continue:{gsroffset:5,continue:'gsroffset||'},query:{pages:[]}}]){
  await mockFetch(async url=>new URL(url).hostname==='www.wikidata.org'?j({searchinfo:{search:'zzqx'},search:[],success:1}):j(wiki),async()=>{
   const res=await wikiLookup({},{query:'zzqx'});
   assert.ok(TOOL_OUTPUT_SCHEMAS.wiki_lookup.safeParse(res).success);
   assert.deepEqual([res.results,res.wikidata,res.errors,res.partial],[[],[],[],false],JSON.stringify(wiki));
  });
 }
});

test('SearchCoordinator never caches a wiki_lookup HTTP 200 API error but still caches a valid empty result',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-v113-wiki-'));let mf,calls=0,mode='error';
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'v113-owner'},outboundService:async req=>{
   calls++;
   const u=new URL(req.url);
   if(u.hostname==='en.wikipedia.org')return Response.json(mode==='error'?{error:{code:'maxlag',info:'Waiting for a database server.'}}:{batchcomplete:true});
   if(u.hostname==='www.wikidata.org')return Response.json({searchinfo:{search:'q'},search:[],success:1});
   throw new Error('Unexpected '+u.href);
  }}));
  const call=async(method,args=[])=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method,args,owner:'v113'})});assert.equal(r.status,200);return r.json();};
  const args={query:'semantic error probe',language:'en'};
  const first=await call('execute',['wiki_lookup',args]);
  assert.equal(first.ok,true);assert.equal(first.value.partial,true);assert.equal(first.value.errors[0].code,'UPSTREAM_API_ERROR');assert.equal(first.value.cache.status,'miss');
  assert.equal(calls,2);
  const second=await call('execute',['wiki_lookup',args]);
  assert.equal(second.value.cache.status,'miss','an API error must not be served from cache');
  assert.equal(calls,4,'API error result must not be written to cache');
  mode='empty';
  const emptyArgs={query:'genuinely empty probe',language:'en'};
  const empty=await call('execute',['wiki_lookup',emptyArgs]);
  assert.deepEqual([empty.value.partial,empty.value.errors,empty.value.cache.status],[false,[],'miss']);
  const emptyAgain=await call('execute',['wiki_lookup',emptyArgs]);
  assert.equal(emptyAgain.value.cache.status,'hit','a valid empty result remains a cacheable success');
  assert.equal(calls,6);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

