import test from 'node:test';
import assert from 'node:assert/strict';
import {httpText} from '../src/core/http.js';
import {withDeadline} from '../src/core/deadline.js';
import {verifyPassages} from '../src/research/passages.js';
import {verifyClaims} from '../src/core/evidence-analysis.js';

const RESTRICTED=[401,402,403,407,451];
const article='Storage latency is measured in milliseconds across the cluster. '.repeat(8);
const MB=1_000_000;
const run=(args,deps)=>verifyPassages({},{query:'storage latency',...args},deps);
const restricted=status=>e=>e.code==='SOURCE_ACCESS_RESTRICTED'&&e.status===status;
const withFetch=async(fetcher,fn)=>{const old=globalThis.fetch;globalThis.fetch=fetcher;try{return await fn();}finally{globalThis.fetch=old;}};
const streamed=(chunks,size)=>new ReadableStream({start(c){for(let i=0;i<chunks;i++)c.enqueue(new Uint8Array(size));c.close();}});
// Oversized error bodies: declared by content-length, or streamed past the cap with no declared length.
const oversized={
 declared:(status,type)=>()=>new Response('x',{status,headers:{'content-type':type,'content-length':String(3*MB)}}),
 streamed:(status,type)=>()=>new Response(streamed(3,MB),{status,headers:{'content-type':type}}),
};
const reader=()=>{const r=async()=>{r.calls++;return {url:'https://example.com/x',content:article};};r.calls=0;return r;};

// 1. Absence is never conclusive for extracted HTML or PDF text
test('quote only outside the selected main root is not found yet absence is not conclusive',async()=>{
 const filler='Storage latency is measured in milliseconds across the cluster. '.repeat(10);
 const html='<html><body><main><p>'+filler+'</p></main><aside><p>The secret quotation lives in the sidebar.</p></aside></body></html>';
 const r=await withFetch(async()=>new Response(html,{headers:{'content-type':'text/html'}}),()=>run({url:'https://example.com/a',quote:'secret quotation lives in the sidebar'},{reader:async()=>assert.fail('unused')}));
 assert.equal(r.extraction,'direct');
 assert.equal(r.quote_status,'not_found_in_unverified_extraction');assert.equal(r.quote_excerpt_status,'not_found_in_unverified_extraction');
 assert.equal(r.absence_conclusive,false);assert.equal(r.truncation.quote_absence_conclusive,false);assert.equal(r.truncation.extraction_verified_complete,false);
 assert.match(r.truncation.note,/not a verified complete representation/);
 // The same applies to a quotation that sits in a smaller second article or a header.
 const second='<html><body><header>Header quotation text here.</header><article><p>'+filler+'</p></article><article><p>Tiny second article quotation.</p></article></body></html>';
 for(const quote of ['Tiny second article quotation','Header quotation text here']){
  const s=await withFetch(async()=>new Response(second,{headers:{'content-type':'text/html'}}),()=>run({url:'https://example.com/b',quote},{}));
  assert.equal(s.quote_status,'not_found_in_unverified_extraction');assert.equal(s.absence_conclusive,false);
 }
});
test('a converted PDF whose pages carry only a text header is never conclusive',async()=>{
 const pdf=new TextEncoder().encode('%PDF-1.4\n% fixture bytes; conversion is mocked\n');
 const AI={toMarkdown:async files=>{assert.equal(files[0].blob.type,'application/pdf');return [{name:'document.pdf',format:'markdown',data:'Storage report header\n\nStorage report header\n\nStorage report header'}];}};
 const r=await withFetch(async()=>new Response(pdf,{headers:{'content-type':'application/pdf'}}),()=>verifyPassages({AI},{query:'storage latency',url:'https://example.com/scan.pdf',quote:'scanned body text'},{reader:async()=>assert.fail('unused')}));
 assert.equal(r.extraction,'pdf_markdown_conversion');assert.equal(r.source_page_mapping,'unavailable');assert.match(r.document_sha256,/^[a-f0-9]{64}$/);
 assert.equal(r.quote_status,'not_found_in_unverified_extraction');assert.equal(r.absence_conclusive,false);
 assert.equal(r.truncation.quote_absence_conclusive,false);assert.equal(r.truncation.extraction_verified_complete,false);
});
test('full sufficient direct HTML is not conclusive and a present quote is still found',async()=>{
 const html='<html><body><main><p>'+article+'</p></main></body></html>';
 const fetcher=async()=>new Response(html,{headers:{'content-type':'text/html'}});
 const absent=await withFetch(fetcher,()=>run({url:'https://example.com/c',quote:'absent quotation'},{}));
 assert.equal(absent.absence_conclusive,false);assert.equal(absent.truncation.quote_absence_conclusive,false);assert.equal(absent.quote_status,'not_found_in_unverified_extraction');
 const present=await withFetch(fetcher,()=>run({url:'https://example.com/c',quote:'measured in milliseconds across'},{}));
 assert.equal(present.quote_status,'present_in_extracted_text');
});
test('verifyClaims does not establish absence from passage results of any extraction method',async()=>{
 const claim={subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:'https://one.example/a',quote:'Missing quotation 100.'};
 const html=await withFetch(async()=>new Response('<main><p>'+article+'</p></main>',{headers:{'content-type':'text/html'}}),()=>run({url:claim.source_url,quote:claim.quote},{}));
 const rej=verifyClaims([{...html,content:'In 2025, Acme revenue was 100 USD.'}],[claim]).rejected[0];
 assert.equal(rej.absence_not_established,true);
 // Nested truncation metadata also blocks a conclusive absence.
 const nested=verifyClaims([{url:claim.source_url,content:'In 2025, Acme revenue was 100 USD.',truncation:{source_truncated:true,quote_absence_conclusive:true}}],[claim]).rejected[0];
 assert.equal(nested.absence_not_established,true);assert.equal(nested.source_excerpt_truncated,true);
});

