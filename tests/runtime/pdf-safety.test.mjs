import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import {makePdf,makeFlatePdf,makeRawPdf,rawStream,minimalObjects} from '../fixtures/make-pdf.mjs';
// PR50 runtime regression. The real SearchCoordinator Durable Object runs in real workerd under Miniflare with the real
// unpdf/pdf.js bundle; only the outbound network is mocked (the PDF bytes below and the Jina Reader response). Each hostile
// PDF is served over the outbound mock exactly as a public host would, and verify_passages must return through the Reader
// fallback with page mapping unavailable, while the same coordinator keeps serving an unrelated tool call.
const CONTENT='BT /F1 12 Tf 72 700 Td (Storage latency was 23 milliseconds.) Tj ET';
const hostile={
 '/bomb.pdf':()=>makeFlatePdf(deflateSync(Buffer.concat([Buffer.from(CONTENT),Buffer.alloc(40*1024*1024,0x20)]))),
 // ~2 MB of `stream` tokens and no endstream: the former heuristic did a lastIndexOf and an indexOf for every one of them.
 '/quadratic.pdf':()=>new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Length 5 >>\n'+'stream\n'.repeat(Math.floor(1_950_000/7))),
 '/escaped.pdf':()=>makeRawPdf(minimalObjects(rawStream('/Fil#74er [ 7 0 R /Fl#61teDecode ]',CONTENT))),
 '/indirect.pdf':()=>makeRawPdf(minimalObjects(rawStream('/Filter 7 0 R',CONTENT))),
};
const expected={'/bomb.pdf':'PDF_UNSUPPORTED_ENCODING','/quadratic.pdf':'PDF_AMBIGUOUS_STRUCTURE','/escaped.pdf':'PDF_AMBIGUOUS_STRUCTURE','/indirect.pdf':'PDF_UNSUPPORTED_ENCODING'};
test('actual workerd: hostile PDFs fall back to the Reader quickly with typed reasons, unmapped pages and a responsive coordinator',{timeout:120000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-pdf-safety-'));let mf;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  let readerCalls=0;
  const options={modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'pdf-owner',JINA_API_KEY:'fixture-key'},
   outboundService:async request=>{
    const url=new URL(request.url);
    if(url.hostname==='r.jina.ai'){readerCalls++;const target=(await request.json()).url;return Response.json({code:200,data:{url:target,title:'Reader',content:'Storage latency was measured at 23 milliseconds in the reader text.'}});}
    if(url.hostname==='good.example.com')return new Response('<main><h1>Healthy page</h1><p>Source text.</p></main>',{headers:{'content-type':'text/html'}});
    assert.equal(url.hostname,'example.com');
    if(url.pathname==='/valid.pdf')return new Response(makePdf(['Introduction','Storage latency measured at 23 milliseconds.','Conclusion']),{headers:{'content-type':'application/pdf'}});
    const make=hostile[url.pathname];assert.ok(make,'unexpected path '+url.pathname);
    return new Response(make(),{headers:{'content-type':'application/pdf'}});
   }};
  mf=new Miniflare(convertV4MiniflareOptions(options));
  const call=async(method,args=[],owner='pdf')=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method,args,owner})});assert.equal(r.status,200);return r.json();};
  const verify=path=>call('execute',['verify_passages',{url:'https://example.com'+path,query:'storage latency',quote:'Storage latency measured at 23 milliseconds.'}]);
  // Existing contract: a valid uncompressed PDF keeps native physical-page mapping.
  const valid=await verify('/valid.pdf');
  assert.equal(valid.ok,true,JSON.stringify(valid));assert.equal(valid.value.extraction,'pdf_text_layer');assert.equal(valid.value.source_page_mapping,'physical_page_index');assert.equal(valid.value.document_pages,3);
  assert.ok(valid.value.passages.some(p=>p.quote_match&&p.page_start<=2&&p.page_end>=2));
  assert.equal(readerCalls,0);
  for(const path of Object.keys(hostile)){
   const started=Date.now();
   // A cheap, unrelated tool call through the same coordinator while the hostile PDF is being processed.
   const [result,cheap]=await Promise.all([verify(path),(async()=>{const t=Date.now(),r=await call('execute',['fetch_page',{url:'https://good.example.com/?'+path}]);return {r,ms:Date.now()-t};})()]);
   const elapsed=Date.now()-started;
   assert.equal(result.ok,true,path+' '+JSON.stringify(result));
   assert.equal(result.value.extraction,'jina_reader',path);assert.equal(result.value.fallback_reason,expected[path],path);
   assert.equal(result.value.source_page_mapping,'unavailable',path);
   assert.ok(result.value.passages.length>0&&result.value.passages.every(p=>p.page_start===undefined&&p.page_end===undefined),path);
   assert.ok(elapsed<3000,path+' returned in '+elapsed+' ms');
   assert.equal(cheap.r.ok,true,path);assert.ok(cheap.ms<3000,path+' cheap call took '+cheap.ms+' ms while the hostile PDF ran');
  }
  assert.equal(readerCalls,Object.keys(hostile).length,'each hostile PDF used exactly one Reader fallback');
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
