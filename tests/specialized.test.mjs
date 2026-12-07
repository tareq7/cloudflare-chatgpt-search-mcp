import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveSearch,gdeltNews,crossrefVerify,youSearch,validateCitation} from '../src/providers/specialized.js';
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mock(fetcher,fn){const old=globalThis.fetch;globalThis.fetch=fetcher;try{await fn();}finally{globalThis.fetch=old;}}
test('historical capture sources preserve timestamp and collection provenance',async()=>mock(async url=>{
 const u=new URL(url);if(u.hostname==='web.archive.org')return j([['timestamp','original','statuscode','mimetype','digest'],['20260101000000','https://example.com/','200','text/html','digest']]);
 if(u.pathname==='/collinfo.json')return j([{id:'CC-MAIN-2026-01'}]);
 if(u.searchParams.get('showNumPages'))return j({pages:1,pageSize:1});
 return new Response(JSON.stringify({url:'https://example.com/',status:'200',timestamp:'20260102000000',filename:'crawl-data/CC-MAIN-2026-01/segments/test/warc/test.warc.gz',offset:'10',length:'20'}));
},async()=>{const x=await archiveSearch({},{url:'https://example.com/'});assert.equal(x.results.length,2);assert.equal(x.results[0].provider,'wayback');assert.equal(x.results[1].collection,'CC-MAIN-2026-01');assert.equal(x.partial,false);}));
test('archive source failure is explicit and does not discard other sources',async()=>mock(async url=>{const u=new URL(url);if(u.hostname==='web.archive.org')return j({},503);if(u.hostname==='archive.org')return j({archived_snapshots:{}});if(u.searchParams.get('showNumPages'))return j({pages:1,pageSize:1});return j({url:'https://example.com/',status:'200',timestamp:'20260102000000',filename:'crawl-data/CC-MAIN-2026-01/segments/test/warc/test.warc.gz',offset:'10',length:'20'});},async()=>{const x=await archiveSearch({},{url:'https://example.com/',collection:'CC-MAIN-2026-01'});assert.equal(x.partial,true);assert.equal(x.results.length,1);assert.equal(x.errors[0].http_status,503);}));
test('GDELT encodes language and preserves observation date',async()=>mock(async url=>{const u=new URL(url);assert.equal(u.searchParams.get('query'),'Gaza sourcelang:arabic');return j({articles:[{url:'https://example.com/news',title:'Report',seendate:'20261128T100000Z',language:'Arabic'}]});},async()=>{const x=await gdeltNews({},{query:'Gaza',language:'arabic'});assert.equal(x.results[0].seen_at,'20261128T100000Z');assert.match(x.note,/not confirmed publication/);}));
test('Crossref reports retraction link without claiming missing metadata proves validity',async()=>mock(async()=>j({message:{DOI:'10.1000/test',title:['Paper'],'updated-by':[{type:'retraction',DOI:'10.1000/notice'}]}}),async()=>{const x=await crossrefVerify({},{doi:'10.1000/test'});assert.equal(x.results[0].retraction_indicated,true);assert.match(x.note,/not proof/);}));
test('remote MCP initializes, sends session header, and invokes keyless or configured tool',async()=>{const calls=[];await mock(async(url,init)=>{const req=JSON.parse(init.body);calls.push(req);if(req.method==='initialize')return j({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18'}},200,{'mcp-session-id':'session'});assert.equal(new Headers(init.headers).get('mcp-session-id'),'session');if(req.method==='notifications/initialized')return new Response(null,{status:202});return j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[{url:'https://example.com',title:'Test'}]}}}});},async()=>{const x=await youSearch({},{query:'test'});assert.equal(x.results.length,1);assert.equal(calls[2].params.name,'you-search');});});

test('citation validation matches page title as well as extracted body without claiming entailment',async()=>mock(async()=>new Response('<html><head><title>Example Domain</title></head><body><main><p>Evidence only in body.</p></main></body></html>',{headers:{'content-type':'text/html'}}),async()=>{const title=await validateCitation({},{url:'https://example.com/',quote:'Example Domain'});assert.equal(title.quote_found,true);assert.equal(title.matched_in,'title');assert.equal(title.semantic_support,'not_assessed');const body=await validateCitation({},{url:'https://example.com/',quote:'Evidence only in body.'});assert.equal(body.quote_found,true);assert.equal(body.matched_in,'body');const absent=await validateCitation({},{url:'https://example.com/',quote:'Not on page'});assert.equal(absent.quote_found,false);assert.equal(absent.matched_in,null);}));

test('citation validation folds typographic punctuation consistently with passages',async()=>mock(async()=>new Response('We don’t stop—ever. «Verified evidence».',{headers:{'content-type':'text/plain'}}),async()=>{
 const result=await validateCitation({},{url:'https://example.com/',quote:'We don\'t stop-ever. "Verified evidence".'});
 assert.equal(result.quote_found,true);assert.equal(result.matched_in,'body');
}));

test('GDELT fast mode uses only DOC when it succeeds',async()=>{const paths=[];await mock(async url=>{paths.push(new URL(url).pathname);return j({articles:[{url:'https://example.com/fast',title:'Report',seendate:'20261128T100000Z'}]});},async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.results.length,1);assert.equal(x.coverage.mode,'doc');assert.deepEqual(paths,['/api/v2/doc/doc']);});});
test('GDELT fast fallback samples RSS only, with partial coverage and provenance',async()=>{const paths=[];await mock(async url=>{const u=new URL(url);paths.push(u.pathname);if(u.hostname==='api.gdeltproject.org')return j({},503);assert.equal(u.pathname,'/gdeltv3/gal/feed.rss');return new Response('<rss><channel><item><title>Climate report</title><link>https://example.com/news</link><pubDate>'+new Date(Date.now()-60000).toUTCString()+'</pubDate></item></channel></rss>');},async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.results.length,1);assert.equal(x.partial,true);assert.equal(x.coverage.mode,'gal_rss_fast');assert.equal(x.coverage.complete,false);assert.deepEqual(x.coverage.files_read,[]);assert.equal(x.errors[0].http_status,503);assert.equal(paths.length,2);});});
test('GDELT fast mode never substitutes unfiltered RSS for language or operator constraints',async()=>{for(const args of [{query:'climate',language:'fr'},{query:'climate OR weather'}]){let calls=0;await mock(async()=>{calls++;return j({},503);},async()=>{const x=await gdeltNews({},{...args,search_in:'fast'});assert.equal(x.results.length,0);assert.equal(x.partial,true);assert.equal(x.errors.at(-1).code,'FALLBACK_UNSUPPORTED_QUERY');assert.equal(calls,1);});}});
test('GDELT fast mode never falls back to bulk files even on RSS failure',async()=>{let calls=0;await mock(async()=>{calls++;return j({},503);},async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.coverage.mode,'unavailable');assert.equal(x.errors.length,2);assert.equal(calls,2);});});
test('GDELT fast mode rejects explicit batch processing',async()=>{await assert.rejects(gdeltNews({},{query:'climate',search_in:'fast',batches:['20261201000000']}),/Explicit batches/);});

