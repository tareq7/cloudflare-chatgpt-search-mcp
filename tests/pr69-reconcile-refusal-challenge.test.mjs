import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchPage} from '../src/search.js';
import {verifyPassages} from '../src/research/passages.js';
import {readPdfText} from '../src/research/pdf-pages.js';
import {validateCitation} from '../src/providers/specialized.js';
import {batchRead} from '../src/providers/aggregate.js';
import {makePdf} from './fixtures/make-pdf.mjs';

// PR69 reconciliation regressions. These import only modules that exist at the v1.13.0 bundle
// (b7395f8), so the same file can be run against the unmodified bundle sources: every test
// marked [fails-on-base] must fail there and pass after the repair. Network is a stub of
// globalThis.fetch (no live calls); parsing, gating and routing run the real code.
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const html=(body,status=200,headers={})=>new Response(body,{status,headers:{'content-type':'text/html; charset=utf-8',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}
const cfChallenge='<html><head><title>Just a moment...</title></head><body><h1>example.com</h1><p>Checking your browser before accessing example.com. Enable JavaScript and cookies to continue.</p></body></html>';
const cfAttention='<html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1><p>You are unable to access example.com. Why have I been blocked? Cloudflare Ray ID: 8c1f</p></body></html>';
const jinaClean=(url)=>j({code:200,data:{url,title:'Rendered',content:'Storage latency rendered through the reader. '.repeat(10)}});
const isJina=u=>new URL(u).hostname==='r.jina.ai';

test('[fails-on-base] verify_passages does not route a 200 challenge page to Reader',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/a');}return html(cfChallenge);},async()=>{
  await assert.rejects(verifyPassages({}, {url:'https://example.com/a',query:'storage latency'}),{code:'SOURCE_BLOCKED'});
 });
 assert.equal(jinaCalls,0,'a bot wall is an origin refusal; Reader must not be asked');
});
test('[fails-on-base] verify_passages does not route a 503 Cloudflare challenge to Reader',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/b');}return html(cfChallenge,503,{'cf-mitigated':'challenge'});},async()=>{
  await assert.rejects(verifyPassages({}, {url:'https://example.com/b',query:'storage latency'}),{code:'SOURCE_BLOCKED'});
 });
 assert.equal(jinaCalls,0);
});
test('verify_passages keeps refusing 401/403/451 origins without any alternate fetch (guard)',async()=>{
 for(const status of [401,403,451]){
  let jinaCalls=0;
  await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/c');}return new Response('refused',{status});},async()=>{
   await assert.rejects(verifyPassages({}, {url:'https://example.com/c',query:'storage latency'}),{code:'SOURCE_ACCESS_RESTRICTED'});
  });
  assert.equal(jinaCalls,0,'status '+status);
 }
});
test('[fails-on-base] a challenge served for a .pdf URL is rejected, not retried through Reader',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/r.pdf');}return html(cfChallenge);},async()=>{
  await assert.rejects(verifyPassages({}, {url:'https://example.com/r.pdf',query:'storage latency'}),{code:'SOURCE_BLOCKED'});
 });
 assert.equal(jinaCalls,0);
});
test('a refused .pdf (403) is never retried through Reader (guard)',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/r.pdf');}return new Response('no',{status:403});},async()=>{
  await assert.rejects(verifyPassages({}, {url:'https://example.com/r.pdf',query:'storage latency'}),{code:'SOURCE_ACCESS_RESTRICTED'});
 });
 assert.equal(jinaCalls,0);
});
test('the native PDF gate still extracts a real PDF with no Reader call (guard)',async()=>{
 const bytes=makePdf(['Storage latency was 23 milliseconds in the benchmark.']);
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('x');}return new Response(bytes,{headers:{'content-type':'application/pdf'}});},async()=>{
  const r=await verifyPassages({}, {url:'https://example.com/ok.pdf',query:'storage latency',quote:'Storage latency was 23 milliseconds'});
  assert.equal(r.extraction,'pdf_text_layer');assert.equal(r.quote_status,'present_in_extracted_text');
 });
 assert.equal(jinaCalls,0);
});
test('[fails-on-base] batch_read auto never sends a challenged origin to Reader',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/d');}return html(cfAttention);},async()=>{
  const r=await batchRead({}, {urls:['https://example.com/d'],provider:'auto'});
  assert.equal(r.results.length,0);assert.equal(r.errors[0].code,'SOURCE_BLOCKED');
 });
 assert.equal(jinaCalls,0);
});
test('[fails-on-base] validate_citation rejects a challenged origin instead of re-reading it through Reader',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/e');}return html(cfChallenge);},async()=>{
  await assert.rejects(validateCitation({}, {url:'https://example.com/e',quote:'storage latency'}),{code:'SOURCE_BLOCKED'});
 });
 assert.equal(jinaCalls,0);
});
test('Reader still repairs ordinary extraction defects such as a JavaScript shell (guard)',async()=>{
 let jinaCalls=0;
 await mockFetch(async url=>{if(isJina(url)){jinaCalls++;return jinaClean('https://example.com/spa');}return html('<html><body>Please enable JavaScript to view this page.</body></html>');},async()=>{
  const r=await verifyPassages({}, {url:'https://example.com/spa',query:'storage latency'});
  assert.equal(r.extraction,'jina_reader');
 });
 assert.equal(jinaCalls,1);
});


