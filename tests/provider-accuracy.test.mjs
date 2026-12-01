import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {archiveSearch,gdeltNews} from '../src/providers/specialized.js';
import {commonCrawlSearch,extractWarc} from '../src/providers/common-crawl.js';
import {crawlKey,waybackAvailable,commonCrawlDirect,bulkFallback} from '../src/providers/archive-fallbacks.js';
import {tavilySearch,tavilyExtract} from '../src/tavily/client.js';
import {jinaSearch} from '../src/providers/jina.js';
import {githubSearch} from '../src/search.js';

const j=(value,status=200,headers={})=>Response.json(value,{status,headers});
async function mock(fetcher,fn){const old=globalThis.fetch;globalThis.fetch=fetcher;try{return await fn();}finally{globalThis.fetch=old;}}
const text=(body,headers={})=>({ok:true,status:200,text:body,headers:new Headers(headers)});

// 1. GDELT DOC plain-text errors and timespan bounds
test('GDELT plain-text rate limit is typed as 429 and uses the same dataset fallback as HTTP 429',async()=>{
 const calls=[];
 const r=await mock(async url=>{calls.push(new URL(url).hostname);return new Response('Please limit requests to one every 5 seconds or contact kalev.leetaru5@gmail.com for larger queries.',{headers:{'content-type':'text/plain'}});},()=>gdeltNews({},{query:'climate'}));
 assert.deepEqual(r.errors[0],{provider:'gdelt',endpoint:'doc',code:'RATE_LIMITED',http_status:429,retry_after:'5'});
 assert.ok(calls.some(h=>h!=='api.gdeltproject.org'));
 assert.equal(bulkFallback({code:'RATE_LIMITED',status:429}),true);
});
test('GDELT plain-text query errors and DOC 400/404 do not trigger bulk fallbacks',async()=>{
 let calls=0;
 await mock(async()=>{calls++;return new Response('The specified phrase is too short.',{headers:{'content-type':'text/html'}});},async()=>{
  await assert.rejects(gdeltNews({},{query:'"a"'}),e=>e.code==='INVALID_ARGUMENT'&&/phrase is too short/.test(e.message));
 });
 assert.equal(calls,1);
 assert.equal(bulkFallback({status:400}),false);assert.equal(bulkFallback({status:404}),false);
 assert.equal(bulkFallback({status:503}),true);assert.equal(bulkFallback({status:429}),true);assert.equal(bulkFallback({code:'INVALID_RESPONSE'}),true);
});
test('GDELT DOC clamps timespans beyond three months and flags truncation at maxrecords',async()=>{
 let span,max;
 const articles=n=>Array.from({length:n},(_,i)=>({url:'https://example.com/'+i,title:'T'+i,seendate:'20261128T100000Z'}));
 await mock(async url=>{const u=new URL(url);span=u.searchParams.get('timespan');max=+u.searchParams.get('maxrecords');return j({articles:articles(2)});},async()=>{
  const x=await gdeltNews({},{query:'climate',timespan:'26w',limit:5});
  assert.equal(span,'90d');assert.equal(x.partial,true);assert.equal(x.coverage.timespan_clamped,true);assert.equal(x.coverage.requested_timespan,'26w');assert.equal(x.coverage.complete,false);
  const y=await gdeltNews({},{query:'climate',timespan:'12w',limit:5});
  assert.equal(span,'12w');assert.equal(y.coverage.complete,true);assert.equal(y.coverage.truncated,false);assert.equal(y.partial,undefined);
 });
 await mock(async()=>j({articles:articles(max)}),async()=>{
  const x=await gdeltNews({},{query:'climate',limit:5});assert.equal(x.results.length,5);assert.equal(x.coverage.complete,false);assert.equal(x.coverage.truncated,true);assert.equal(x.partial,true);
 });
 await mock(async()=>j({}),async()=>{const x=await gdeltNews({},{query:'zzqx'});assert.deepEqual(x.results,[]);assert.equal(x.coverage.complete,true);});
});

// 2. Common Crawl CDX 404 means no captures
test('Common Crawl CDX 404 is a complete zero-capture answer without direct fallback',async()=>{
 const hosts=[];
 const read=async url=>{const u=new URL(url);hosts.push(u.hostname);throw Object.assign(new Error('No Captures found'),{code:'UPSTREAM_HTTP',status:404});};
 const x=await commonCrawlSearch(read,'https://example.com/missing',{collection:'CC-MAIN-2026-47'});
 assert.deepEqual(x.results,[]);assert.deepEqual(x.errors,[]);assert.equal(x.coverage.complete,true);assert.equal(x.coverage.next_cursor,null);
 assert.ok(hosts.every(h=>h==='index.commoncrawl.org'));
});

