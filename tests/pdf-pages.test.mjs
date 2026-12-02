import test from 'node:test';
import assert from 'node:assert/strict';
import {joinPages,pagesForSpan,extractPdfBytes} from '../src/research/pdf-pages.js';
import {verifyPassages} from '../src/research/passages.js';
import {createHash} from 'node:crypto';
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
test('corrupt PDFs with a valid header fail the safe-subset gate with a typed code and fall back to Reader without page mapping',async()=>{
 const good=makePdf(['Storage latency was 23 milliseconds.','second page']);
 const url='https://example.com/broken.pdf';
 const corrupt={truncated:good.slice(0,Math.floor(good.length/2)),garbage:enc('%PDF-1.4\n'+'\u0000ÿ not an object '.repeat(60)),headerOnly:enc('%PDF-1.4\n')};
 for(const [name,bytes] of Object.entries(corrupt)){
  await assert.rejects(extractPdfBytes(bytes),{code:'PDF_AMBIGUOUS_STRUCTURE'},name);
  const r=await verifyPassages({}, {url,query:'storage latency',quote:'storage latency'}, {pdf:async()=>({...await extractPdfBytes(bytes),url}),reader:async()=>({url,content:'Storage latency is measured here.',truncated:false})});
  assert.equal(r.extraction,'jina_reader',name);assert.equal(r.source_page_mapping,'unavailable',name);assert.equal(r.fallback_reason,'PDF_AMBIGUOUS_STRUCTURE',name);
  assert.ok(r.passages.length>0&&r.passages.every(p=>p.page_start===undefined&&p.page_end===undefined),name);
 }
});
test('incremental reader stops early under a small character budget',async()=>{
 const pages=Array.from({length:12},(_,i)=>'page '+(i+1)+' '+'word '.repeat(40));
 const r=await extractPdfBytes(makePdf(pages),{maxChars:120});
 assert.equal(r.document_pages,12);assert.ok(r.mapped_pages<r.document_pages);assert.ok(r.content.length<=120);assert.equal(r.source_truncated,true);
});

