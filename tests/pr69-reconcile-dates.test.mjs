import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchPage} from '../src/search.js';
import {verifyPassages} from '../src/research/passages.js';

// PR69 reconciliation regressions. These import only modules that exist at the v1.13.0 bundle
// (b7395f8), so the same file can be run against the unmodified bundle sources: every test
// marked [fails-on-base] must fail there and pass after the repair. Network is a stub of
// globalThis.fetch (no live calls); parsing, gating and routing run the real code.
const html=(body,status=200,headers={})=>new Response(body,{status,headers:{'content-type':'text/html; charset=utf-8',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}
const article='<main><h1>Storage latency report</h1><p>'+'Storage latency is measured in milliseconds across regions and tiers. '.repeat(12)+'</p></main>';

test('[fails-on-base] fetchPage reports dateModified when the page declares no publication date',async()=>{
 const page='<html><head><title>Notes</title><meta property="article:modified_time" content="2025-03-04T10:00:00Z"></head>'+article+'</html>';
 await mockFetch(async()=>html(page),async()=>{
  const p=await fetchPage({}, {url:'https://example.com/n'});
  assert.equal(p.modified_date,'2025-03-04');assert.equal(p.published_date,undefined);
  assert.equal(p.date_evidence.modified.basis,'meta:article:modified_time');assert.equal(p.date_evidence.published,null);
 });
});
test('[fails-on-base] published and modified dates are reported separately and neither overwrites the other',async()=>{
 const ld=JSON.stringify({'@context':'https://schema.org','@type':'Article',datePublished:'2024-01-05',dateModified:'2024-06-30'});
 const page='<html><head><title>A</title><script type="application/ld+json">'+ld+'</script><meta property="article:modified_time" content="2023-12-31"></head>'+article+'</html>';
 await mockFetch(async()=>html(page),async()=>{
  const p=await fetchPage({}, {url:'https://example.com/a'});
  assert.equal(p.published_date,'2024-01-05');assert.equal(p.modified_date,'2024-06-30');
  assert.equal(p.date_evidence.published.basis,'json_ld');assert.equal(p.date_evidence.modified.basis,'json_ld');
 });
});
test('[fails-on-base] a modified date earlier than the published date is reported as declared and flagged',async()=>{
 const page='<html><head><title>A</title><meta property="article:published_time" content="2024-05-01"><meta property="article:modified_time" content="2024-04-01"></head>'+article+'</html>';
 await mockFetch(async()=>html(page),async()=>{
  const p=await fetchPage({}, {url:'https://example.com/a'});
  assert.equal(p.published_date,'2024-05-01');assert.equal(p.modified_date,'2024-04-01');assert.equal(p.date_evidence.modified_before_published,true);
 });
});
test('[fails-on-base] verify_passages reports a modified-only page and does not require published_date',async()=>{
 const page='<html><head><title>Notes</title><meta name="last-modified" content="2025-02-02"></head>'+article+'</html>';
 await mockFetch(async()=>html(page),async()=>{
  const r=await verifyPassages({}, {url:'https://example.com/n',query:'storage latency'});
  assert.equal(r.modified_date,'2025-02-02');assert.equal('published_date' in r,false);assert.equal(r.date_evidence.modified.date,'2025-02-02');
 });
});

test('D06: fetchPage and verifyPassages never promote a revised date to publication',async()=>{
 const page='<html><head><title>Example domains</title></head><main><h1>Example domains</h1><p>'+'Reserved domains are for documentation examples without registration. '.repeat(12)+'</p><p>Last revised <time datetime="2026-09-27">27 September 2026</time>.</p></main></html>';
 await mockFetch(async()=>html(page,200,{'last-modified':'Sun, 06 Dec 2026 00:00:00 GMT'}),async()=>{
  const p=await fetchPage({}, {url:'https://example.com/revised'});
  assert.equal(p.published_date,undefined);
  assert.equal(p.metadata?.published_date,undefined);
  assert.equal(p.modified_date,'2026-09-27');
  assert.equal(p.date_evidence.published,null);
  assert.equal(p.date_evidence.modified.basis,'html_time_element');
  const r=await verifyPassages({}, {url:'https://example.com/revised',query:'reserved domains documentation examples'});
  assert.equal(r.published_date,undefined);
  assert.equal(r.modified_date,'2026-09-27');
  assert.equal(r.date_evidence.published,null);
 });
});
test('D06: fetchPage excludes event and generic timestamps from publication metadata',async()=>{
 const page='<html><head><title>Conference</title></head><main><p>Conference begins: <time datetime="2024-05-06">6 May</time></p><p>Useful conference details for attendees and speakers.</p></main></html>';
 await mockFetch(async()=>html(page),async()=>{
  const p=await fetchPage({}, {url:'https://example.com/conference'});
  assert.equal(p.published_date,undefined);
  assert.equal(p.metadata?.published_date,undefined);
  assert.equal(p.modified_date,undefined);
 });
});
