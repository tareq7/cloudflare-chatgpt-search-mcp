import test from 'node:test';
import assert from 'node:assert/strict';
import {joinPages,pagesForSpan,extractPdfBytes} from '../src/research/pdf-pages.js';
import {verifyPassages} from '../src/research/passages.js';
import {makePdf} from './fixtures/make-pdf.mjs';
test('physical page map preserves numbering and separates missing pages',()=>{
 const r=joinPages(['alpha','','beta\f end']);
 assert.equal(r.map[0].page,1);assert.equal(r.map[1].page,3);assert.deepEqual(r.unreadable_pages,[2]);
 assert.equal(r.content.slice(r.map[1].start,r.map[1].end),'beta  end');
 assert.deepEqual(pagesForSpan(r.map,r.map[1].start,r.map[1].end),{page_start:3,page_end:3,cross_page:false,page_basis:'physical_pdf_page_index'});
 assert.deepEqual(pagesForSpan(r.map,r.map[0].end,r.map[1].start),{});
 assert.equal(pagesForSpan(r.map,0,r.content.length).cross_page,true);
});
test('real PDF text extraction returns physical pages and a byte hash',async()=>{
 const pdf=makePdf(['Introduction','The storage latency was 23 milliseconds.','Conclusion']);
 const r=await extractPdfBytes(pdf);
 assert.equal(r.document_pages,3);assert.equal(r.mapped_pages,3);assert.equal(r.source_truncated,false);assert.match(r.document_sha256,/^[a-f0-9]{64}$/);
 const at=r.content.indexOf('storage latency');assert.equal(pagesForSpan(r.page_map,at,at+15).page_start,2);
});
test('blank pages preserve page numbering and mark incomplete extraction',async()=>{
 const r=await extractPdfBytes(makePdf(['first','','third']));
 assert.equal(r.document_pages,3);assert.equal(r.mapped_pages,2);assert.deepEqual(r.unreadable_pages,[2]);assert.equal(r.source_truncated,true);assert.equal(r.page_map.at(-1).page,3);
 await assert.rejects(extractPdfBytes(makePdf([''])),{code:'PDF_NO_TEXT_LAYER'});
});
test('page and character limits never invent mapping or completeness',async()=>{
 const r=await extractPdfBytes(makePdf(['first','second','third']),{maxPages:2});
 assert.equal(r.document_pages,3);assert.equal(r.mapped_pages,2);assert.equal(r.source_truncated,true);
 const j=joinPages(['long enough','second'],{maxChars:3});assert.equal(j.content,'lon');assert.equal(j.map[0].end,3);assert.equal(j.truncated,true);
});
test('verify_passages uses native PDF bytes before Reader and annotates evidence',async()=>{
 const url='https://example.com/sample.pdf',pdf=makePdf(['Introduction','The storage latency was 23 milliseconds.','Conclusion']);
 const r=await verifyPassages({}, {url,query:'storage latency',quote:'storage latency was 23 milliseconds'}, {pdf:async()=>({...await extractPdfBytes(pdf),url}),reader:async()=>assert.fail('Reader not needed')});
 assert.equal(r.extraction,'pdf_text_layer');assert.equal(r.source_page_mapping,'physical_page_index');assert.equal(r.document_pages,3);
 const p=r.passages.find(p=>p.quote_match);assert.ok(p);assert.ok(p.page_start<=2&&p.page_end>=2);assert.equal(p.page_basis,'physical_pdf_page_index');assert.equal(r.quote_status,'present_in_extracted_text');
});
test('non-PDF, blank and malformed PDFs fall back without invented page mapping',async()=>{
 const url='https://example.com/sample.pdf';
 await assert.rejects(extractPdfBytes(new TextEncoder().encode('not a pdf')),{code:'PDF_INVALID'});
 const r=await verifyPassages({}, {url,query:'storage latency',quote:'storage latency'}, {pdf:async()=>extractPdfBytes(makePdf([''])),reader:async()=>({url,content:'Storage latency is measured here.',truncated:true})});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.source_page_mapping,'unavailable');assert.equal(r.fallback_reason,'PDF_NO_TEXT_LAYER');assert.equal(r.passages[0].page_start,undefined);
});