// 3. Wayback CDX selects the newest captures and reports truncation
test('Wayback CDX requests newest captures and marks the capped result incomplete',async()=>{
 let limit;
 const header=['urlkey','timestamp','original','mimetype','statuscode','digest','length'];
 const rows=n=>[header,...Array.from({length:n},(_,i)=>['com,example)/','2026010'+(i+1)+'000000','https://example.com/','text/html','200','D'+i,'1'])];
 await mock(async url=>{limit=new URL(url).searchParams.get('limit');return j(rows(3));},async()=>{
  const x=await archiveSearch({},{url:'https://example.com/',provider:'wayback',limit:2});
  assert.equal(limit,'-3');assert.equal(x.coverage.wayback.complete,false);assert.equal(x.coverage.wayback.limit_reached,true);assert.equal(x.partial,true);
  assert.deepEqual(x.results.map(r=>r.capture_at),['20260102000000','20260103000000']);
 });
 await mock(async()=>j(rows(2)),async()=>{const x=await archiveSearch({},{url:'https://example.com/',provider:'wayback',limit:2});assert.equal(x.coverage.wayback.complete,true);assert.equal(x.partial,false);});
});

// 4. Malformed CDX rows are covered in common-crawl.test.mjs (updated test).

// 5. WARC header decoding and charset sniffing
function warc({body,contentType,extraHeader=Buffer.alloc(0)}){
 const target='https://example.com/',collection='CC-MAIN-2026-47';
 const http=Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: '+contentType+'\r\nContent-Length: '+body.length+'\r\n'),extraHeader,Buffer.from('\r\n'),body]);
 const record=Buffer.concat([Buffer.from('WARC/1.0\r\nWARC-Type: response\r\nWARC-Target-URI: '+target+'\r\nContent-Type: application/http; msgtype=response\r\nContent-Length: '+http.length+'\r\n\r\n'),http,Buffer.from('\r\n\r\n')]);
 const bytes=gzipSync(record);
 const capture={url:target,collection,warc_file:'crawl-data/'+collection+'/segments/1/warc/p.warc.gz',offset:'0',length:String(bytes.length)};
 const read=async()=>({status:206,body:new Uint8Array(bytes),headers:new Headers({'content-range':'bytes 0-'+(bytes.length-1)+'/'+(bytes.length+10)})});
 return {read,capture};
}
test('WARC extraction accepts Latin-1 header bytes and sniffs meta charset when HTTP omits it',async()=>{
 const arabic=Buffer.from([0xE3,0xD1,0xCD,0xC8,0xC7]);
 const body=Buffer.concat([Buffer.from('<html><head><meta charset="windows-1256"><title>t</title></head><body><main>'),arabic,Buffer.from('</main></body></html>')]);
 const {read,capture}=warc({body,contentType:'text/html',extraHeader:Buffer.concat([Buffer.from('X-Note: caf'),Buffer.from([0xE9]),Buffer.from('\r\n')])});
 const x=await extractWarc(read,capture,2000);assert.equal(x.content,'مرحبا');
 const plain=warc({body:Buffer.from('<html><body><main>caf\xe9</main></body></html>','latin1'),contentType:'text/html; charset=iso-8859-1'});
 assert.equal((await extractWarc(plain.read,plain.capture,2000)).content,'café');
});

// 6. SURT canonical keys
test('SURT crawl keys strip trailing host dots and decode escapes SURT leaves raw',()=>{
 assert.equal(crawlKey('https://www.Example.com./a"b{c}<d>`e%20f%C3%A9?b=2&a=\'x\''),'com,example)/a"b{c}<d>`e%20f%c3%a9?a=\'x\'&b=2');
 assert.equal(crawlKey('https://example.com./'),'com,example)/');
 assert.equal(crawlKey('https://example.com/a%23b%25c'),'com,example)/a%23b%25c');
});
test('direct CDXJ does not claim the canonical key is exhausted when nothing matched',async()=>{
 const collection='CC-MAIN-2026-47';
 const block=gzipSync('com,example)/ 20261101000000 {"url":"https://example.com/","status":"200","filename":"crawl-data/'+collection+'/x.warc.gz","offset":"1","length":"2"}\n');
 const line=key=>key+' 20261101000000\tcdx-00000.gz\t0\t'+block.length+'\t1\n';
 const cluster=Buffer.from(line('aaa)/')+line('com,example)/')+line('zzz)/'));
 const read=async(url,opts)=>{const data=url.includes('cluster.idx')?cluster:block,m=/^bytes=(\d+)-(\d+)$/.exec(opts.headers.Range),s=+m[1],e=Math.min(+m[2],data.length-1);return {status:206,body:data.subarray(s,e+1),headers:new Headers({'content-range':'bytes '+s+'-'+e+'/'+data.length})};};
 const x=await commonCrawlDirect(read,'https://example.com/missing',collection,5);
 assert.equal(x.results.length,0);assert.equal(x.coverage.canonical_key_exhausted,false);
});