// 2. Restricted statuses survive oversized bodies
test('httpText keeps the status of an oversized non-2xx response and caps buffering',async()=>{
 for(const [name,make] of Object.entries(oversized)){
  const releases=[];
  const res=await withDeadline(2000,()=>httpText('https://example.com/f',{binary:true,maxBytes:2*MB,fetcher:async()=>make(403,'application/pdf')()}),3,
   {beforeFetch:async()=>(status,headers,metadata)=>releases.push({status,metadata})});
  assert.equal(res.status,403,name);assert.equal(res.ok,false);assert.equal(res.clipped,name==='streamed','clipped '+name);
  assert.ok(res.body.byteLength<=2*MB);
  assert.equal(releases[0].status,403);assert.ok(!releases[0].metadata.self_limited,'non-2xx body clipping is not a self-imposed failure');assert.equal(releases[0].metadata.completed,true);
 }
 // A 2xx oversized body still throws and stays self_limited.
 for(const make of Object.values(oversized)){
  const releases=[];
  await assert.rejects(withDeadline(2000,()=>httpText('https://example.com/f',{binary:true,maxBytes:2*MB,fetcher:async()=>make(200,'application/pdf')()}),3,
   {beforeFetch:async()=>(status,headers,metadata)=>releases.push({status,metadata})}),{code:'RESPONSE_TOO_LARGE'});
  assert.equal(releases[0].status,200);assert.equal(releases[0].metadata.self_limited,true);
 }
 // Text mode likewise returns the status.
 const t=await httpText('https://example.com/f',{maxBytes:4,fetcher:async()=>new Response('12345678',{status:500,headers:{'content-length':'8'}})});
 assert.equal(t.status,500);assert.equal(t.ok,false);assert.equal(t.text,'1234');assert.equal(t.clipped,true);
});
test('oversized restricted PDF responses refuse without Reader through the real PDF path',async()=>{
 for(const status of RESTRICTED)for(const [name,make] of Object.entries(oversized)){
  const rd=reader();
  await withFetch(async()=>make(status,'application/pdf')(),()=>assert.rejects(run({url:'https://example.com/r.pdf'},{reader:rd}),restricted(status),status+' '+name));
  assert.equal(rd.calls,0,status+' '+name);
 }
});
test('normal-size restricted PDF responses refuse without Reader through the real PDF path',async()=>{
 for(const status of RESTRICTED){
  const rd=reader();
  await withFetch(async()=>new Response('denied',{status,headers:{'content-type':'text/html'}}),()=>assert.rejects(run({url:'https://example.com/r.pdf'},{reader:rd}),restricted(status)));
  assert.equal(rd.calls,0);
 }
});
test('restricted direct HTML responses refuse without Reader, including oversized bodies',async()=>{
 for(const status of RESTRICTED)for(const make of [()=>new Response('denied',{status,headers:{'content-type':'text/html'}}),oversized.declared(status,'text/html'),oversized.streamed(status,'text/html')]){
  const rd=reader();
  await withFetch(async()=>make(),()=>assert.rejects(run({url:'https://example.com/page'},{reader:rd}),restricted(status)));
  assert.equal(rd.calls,0,String(status));
 }
 // A direct response that turns out to be a PDF, then refused, never reaches Reader either.
 for(const status of [403,451]){
  const rd=reader();let n=0;
  await withFetch(async()=>++n===1?new Response('%PDF',{headers:{'content-type':'application/pdf'}}):oversized.declared(status,'application/pdf')(),
   ()=>assert.rejects(run({url:'https://example.com/doc'},{reader:rd}),restricted(status)));
  assert.equal(rd.calls,0);
 }
});
test('unrestricted PDF failures keep their semantics and Reader fallback',async()=>{
 const big=bytes=>new Response(streamed(3,MB),{headers:{'content-type':'application/pdf'}});
 // An oversized 200 PDF is still RESPONSE_TOO_LARGE at the PDF layer and falls back to Reader as before.
 for(const make of [big,()=>new Response('x',{headers:{'content-type':'application/pdf','content-length':String(3*MB)}})]){
  const rd=reader();
  // With the converter bound, the 2 MB download cap applies before conversion.
  const r=await withFetch(async()=>make(),()=>verifyPassages({AI:{toMarkdown:async()=>assert.fail('oversized PDFs are never converted')}},{query:'storage latency',url:'https://example.com/big.pdf'},{reader:rd}));
  assert.equal(rd.calls,1);assert.equal(r.extraction,'jina_reader');assert.equal(r.fallback_reason,'RESPONSE_TOO_LARGE');
  assert.equal(r.extraction_provenance.content_origin,'third_party_rendering');
 }
 await withFetch(async()=>new Response('x',{headers:{'content-type':'application/pdf','content-length':String(3*MB)}}),
  ()=>assert.rejects(httpText('https://example.com/big.pdf',{binary:true,maxBytes:2*MB}),{code:'RESPONSE_TOO_LARGE'}));
 // 404 and 500 PDFs fall back to Reader (no restriction), oversized or not.
 for(const status of [404,500])for(const make of [()=>new Response('missing',{status}),oversized.declared(status,'application/pdf'),oversized.streamed(status,'application/pdf')]){
  const rd=reader();
  const r=await withFetch(async()=>make(),()=>run({url:'https://example.com/m.pdf'},{reader:rd}));
  assert.equal(rd.calls,1);assert.equal(r.extraction,'jina_reader');assert.equal(r.fallback_reason,'UPSTREAM_HTTP');
 }
});