// --- PR41 review-fix regression tests. All PDFs go through the real unpdf/pdf.js parser. ---
// pdf.js transfers (detaches) the buffer it parses, so tests hash and pass separate copies.
test('document_sha256 equals an independently computed SHA-256 of the exact input bytes',async()=>{
 for(const pages of [['Storage latency was 23 milliseconds.','second page'],[[{text:'lat',x:72},{text:'ency',x:84.672,font:'F2'}]]]){
  const pdf=makePdf(pages),expected=createHash('sha256').update(pdf).digest('hex');
  const r=await extractPdfBytes(pdf.slice());
  assert.equal(r.document_sha256,expected);
 }
 const a=makePdf(['same text']),b=makePdf(['same text ']);
 assert.notEqual((await extractPdfBytes(a.slice())).document_sha256,(await extractPdfBytes(b.slice())).document_sha256);
});
// Instrumentation (not a mock): wraps the real stream reader to count the text items the real parser
// delivers and the cancel() calls, so early stopping is shown by item count rather than timing.
async function withReaderSpy(run,onRead){
 const proto=ReadableStreamDefaultReader.prototype,read=proto.read,cancel=proto.cancel,stats={chunks:0,items:0,cancels:0};
 proto.read=async function(...args){const r=await read.apply(this,args);if(r.value?.items){stats.chunks++;stats.items+=r.value.items.length;onRead?.(stats);}return r;};
 proto.cancel=function(...args){stats.cancels++;return cancel.apply(this,args);};
 try{return {stats,result:await run()};}finally{proto.read=read;proto.cancel=cancel;}
}
const denseRuns=Array.from({length:4000},(_,i)=>({text:'word'+i,x:72+(i%40)*10,y:780-Math.floor(i/40)*7}));
test('a single very dense page stops reading once the character budget is reached',async()=>{
 const total=await withReaderSpy(()=>extractPdfBytes(makePdf([denseRuns]),{maxChars:1e9}));
 assert.equal(total.stats.items,4000);assert.equal(total.result.source_truncated,false);
 const {stats,result}=await withReaderSpy(()=>extractPdfBytes(makePdf([denseRuns]),{maxChars:200}));
 assert.ok(result.content.length<=200);assert.equal(result.source_truncated,true);assert.equal(result.truncated,true);
 assert.equal(result.document_pages,1);assert.deepEqual(result.page_map.map(p=>p.page),[1]);
 assert.ok(stats.items<total.stats.items/10,'read '+stats.items+' of '+total.stats.items+' items');
 assert.equal(stats.cancels,1);
});
test('abort signal is honoured in the middle of a dense page',async()=>{
 const controller=new AbortController(),reason=new Error('stop mid-page');
 const {stats}=await withReaderSpy(()=>assert.rejects(extractPdfBytes(makePdf([denseRuns]),{maxChars:1e9,signal:controller.signal}),e=>e===reason),s=>{if(s.chunks===2)controller.abort(reason);});
 assert.equal(stats.chunks,2);assert.equal(stats.cancels,1);
});
test('real malformed PDFs: structural damage fails the gate, a well-formed subset PDF the parser rejects is PDF_PARSE_FAILED; both fall back to Reader',async()=>{
 const good=makePdf(['Storage latency was 23 milliseconds.','second page']),text=new TextDecoder('latin1').decode(good);
 const url='https://example.com/broken.pdf';
 // Same-length edits keep the xref offsets valid, so the dangling /Pages reference reaches the real parser.
 const corrupt={
  noTrailer:[enc(text.slice(0,text.indexOf('xref\n'))),'PDF_AMBIGUOUS_STRUCTURE'],
  danglingPages:[enc(text.replace('/Pages 2 0 R','/Pages 9 0 R')),'PDF_PARSE_FAILED','InvalidPDFException'],
  zeroedBody:[enc(text.slice(0,40)+'\u0000'.repeat(300)+text.slice(340)),'PDF_AMBIGUOUS_STRUCTURE'],
 };
 for(const [name,[bytes,code,cause]] of Object.entries(corrupt)){
  assert.ok(new TextDecoder('latin1').decode(bytes).startsWith('%PDF-'),name);
  const failed=await extractPdfBytes(bytes.slice()).catch(e=>e);
  assert.equal(failed.code,code,name);assert.equal(failed.cause?.name,cause,name);
  const r=await verifyPassages({}, {url,query:'storage latency',quote:'storage latency'}, {pdf:async()=>({...await extractPdfBytes(bytes.slice()),url}),reader:async()=>({url,content:'Storage latency is measured here.',truncated:false})});
  assert.equal(r.extraction,'jina_reader',name);assert.equal(r.fallback_reason,code,name);assert.equal(r.source_page_mapping,'unavailable',name);
  assert.ok(r.passages.every(p=>p.page_start===undefined&&p.page_end===undefined),name);
 }
});
test('encrypted PDFs are outside the safe subset: typed PDF_UNSUPPORTED_ENCODING, Reader fallback, never reaching the parser',async()=>{
 const hex=n=>'<'+'ab'.repeat(n)+'>',id='<'+'00'.repeat(16)+'>';
 const text=new TextDecoder('latin1').decode(makePdf(['secret'])).replace('/Root 1 0 R','/Root 1 0 R /Encrypt << /Filter /Standard /V 1 /R 2 /O '+hex(32)+' /U '+hex(32)+' /P -4 >> /ID ['+id+' '+id+']');
 const e=await extractPdfBytes(enc(text)).catch(error=>error);
 assert.equal(e.code,'PDF_UNSUPPORTED_ENCODING');assert.equal(e.cause,undefined);
 const r=await verifyPassages({}, {url:'https://example.com/enc.pdf',query:'secret'}, {pdf:async()=>extractPdfBytes(enc(text)),reader:async()=>({url:'https://example.com/enc.pdf',content:'secret reader text',truncated:false})});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.fallback_reason,'PDF_UNSUPPORTED_ENCODING');assert.equal(r.source_page_mapping,'unavailable');
});
test('existing typed codes and aborts pass through the parse-failure wrapper unchanged',async()=>{
 await assert.rejects(extractPdfBytes(new Uint8Array(2_000_001)),{code:'PDF_BYTE_LIMIT'});
 await assert.rejects(extractPdfBytes('%PDF-1.4'),{code:'PDF_BYTE_LIMIT'});
 await assert.rejects(extractPdfBytes(enc('plain text, not a pdf')),{code:'PDF_INVALID'});
 await assert.rejects(extractPdfBytes(makePdf([''])),{code:'PDF_NO_TEXT_LAYER'});
 const reason=new Error('already cancelled'),controller=new AbortController();controller.abort(reason);
 await assert.rejects(extractPdfBytes(makePdf(['text']),{signal:controller.signal}),e=>e===reason);
 const timeout=await extractPdfBytes(makePdf(['text']),{signal:AbortSignal.abort()}).catch(e=>e);
 assert.equal(timeout.name,'AbortError');assert.equal(timeout.code,20);
});