test('GDELT fast mode rejects redirects without fetching redirect destinations',async()=>{const hosts=[];await mock(async url=>{const u=new URL(url);hosts.push(u.hostname);if(u.hostname==='api.gdeltproject.org')return new Response(null,{status:302,headers:{location:'https://example.com/redirect'}});return new Response('<rss><channel></channel></rss>');},async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.errors[0].code,'REDIRECT_DENIED');assert.deepEqual(hosts,['api.gdeltproject.org','data.gdeltproject.org']);});});
test('GDELT fast mode falls back after DOC exceeds its byte bound',async()=>{let calls=0;await mock(async url=>{calls++;return new URL(url).hostname==='api.gdeltproject.org'?new Response('x',{headers:{'content-length':'262145'}}):new Response('<rss><channel></channel></rss>');},async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.errors[0].code,'RESPONSE_TOO_LARGE');assert.equal(calls,2);});});
test('GDELT fast fallback rejects malformed RSS rather than reporting successful coverage',async()=>mock(async url=>new URL(url).hostname==='api.gdeltproject.org'?j({},503):new Response('<!DOCTYPE rss><rss><channel></channel></rss>'),async()=>{const x=await gdeltNews({},{query:'climate',search_in:'fast'});assert.equal(x.coverage.mode,'unavailable');assert.equal(x.coverage.feed_read,false);assert.equal(x.errors.at(-1).code,'INVALID_RESPONSE');}));

