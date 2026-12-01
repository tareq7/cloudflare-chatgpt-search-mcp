import test from 'node:test';
import assert from 'node:assert/strict';
import {jinaRead} from '../src/providers/jina.js';
import {verifyPassages} from '../src/research/passages.js';
const url='https://example.com/report.pdf';
const response=data=>Response.json({code:200,data});
test('OCR uses documented Jina headers and exposes page scope only with upstream confirmation',async()=>{
 const result=await jinaRead({}, {url,ocr:true,page:3},async(u,init)=>{
  assert.equal(init.headers.get('x-respond-with'),'jina-ocr-v1');
  assert.equal(init.headers.get('x-page'),'3');
  return response({url,title:'Report',content:'Storage latency measured.',page:3});
 });
 assert.equal(result.requested_page,3);
 assert.equal(result.page_number,3);
 assert.equal(result.page_citation_status,'provider_reported');
 assert.equal(result.document_complete,false);
});
test('page numbers are never inferred from headings, URL fragments or echoed request options',async()=>{
 const result=await jinaRead({}, {url,ocr:true,page:3},async()=>response({url:url+'#page=3',content:'# Page 3\nStorage latency.',request:{page:3}}));
 assert.equal(result.requested_page,3);assert.equal(result.page_number,null);
 assert.equal(result.page_citation_status,'unverified');
 assert.equal(result.document_complete,false);
 const conflicting=await jinaRead({}, {url,ocr:true,page:3},async()=>response({url,content:'Storage latency.',page:2}));
 assert.equal(conflicting.page_number,null);assert.equal(conflicting.page_citation_status,'conflicting');
});
test('page without OCR and invalid page values fail before dispatch',async()=>{
 for(const args of [{page:2},{ocr:true,page:0},{ocr:true,page:1.5},{ocr:true,page:10001}]){
  await assert.rejects(jinaRead({},{url,...args},()=>assert.fail('invalid request fetched')),{code:'INVALID_ARGUMENT'});
 }
});
test('plain PDF read does not acquire page scope from source headings',async()=>{
 const result=await jinaRead({}, {url},async()=>response({url,content:'# Page 9\nstorage latency'}));
 assert.equal(result.page_number,null);assert.equal(result.page_citation_status,'not_requested');
});
test('verify_passages preserves confirmed OCR page provenance and multi-level HTML table headers',async()=>{
 let options;
 const r=await verifyPassages({}, {url,query:'storage latency',ocr:true,page:2},{
  direct:()=>assert.fail('explicit OCR must skip direct'),
  reader:async(u,o)=>{options=o;return {url,content:'Storage latency measurements.\n<table><thead><tr><th rowspan="2">Metric</th><th colspan="2">Storage</th></tr><tr><th>Read latency</th><th>Write latency</th></tr></thead><tbody><tr><th>Storage latency</th><td>18 ms</td><td>22 ms</td></tr></tbody></table>',ocr:true,requested_page:2,page_number:2,page_citation_status:'provider_reported',document_complete:false};}
 });
 assert.deepEqual(options,{ocr:true,page:2});
 assert.equal(r.page_number,2);assert.equal(r.document_complete,false);
 assert.ok(r.passages.every(p=>p.page_number===2&&p.citation_url===url+'#page=2'));
 const row=r.structured_rows.find(x=>x.cells.includes('18 ms'));
 assert.ok(row);assert.deepEqual(row.column_headers,['Metric','Storage / Read latency','Storage / Write latency']);
 assert.equal(row.page_number,2);assert.equal(row.method,'html_table');
});
test('OCR fallback is attempted for empty PDF extraction and remains explicitly partial',async()=>{
 let calls=0;
 const r=await verifyPassages({}, {url,query:'storage latency'},{
  reader:async(u,o)=>{calls++;return o.ocr?{url,content:'Storage latency was 18 ms.',ocr:true,requested_page:1,page_number:null,page_citation_status:'unverified',document_complete:false}:{url,content:''};}
 });
 assert.equal(calls,2);assert.equal(r.ocr,true);assert.equal(r.page_number,null);
 assert.equal(r.document_complete,false);assert.equal(r.fallback_reason,'insufficient_pdf_text_ocr');
 assert.ok(r.passages.every(p=>!('citation_url' in p)));
});
test('markdown tables keep headers, escaped pipes and truncation provenance',async()=>{
 const r=await verifyPassages({}, {url,query:'storage latency'},{
  reader:async()=>({url,content:'Storage latency table.\n| Metric | Read latency | Write latency |\n| --- | --- | --- |\n| Storage latency | 18 \\| 20 ms | 22 ms |',truncated:true})
 });
 const row=r.structured_rows.find(x=>x.cells.includes('18 | 20 ms'));
 assert.ok(row);assert.deepEqual(row.column_headers,['Metric','Read latency','Write latency']);
 assert.equal(row.source_truncated,true);assert.equal(row.page_number,null);
});
test('semantic mode sends synonym-only source windows to reranker and reports unknown relevance',async()=>{
 let called=false;
 const r=await verifyPassages({}, {url:'https://example.com/article',query:'automobile safety',semantic_rerank:true},{
  direct:async()=>({url:'https://example.com/article',content:'Vehicle crash protection reduces injuries.'}),
  rerank:async args=>{called=true;assert.equal(args.documents[0],'Vehicle crash protection reduces injuries.');return {model:'fixture',results:[{index:0,relevance_score:0.91}]};}
 });
 assert.equal(called,true);assert.equal(r.semantic_rerank.applied,true);
 assert.equal(r.passages[0].matched_terms,0);assert.equal(r.passages[0].semantic_relevance,0.91);
 assert.equal(r.not_entailment_verification,true);
});

test('actual direct fetch extraction preserves table spans and headers through verify_passages',async()=>{
 const saved=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;return new Response('<html><body><main><p>Storage latency measurements.</p><table><thead><tr><th rowspan="2">Metric</th><th colspan="2">Storage</th></tr><tr><th>Read latency</th><th>Write latency</th></tr></thead><tbody><tr><th>Latency</th><td>18 ms</td><td>22 ms</td></tr></tbody></table></main></body></html>',{headers:{'content-type':'text/html'}});};
 try{
  const r=await verifyPassages({}, {url:'https://example.com/table',query:'storage latency'});
  assert.equal(calls,1);assert.equal(r.extraction,'direct');
  const row=r.structured_rows.find(x=>x.cells.includes('18 ms'));
  assert.ok(row);assert.deepEqual(row.cells,['Latency','18 ms','22 ms']);
  assert.deepEqual(row.column_headers,['Metric','Storage / Read latency','Storage / Write latency']);
 }finally{globalThis.fetch=saved;}
});
test('explicit no-source-text PDF extraction triggers one OCR fallback, while authentication failures do not',async()=>{
 let calls=0;
 const r=await verifyPassages({}, {url,query:'storage latency'},{
  reader:async(u,o)=>{calls++;if(!o.ocr)throw Object.assign(Error('No readable source'),{code:'NO_SOURCE_TEXT'});return {url,content:'Storage latency was 18 ms.',ocr:true,requested_page:1,page_citation_status:'unverified'};}
 });
 assert.equal(calls,2);assert.equal(r.fallback_reason,'insufficient_pdf_text_ocr');
 let denied=0;
 await assert.rejects(verifyPassages({}, {url,query:'storage latency'},{
  reader:async()=>{denied++;throw Object.assign(Error('denied'),{code:'JINA_AUTH_FAILED'});}
 }),{code:'JINA_AUTH_FAILED'});
 assert.equal(denied,1);
});