// 3. Quotation verification stays tied to the origin extraction; Reader text is third-party
test('a quote present only in Reader output is attributed to the third-party rendering',async()=>{
 const direct=async()=>({url:'https://example.com/app',content:'Please enable JavaScript to view this site.'});
 const r=await run({url:'https://example.com/app',quote:'Cluster throughput is measured in operations'},{direct,
  reader:async()=>({url:'https://example.com/app',content:'Cluster throughput is measured in operations. '.repeat(8)+' storage latency'})});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.quote_status,'present_in_extracted_text');
 assert.equal(r.extraction_provenance.content_origin,'third_party_rendering');assert.equal(r.extraction_provenance.intermediary.role,'rendering_proxy');
 assert.match(r.truncation.note,/Third-party rendering/);assert.equal(r.absence_conclusive,false);
 // A quote that exists only in the Reader rendering never rewrites a direct selection.
 const kept=await run({url:'https://example.com/app',quote:'Cluster throughput is measured in operations'},{direct:async()=>({url:'https://example.com/app',content:article}),reader:async()=>assert.fail('unused')});
 assert.equal(kept.extraction,'direct');assert.equal(kept.quote_status,'not_found_in_unverified_extraction');assert.equal(kept.extraction_provenance.content_origin,'origin_response');
});
test('verifyClaims matches a quotation only against the result for its own source URL',()=>{
 const a={url:'https://one.example/a',content:'In 2025, Acme revenue was 100 USD.'};
 const b={url:'https://two.example/b',content:'Unrelated page text.'};
 const claim={subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:b.url,quote:'In 2025, Acme revenue was 100 USD.'};
 const r=verifyClaims([a,b],[claim]);
 assert.equal(r.claims.length,0);assert.equal(r.rejected[0].reason,'quotation_or_value_not_in_source');assert.equal(r.rejected[0].absence_not_established,true);
});