// 7. Wayback availability normalization
test('Wayback availability preserves numbered www subdomains as distinct hosts',async()=>{
 const snap=original=>async()=>text(JSON.stringify({archived_snapshots:{closest:{available:true,status:'200',timestamp:'20261129042707',url:'https://web.archive.org/web/20261129042707/'+original}}}));
 for(const [original,target] of [['https://www2.example.com/page','https://example.com/page'],['https://example.com/page','https://www2.example.com/page'],['https://www2.example.com/page','https://www3.example.com/page']]){
  await assert.rejects(waybackAvailable(snap(original),target),{code:'INVALID_RESPONSE',message:'Availability capture does not match requested URL.'});
 }
 const exact=await waybackAvailable(snap('https://www2.example.com/page'),'https://www2.example.com/page');
 assert.equal(exact.length,1);assert.equal(exact[0].url,'https://www2.example.com/page');
});

test('Wayback availability tolerates Wayback URL normalization and treats non-200 snapshots as no capture',async()=>{
 const snap=(original,status='200')=>async()=>text(JSON.stringify({archived_snapshots:{closest:{available:true,status,timestamp:'20261129042707',url:'http://web.archive.org/web/20261129042707/'+original}}}));
 const x=await waybackAvailable(snap('http://example.com/page/?b=2&a=1'),'https://www.example.com/page?a=1&b=2');
 assert.equal(x.length,1);assert.equal(x[0].archive_url,'https://web.archive.org/web/20261129042707/http://example.com/page/?b=2&a=1');
 assert.deepEqual(await waybackAvailable(snap('https://example.com/','302'),'https://example.com/'),[]);
 assert.deepEqual(await waybackAvailable(async()=>text(JSON.stringify({archived_snapshots:{closest:{available:false}}})),'https://example.com/'),[]);
 await assert.rejects(waybackAvailable(snap('https://example.com/other'),'https://example.com/page'),{code:'INVALID_RESPONSE'});
});

// 9/13. Tavily date validation and extract chunking
test('Tavily rejects rolled-over calendar dates and sends chunks_per_source only with a query',async()=>{
 const env={TAVILY_API_KEY:'fixture'},bodies=[];
 await mock(async(url,init)=>{bodies.push(JSON.parse(init.body));return j({results:[]});},async()=>{
  await assert.rejects(tavilySearch(env,{query:'x',start_date:'2026-02-31'}),/Invalid date/);
  await assert.rejects(tavilySearch(env,{query:'x',end_date:'2026-13-01'}),/Invalid date/);
  await assert.rejects(tavilyExtract(env,{urls:["https://example.com/"],chunks_per_source:0}),/chunks_per_source/);
  await assert.rejects(tavilyExtract(env,{urls:["https://example.com/"],chunks_per_source:6,query:"pricing"}),/chunks_per_source/);
  assert.equal(bodies.length,0);
  await tavilySearch(env,{query:'x',start_date:'2024-02-29'});assert.equal(bodies[0].start_date,'2024-02-29');
  await tavilyExtract(env,{urls:['https://example.com/'],chunks_per_source:3});assert.equal('chunks_per_source' in bodies[1],false);
  await tavilyExtract(env,{urls:['https://example.com/'],query:'pricing',chunks_per_source:3});assert.equal(bodies[2].chunks_per_source,3);
 });
});

// 12. Jina all-items failure
test('Jina search reports a typed failure when every returned item is invalid',async()=>{
 const env={JINA_API_KEY:'fixture'};
 await assert.rejects(jinaSearch(env,{query:'x'},async()=>j({code:200,data:[{url:'https://example.com/'},{title:'no url'}]})),{code:'JINA_INVALID_RESPONSE'});
 const empty=await jinaSearch(env,{query:'x'},async()=>j({code:200,data:[]}));assert.deepEqual(empty.results,[]);
});

// 14. GitHub typed failures
test('GitHub search throws typed failures with status and Retry-After, and guards JSON',async()=>{
 const reset=String(Math.floor(Date.now()/1000)+60);
 await mock(async()=>new Response('{"message":"API rate limit exceeded"}',{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':reset}}),async()=>{
  await assert.rejects(githubSearch({},{query:'cloudflare'}),e=>e.code==='UPSTREAM_HTTP'&&e.status===403&&+e.retryAfter>50&&+e.retryAfter<=61);
 });
 await mock(async()=>new Response('slow',{status:429,headers:{'retry-after':'30'}}),async()=>{await assert.rejects(githubSearch({},{query:'cloudflare'}),e=>e.status===429&&e.retryAfter==='30');});
 await mock(async()=>new Response('<html>oops</html>',{status:200}),async()=>{await assert.rejects(githubSearch({},{query:'cloudflare'}),{code:'INVALID_RESPONSE'});});
});
