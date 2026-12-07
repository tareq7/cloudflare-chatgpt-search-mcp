// sec_edgar_search results changed shape (document_role, primary-first order,
// primary_documents_missing). Through the real owner coordinator: an entry
// stored under the pre-change key is never served, while another tool's entry
// under the unchanged shared formula still is. The shared namespace is read
// from the coordinator source so this keeps working after it is bumped.
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {VERSION} from '../../src/catalog.js';
import {canonicalCacheArgs,cacheNamespace} from '../../src/core/cache-keys.js';

const hit={_id:'0000789019-25-000077:msft-10k_20250630.htm',_source:{form:'10-K',root_forms:['10-K'],file_type:'10-K',file_date:'2025-07-30',period_ending:'2025-06-30',display_names:['MICROSOFT CORP (MSFT)'],ciks:['0000789019'],adsh:'0000789019-25-000077'}};
const secArgs={query:'Microsoft',mode:'filings',forms:['10-K'],start_date:'2025-01-01',end_date:'2025-12-31',limit:2};
const wikiArgs={query:'cache isolation',language:'en'};

test('per-tool cache version: old-shape SEC entries are not served and other tools keep their keys',{timeout:120000},async()=>{
 // Verify legacy keys against the unchanged v14 namespace independently of
 // the current implementation; scholarly_search now has a different contract.
 assert.equal(cacheNamespace('sec_edgar_search'),'search-cache-v14');
 assert.equal(cacheNamespace('wiki_lookup'),'search-cache-v14');
 const legacyKey=(tool,args,secSlot='')=>createHash('sha256').update(JSON.stringify(['search-cache-v14',VERSION,'','','test-owner','','','',secSlot,tool,canonicalCacheArgs(args)])).digest('hex');
 const root=await mkdtemp(join(tmpdir(),'sec-cache-version-'));
 let mf,secCalls=0,otherCalls=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',SEC_CONTACT_EMAIL:'research@search-owner.dev'},
   outboundService:async request=>{
    if(new URL(request.url).hostname==='efts.sec.gov'){secCalls++;return Response.json({hits:{hits:[hit]}});}
    otherCalls++;return new Response('unexpected',{status:500});
   }}));
  const rpc=async(method,args)=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method,args,owner:'cache-version'})});assert.equal(r.status,200);return r.json();};
  const stale={provider:'sec_edgar_search',mode:'filings',query:'Microsoft',source_urls:{},results:[{source:'sec_edgar',url:'https://www.sec.gov/stale-v14-shape.htm',title:'stale',form:'10-K',filed_date:null,period_ending:null,entity_name:null,cik:null,accession_number:null,content:''}],entities:[],errors:[],partial:false,retrieved_at:'2026-01-01T00:00:00.000Z',note:'stale shape'};
  const otherTool={provider:'wiki_lookup',language:'en',source_url:'https://en.wikipedia.org/w/api.php',results:[],wikidata:[],errors:[],partial:false,retrieved_at:'2026-01-01T00:00:00.000Z',note:'seeded under the shared formula'};
  assert.equal(await rpc('writeCache',[legacyKey('sec_edgar_search',secArgs,'sec-contact'),stale]),true);
  assert.equal(await rpc('writeCache',[legacyKey('wiki_lookup',wikiArgs),otherTool]),true);
  // Control: the replicated formula is the coordinator's for tools without a per-tool version.
  const other=await rpc('execute',['wiki_lookup',wikiArgs]);
  assert.equal(other.ok,true,JSON.stringify(other).slice(0,300));
  assert.equal(other.value.cache.status,'hit');assert.equal(other.value.note,'seeded under the shared formula');assert.equal(otherCalls,0);
  // The old-shape SEC entry is unreachable: SEC is asked once and the new shape is returned.
  const sec=await rpc('execute',['sec_edgar_search',secArgs]);
  assert.equal(sec.ok,true,JSON.stringify(sec).slice(0,300));
  assert.equal(sec.value.cache.status,'miss');assert.equal(secCalls,1);
  assert.equal(sec.value.results[0].url,'https://www.sec.gov/Archives/edgar/data/789019/000078901925000077/msft-10k_20250630.htm');
  assert.equal(sec.value.results[0].document_role,'primary');
  // The new-shape entry is cached under the versioned key and served next time.
  const again=await rpc('execute',['sec_edgar_search',secArgs]);
  assert.equal(again.value.cache.status,'hit');assert.equal(again.value.results[0].document_role,'primary');assert.equal(secCalls,1);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