test('GDELT fast DOC enforces streamed bytes without trusting Content-Length',async()=>{
 let cancelled=false;const hosts=[];
 await mock(async url=>{
  const host=new URL(url).hostname;hosts.push(host);
  if(host!=='api.gdeltproject.org')return new Response('<rss><channel></channel></rss>');
  return new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(262145));},cancel(){cancelled=true;}}));
 },async()=>{
  const result=await gdeltNews({},{query:'climate',search_in:'fast'});
  assert.equal(result.errors[0].code,'RESPONSE_TOO_LARGE');assert.equal(cancelled,true);
  assert.deepEqual(hosts,['api.gdeltproject.org','data.gdeltproject.org']);
 });
});

test('GDELT fast RSS clips oversized streamed feeds and preserves complete prefix items',async()=>{
 let cancelled=false;const hosts=[];
 const item=(path)=>'<item><title>Climate report</title><link>https://example.com/'+path+'</link><pubDate>'+new Date(Date.now()-60000).toUTCString()+'</pubDate></item>';
 const prefix='<rss><channel>'+item('prefix');
 const feed=prefix+' '.repeat(262144-prefix.length)+item('beyond-bound')+'</channel></rss>';
 await mock(async url=>{
  const host=new URL(url).hostname;hosts.push(host);
  if(host==='api.gdeltproject.org')return j({},503);
  return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(feed));},cancel(){cancelled=true;}}));
 },async()=>{
  const result=await gdeltNews({},{query:'climate',search_in:'fast'});
  assert.deepEqual(result.results.map(row=>row.url),['https://example.com/prefix']);
  assert.equal(result.coverage.response_clipped,true);assert.equal(result.coverage.feed_read,true);
  assert.equal(result.partial,true);assert.equal(cancelled,true);assert.deepEqual(result.coverage.files_read,[]);
  assert.deepEqual(hosts,['api.gdeltproject.org','data.gdeltproject.org']);
 });
});

for(const [stage,budget]of [['doc',5000],['rss',3000]]){
 test('GDELT fast '+stage+' cancels a stalled body within its network budget',async()=>{
  let cancelled=false,signal;const hosts=[];
  await mock(async(url,init)=>{
   const host=new URL(url).hostname;hosts.push(host);
   const stalled=stage==='doc'?host==='api.gdeltproject.org':host==='data.gdeltproject.org';
   if(!stalled)return stage==='doc'?new Response('<rss><channel></channel></rss>'):j({},503);
   signal=init.signal;
   return new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled=true;}}));
  },async()=>{
   const started=performance.now(),result=await gdeltNews({},{query:'climate',search_in:'fast'}),elapsed=performance.now()-started;
   assert.equal(result.errors.find(error=>error.endpoint===(stage==='doc'?'doc':'gal_feed')).code,'DEADLINE_EXCEEDED');
   assert.equal(signal.aborted,true);assert.equal(cancelled,true);
   assert.ok(elapsed>=budget-100,'must exercise the real timeout');
   assert.ok(elapsed<budget+2500,'must use the fast network budget');
   assert.deepEqual(hosts,['api.gdeltproject.org','data.gdeltproject.org']);
   assert.deepEqual(result.coverage.files_read,[]);
  });
 });
}

test('GDELT DOC locally ranks simple titles and deduplicates without requesting additional rows',async()=>{let calls=0;await mock(async url=>{calls++;assert.equal(new URL(url).searchParams.get('maxrecords'),'3');return j({articles:[{url:'https://example.com/1',title:'News bulletin'},{url:'https://example.com/1?utm_source=feed',title:'News bulletin'},{url:'https://example.com/2',title:'Climate change'}]});},async()=>{const r=await gdeltNews({},{query:'"climate change"',limit:3});assert.deepEqual(r.results.map(x=>x.url),['https://example.com/2','https://example.com/1']);assert.equal(r.coverage.duplicates_suppressed,1);assert.equal(r.partial,true);assert.equal(calls,1);});});

test('YOU search retains safe section citations and strips sensitive fragments',async()=>{
 await mock(async(url,init)=>{
  const req=JSON.parse(init.body);
  if(req.method==='initialize')return j({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18'}},200,{'mcp-session-id':'fixture'});
  if(req.method==='notifications/initialized')return new Response(null,{status:202});
  return j({jsonrpc:'2.0',id:2,result:{structuredContent:{results:{web:[{url:'https://example.com/a#section-2',title:'A'},{url:'https://example.com/b#access_token=secret',title:'B'}]}}}});
 },async()=>{const result=await youSearch({},{query:'test'});assert.deepEqual(result.results[0].original_urls,['https://example.com/a#section-2']);assert.equal(result.results[1].original_urls,undefined);});
});