test('[fails-on-base] fetchPage rejects challenge pages (Just a moment, Attention Required, cf-mitigated)',async()=>{
 for(const [name,response] of [['moment',()=>html(cfChallenge)],['attention',()=>html(cfAttention)],['header',()=>html('<main><p>'+'Real looking body text. '.repeat(5)+'</p></main>',200,{'cf-mitigated':'challenge'})]]){
  await mockFetch(async()=>response(),async()=>{await assert.rejects(fetchPage({}, {url:'https://example.com/p'}),{code:'SOURCE_BLOCKED'},name);});
 }
});
test('[fails-on-base] a non-2xx challenge keeps its status but is typed SOURCE_BLOCKED',async()=>{
 await mockFetch(async()=>html(cfChallenge,403),async()=>{await assert.rejects(fetchPage({}, {url:'https://example.com/p'}),e=>e.code==='SOURCE_BLOCKED'&&e.status===403);});
 await mockFetch(async()=>html('Forbidden',403),async()=>{await assert.rejects(fetchPage({}, {url:'https://example.com/p'}),e=>e.code==='UPSTREAM_HTTP'&&e.status===403);});
});
test('long articles that merely mention captchas or challenges are not rejected (no false positive)',async()=>{
 const body='<html><head><title>How CAPTCHA services work</title></head><body><main><h1>Just a moment: a history of the captcha</h1><p>'+'A captcha asks visitors to verify you are human, and Cloudflare publishes a managed challenge. '.repeat(40)+'</p></main></body></html>';
 await mockFetch(async()=>html(body),async()=>{const p=await fetchPage({}, {url:'https://example.com/captcha-history'});assert.ok(p.content.length>1000);});
});
test('[fails-on-base] batch_read with provider=jina and the auto fallback reject a challenge returned by Reader',async()=>{
 const challengeJson=url=>j({code:200,data:{url,title:'Just a moment...',content:'Checking your browser before accessing the site. Enable JavaScript and cookies to continue.'}});
 await mockFetch(async url=>isJina(url)?challengeJson('https://example.com/f'):new Response('server error',{status:500}),async()=>{
  for(const provider of ['jina','auto']){
   const r=await batchRead({}, {urls:['https://example.com/f'],provider});
   assert.equal(r.results.length,0,provider);assert.equal(r.errors[0]?.code,'SOURCE_BLOCKED',provider);
  }
 });
});
test('batch_read auto keeps the degraded direct text when Reader returns a challenge (guard)',async()=>{
 await mockFetch(async url=>isJina(url)?j({code:200,data:{url:'https://example.com/g',title:'Just a moment...',content:'Checking your browser. Enable JavaScript and cookies to continue.'}}):html('<main><p>Short but real text.</p></main>'),async()=>{
  const r=await batchRead({}, {urls:['https://example.com/g'],provider:'auto'});
  assert.equal(r.results.length,1);assert.match(r.results[0].content,/Short but real text/);
 });
});
test('[fails-on-base] readPdfText types an HTML challenge as SOURCE_BLOCKED with the origin status',async()=>{
 await mockFetch(async()=>html(cfChallenge,503),async()=>{await assert.rejects(readPdfText('https://example.com/x.pdf'),e=>e.code==='SOURCE_BLOCKED'&&e.status===503);});
 await mockFetch(async()=>html(cfChallenge),async()=>{await assert.rejects(readPdfText('https://example.com/x.pdf'),{code:'SOURCE_BLOCKED'});});
});