test('dense page extraction respects the text budget and flags truncation',async()=>{
 const r=await extractPdfBytes(makePdf(['word '.repeat(20)]),{maxChars:30});
 assert.ok(r.content.length<=30);assert.equal(r.source_truncated,true);
});
test('extensionless PDF response routes to native mapping',async()=>{
 const url='https://example.com/download';
 const r=await verifyPassages({}, {url,query:'storage latency'}, {direct:async()=>({content_type:'application/pdf',content:''}),pdf:async()=>({...await extractPdfBytes(makePdf(['Storage latency was measured.'])),url}),reader:async()=>assert.fail('Reader not needed')});
 assert.equal(r.source_page_mapping,'physical_page_index');
});
test('blank page metadata cannot produce invented quotes or bridge missing pages',async()=>{
 const url='https://example.com/sample.pdf',pdf=makePdf(['Storage latency','','was measured.']);
 const read=async()=>({...await extractPdfBytes(pdf.slice()),url});
 for(const quote of ['PDF page has no extractable text','Storage latency was measured.']){
  const r=await verifyPassages({}, {url,query:'storage latency',quote}, {pdf:read,reader:async()=>assert.fail('Reader not needed')});
  assert.equal(r.quote_status,'not_found_in_truncated_extraction');assert.ok(r.passages.every(p=>!p.quote_match));
 }
});
const enc=text=>new TextEncoder().encode(text);
test('split runs rejoin by geometry: adjacent runs form one word, real gaps keep a space',async()=>{
 // Helvetica 12pt: "lat" is 12.672 wide, so x=84.672 abuts it. Changing font keeps PDF.js from merging the runs.
 const text=async runs=>(await extractPdfBytes(makePdf([runs]))).content;
 assert.equal(await text([{text:'lat',x:72},{text:'ency',x:84.672,font:'F2'}]),'latency');
 assert.equal(await text([{text:'lat',x:72},{text:'ency',x:100,font:'F2'}]),'lat ency');
 assert.equal(await text([{text:'lat',x:72},{text:'ency',x:100}]),'lat ency');
 assert.equal(await text([{text:'one',y:700},{text:'two',y:680}]),'one\ntwo');
 const r=await verifyPassages({}, {url:'https://example.com/a.pdf',query:'storage latency',quote:'storage latency'}, {pdf:async()=>extractPdfBytes(makePdf([[{text:'storage lat',x:72},{text:'ency',x:128.028,font:'F2'},{text:'was 23',x:200}]])),reader:async()=>assert.fail('Reader not needed')});
 assert.equal(r.quote_status,'present_in_extracted_text');
});
test('corrupt PDFs with a valid header fail with a typed code and fall back to Reader without page mapping',async()=>{
 const good=makePdf(['Storage latency was 23 milliseconds.','second page']);
 const url='https://example.com/broken.pdf';
 const corrupt={truncated:good.slice(0,Math.floor(good.length/2)),garbage:enc('%PDF-1.4\n'+'\u0000ÿ not an object '.repeat(60)),headerOnly:enc('%PDF-1.4\n')};
 for(const [name,bytes] of Object.entries(corrupt)){
  await assert.rejects(extractPdfBytes(bytes),{code:'PDF_PARSE_FAILED'},name);
  const r=await verifyPassages({}, {url,query:'storage latency',quote:'storage latency'}, {pdf:async()=>({...await extractPdfBytes(bytes),url}),reader:async()=>({url,content:'Storage latency is measured here.',truncated:false})});
  assert.equal(r.extraction,'jina_reader',name);assert.equal(r.source_page_mapping,'unavailable',name);assert.equal(r.fallback_reason,'PDF_PARSE_FAILED',name);
  assert.ok(r.passages.length>0&&r.passages.every(p=>p.page_start===undefined&&p.page_end===undefined),name);
 }
});
test('incremental reader stops early under a small character budget',async()=>{
 const pages=Array.from({length:12},(_,i)=>'page '+(i+1)+' '+'word '.repeat(40));
 const r=await extractPdfBytes(makePdf(pages),{maxChars:120});
 assert.equal(r.document_pages,12);assert.ok(r.mapped_pages<r.document_pages);assert.ok(r.content.length<=120);assert.equal(r.source_truncated,true);
});
