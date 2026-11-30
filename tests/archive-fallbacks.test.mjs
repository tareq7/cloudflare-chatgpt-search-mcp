import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {archiveSearch,gdeltNews} from '../src/providers/specialized.js';
import {httpText} from '../src/core/http.js';
const j=(value,status=200,headers={})=>Response.json(value,{status,headers});
async function mock(fetcher,fn){const old=globalThis.fetch;globalThis.fetch=fetcher;try{await fn();}finally{globalThis.fetch=old;}}
const collection='CC-MAIN-2026-47',target='https://example.com/';
const row={url:target,status:'200',digest:'ABC',filename:'crawl-data/'+collection+'/segments/fixture/warc/fixture.warc.gz',offset:'10',length:'20'};
const gzip=gzipSync('com,example)/ 20261101000000 '+JSON.stringify(row)+'\ncom,example)/other 20261101000000 '+JSON.stringify({...row,url:'https://example.com/other'})+'\n');
const line=(key,file='cdx-00000.gz',offset=0,length=gzip.length)=>key+' 20261101000000\t'+file+'\t'+offset+'\t'+length+'\t1\n';
const cluster=Buffer.from(Array.from({length:12000},(_,i)=>line('aaa,'+String(i).padStart(6,'0')+')/')).join('')+line('com,exampld)/')+line('com,example)/')+line('com,example)/other')+Array.from({length:12000},(_,i)=>line('zzz,'+String(i).padStart(6,'0')+')/')).join(''));
function partial(data,init){const m=/^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range'));assert.ok(m);const start=+m[1],end=Math.min(+m[2],data.length-1);assert.ok(start<=end);return new Response(data.subarray(start,end+1),{status:206,headers:{'content-range':'bytes '+start+'-'+end+'/'+data.length,'content-length':String(end-start+1)}});}
test('Wayback falls back to validated nearest snapshot after CDX 400, preserves degraded coverage',async()=>mock(async url=>{
 const u=new URL(url);if(u.hostname==='web.archive.org')return j({},400);
 assert.equal(u.hostname,'archive.org');assert.equal(u.searchParams.get('url'),target);
 return j({archived_snapshots:{closest:{available:true,status:'200',timestamp:'20261129042707',url:'http://web.archive.org/web/20261129042707/'+target}}});
},async()=>{const x=await archiveSearch({},{url:target,provider:'wayback'});assert.equal(x.results[0].archive_url,'https://web.archive.org/web/20261129042707/'+target);assert.equal(x.coverage.wayback.mode,'availability');assert.equal(x.errors[0].http_status,400);assert.equal(x.partial,true);}));
test('Wayback does not switch host to circumvent an active API rate limit',async()=>{let calls=0;await mock(async url=>{calls++;assert.equal(new URL(url).hostname,'web.archive.org');return j({},429,{'retry-after':'900'});},async()=>{const x=await archiveSearch({},{url:target,provider:'wayback'});assert.equal(x.results.length,0);assert.equal(x.errors[0].retry_after,'900');assert.equal(calls,1);});});
test('Wayback rejects malicious or mismatched replay URLs',async()=>mock(async url=>new URL(url).hostname==='web.archive.org'?j({},400):j({archived_snapshots:{closest:{available:true,status:'200',timestamp:'20261129042707',url:'https://web.archive.org/web/20261129042707/https://different.example.com/'}}}),async()=>{const x=await archiveSearch({},{url:target,provider:'wayback'});assert.equal(x.results.length,0);assert.equal(x.errors.at(-1).code,'INVALID_RESPONSE');}));
test('Common Crawl recovers from unavailable catalog via official listing and performs bounded ranged CDXJ search',async()=>{let ranges=0;await mock(async(url,init)=>{
 const u=new URL(url);if(u.hostname==='index.commoncrawl.org')return j({},521);
 assert.equal(u.hostname,'data.commoncrawl.org');if(u.pathname.endsWith('index.html'))return new Response('<a>CC-MAIN-2026-43</a><a>CC-MAIN-2026-47</a>');
 if(u.pathname.endsWith('cluster.idx')){ranges++;return partial(cluster,init);}
 assert.equal(u.pathname.split('/').at(-1),'cdx-00000.gz');return partial(gzip,init);
},async()=>{const x=await archiveSearch({},{url:target,provider:'common_crawl',limit:2});assert.equal(x.results.length,1);assert.equal(x.results[0].url,target);assert.equal(x.results[0].collection,collection);assert.equal(x.results[0].warc_file,row.filename);assert.equal(x.coverage.common_crawl.mode,'direct_cdxj');assert.equal(x.partial,true);assert.ok(ranges>1&&ranges<=13);});});
test('Common Crawl rejects incorrect byte ranges and does not fabricate captures',async()=>mock(async url=>new URL(url).hostname==='index.commoncrawl.org'?j({},521):new Response(cluster.subarray(0,1024),{status:206,headers:{'content-range':'bytes 1-1024/10000'}}),async()=>{const x=await archiveSearch({},{url:target,provider:'common_crawl',collection});assert.equal(x.results.length,0);assert.equal(x.errors.at(-1).code,'INVALID_RESPONSE');}));
test('GDELT recovers from 429 via official GAL files, uses feed timestamp, language and metadata search, exposes limited coverage',async()=>{const stamp=new Date(Date.now()-15*60000);stamp.setUTCSeconds(0,0);let doc=0,gal=0;
 await mock(async url=>{const u=new URL(url);if(u.pathname.startsWith('/gdeltv5/'))return j({},404);if(u.hostname==='api.gdeltproject.org'){doc++;return j({},429,{'retry-after':'120'});}
 if(u.pathname.endsWith('feed.rss')){assert.equal(u.hostname,'data.gdeltproject.org');return new Response('<rss><channel><lastBuildDate>'+stamp.toUTCString()+'</lastBuildDate></channel></rss>');}
 gal++;assert.equal(u.hostname,'storage.googleapis.com');assert.ok(u.pathname.startsWith('/data.gdeltproject.org/gdeltv3/gal/'));assert.ok(u.pathname.includes(stamp.toISOString().replace(/[-:T]/g,'').slice(0,12)+'00'));
 const rows=[{url:'https://example.com/climate',title:'Climate change report',desc:'New report',lang:'en',date:'2026-11-29T00:00:00Z'},{url:'https://example.com/no',title:'Climate change report',lang:'fr'},{url:'https://example.com/unrelated',title:'Unrelated report',lang:'en'}];
 return new Response(gzipSync(rows.map(JSON.stringify).join('\n')));
 },async()=>{const x=await gdeltNews({},{query:'climate change',language:'english',timespan:'7d',limit:1});assert.equal(doc,1);assert.equal(gal,1);assert.equal(x.results.length,1);assert.equal(x.results[0].url,'https://example.com/climate');assert.equal(x.results[0].seen_at,stamp.toISOString());assert.equal(x.results[0].source_country,null);assert.equal(x.coverage.mode,'gal_metadata');assert.equal(x.errors[0].retry_after,'120');assert.equal(x.partial,true);assert.equal(x.coverage.complete,false);});});
test('GDELT refuses to reinterpret advanced DOC query operators when DOC is unavailable',async()=>{let calls=0;await mock(async()=>{calls++;return j({},429);},async()=>{const x=await gdeltNews({},{query:'domain:example.com OR climate'});assert.equal(x.partial,true);assert.equal(x.errors.at(-1).code,'FALLBACK_UNSUPPORTED_QUERY');assert.equal(calls,1);});});
test('Binary HTTP transport preserves exact bytes, enforces bounds and does not send private option to fetch',async()=>mock(async(_url,init)=>{assert.equal(init.binary,undefined);return new Response(Uint8Array.from([0,31,139,255]));},async()=>{const r=await httpText('https://example.com/',{binary:true,maxBytes:4});assert.deepEqual([...r.body],[0,31,139,255]);await assert.rejects(httpText('https://example.com/',{binary:true,maxBytes:3}),e=>e.code==='RESPONSE_TOO_LARGE');}));

test('GDELT uses official RSS title matches immediately when DOC is unavailable and no language filter is requested',async()=>{
 const seen=new Date(Date.now()-60000);seen.setUTCSeconds(0,0);let rawRequests=0;
 await mock(async url=>{const u=new URL(url);if(u.pathname.startsWith('/gdeltv5/'))return j({},404);if(u.hostname==='api.gdeltproject.org')return j({},429);if(u.pathname.endsWith('feed.rss'))return new Response('<rss><channel><lastBuildDate>'+seen.toUTCString()+'</lastBuildDate><item><title>Football &amp; sport</title><link>https://example.com/football?a=1&amp;b=2</link><pubDate>'+seen.toUTCString()+'</pubDate></item></channel></rss>');rawRequests++;return j({},404);},async()=>{
 const x=await gdeltNews({},{query:'football',timespan:'1h',limit:1});assert.equal(x.results.length,1);assert.equal(x.results[0].title,'Football & sport');assert.equal(x.results[0].url,'https://example.com/football?a=1&b=2');assert.equal(x.results[0].language,null);assert.equal(x.coverage.mode,'gal_rss');assert.equal(x.partial,true);assert.equal(rawRequests,0);
 });
});
test('Common Crawl retries a wrongly cached entire-object response with an explicit byte-range cache key',async()=>{
 let rangeRetry=0;await mock(async(url,init)=>{const u=new URL(url);if(u.hostname==='index.commoncrawl.org')return j({},521);
 if(u.pathname.endsWith('cluster.idx')){if(!u.searchParams.has('mcp_range'))return new Response(null,{status:200,headers:{'content-length':'99999999'}});rangeRetry++;assert.equal(new Headers(init.headers).get('accept-encoding'),'identity');assert.equal(init.cache,'no-store');return partial(cluster,init);}
 return partial(gzip,init);
 },async()=>{const x=await archiveSearch({},{url:target,provider:'common_crawl',collection,limit:1});assert.equal(x.results.length,1);assert.ok(rangeRetry>0);});
});

test('Wayback accepts primary default CDX header ordering and validates capture status',async()=>mock(async (url,init)=>{assert.match(new Headers(init.headers).get('accept'),/application\/json/);
 const u=new URL(url);assert.equal(u.hostname,'web.archive.org');assert.equal(u.searchParams.get('url'),'example.com/');assert.equal(u.searchParams.get('filter'),'statuscode:200');assert.equal(u.searchParams.has('fl'),false);
 return j([['urlkey','timestamp','original','mimetype','statuscode','digest','length'],['com,example)/','20260101000000','http://example.com:80/','text/html','200','ABC','10'],['com,example)/','20260102000000','https://example.com/','text/html','200','DEF','20']]);
},async()=>{const x=await archiveSearch({},{url:'https://example.com/',provider:'wayback',limit:2});assert.equal(x.results.length,2);assert.equal(x.coverage.wayback.mode,'cdx');assert.equal(x.partial,false);assert.equal(x.results[0].status,'200');assert.equal(x.results[0].mime,'text/html');assert.equal(x.results[0].digest,'ABC');}));
