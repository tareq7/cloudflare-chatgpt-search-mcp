import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {commonCrawlSearch,extractWarc,boundArchiveResult} from '../src/providers/common-crawl.js';

const first='CC-MAIN-2026-47',second='CC-MAIN-2026-43',target='https://example.com/';
const row=(id,collection=first,extra={})=>({url:target,status:'200',timestamp:'202611'+String(id).padStart(2,'0')+'000000',filename:'crawl-data/'+collection+'/segments/123/warc/page.warc.gz',offset:String(id*100),length:'50',digest:'ABC',...extra});
const response=text=>({status:200,text,headers:new Headers()});
function api(pages,requests=[]){
 return async(url,options={})=>{
  const u=new URL(url);requests.push({url:u,options});
  if(u.pathname==='/collinfo.json')return response(JSON.stringify([{id:first},{id:second}]));
  assert.equal(u.hostname,'index.commoncrawl.org');
  const collection=u.pathname.slice(1,-6),rows=pages[collection]||[];
  assert.equal(u.searchParams.get('pageSize'),'1');
  assert.equal(u.searchParams.has('limit'),false);
  if(u.searchParams.get('showNumPages')==='true')return response(JSON.stringify({pages:rows.length,pageSize:1}));
  return response((rows[Number(u.searchParams.get('page'))]||[]).map(JSON.stringify).join('\n'));
 };
}
test('Common Crawl iterates pages and collections with block pagination',async()=>{
 const requests=[],read=api({[first]:[[row(1)],[row(2)]],[second]:[[row(3,second)]]},requests);
 const x=await commonCrawlSearch(read,target,{collections:[first,second],limit:10,max_pages:4});
 assert.equal(x.results.length,3);assert.deepEqual(x.results.map(r=>r.capture_at),[1,2,3].map(i=>row(i).timestamp));
 assert.equal(x.coverage.complete,true);assert.equal(x.coverage.next_cursor,null);assert.equal(x.coverage.pages_read,3);
 assert.deepEqual(requests.filter(r=>r.url.searchParams.has('page')).map(r=>r.url.searchParams.get('page')),['0','1','0']);
});
test('Common Crawl resumes inside a page without silently skipping its tail',async()=>{
 const read=api({[first]:[[row(1),row(2),row(3)],[row(4)]]});
 const a=await commonCrawlSearch(read,target,{collection:first,limit:2});
 assert.equal(a.coverage.next_cursor.page,0);assert.equal(a.coverage.next_cursor.row_offset,2);
 const b=await commonCrawlSearch(read,target,{cursor:a.coverage.next_cursor,limit:2});
 assert.deepEqual(b.results.map(r=>r.capture_at),[row(3).timestamp,row(4).timestamp]);
 assert.equal(b.coverage.complete,true);assert.equal(b.coverage.next_cursor,null);
});
test('Common Crawl page budget returns a usable continuation across collections',async()=>{
 const read=api({[first]:[[row(1)]],[second]:[[row(2,second)]]});
 const a=await commonCrawlSearch(read,target,{collections:[first,second],limit:10,max_pages:1});
 assert.equal(a.results.length,1);assert.equal(a.coverage.complete,false);assert.equal(a.coverage.next_cursor.collection_index,1);
 const b=await commonCrawlSearch(read,target,{cursor:a.coverage.next_cursor,limit:10,max_pages:1});
 assert.equal(b.results.length,1);assert.equal(b.results[0].collection,second);assert.equal(b.coverage.complete,true);
});
test('Common Crawl default selection spans available catalog collections',async()=>{
 const x=await commonCrawlSearch(api({[first]:[],[second]:[]}),target,{});
 assert.deepEqual(x.coverage.collections,[first,second]);assert.equal(x.coverage.complete,true);
});
test('Common Crawl rejects cursor target and page size mismatches',async()=>{
 const read=api({[first]:[[row(1),row(2)]]}),a=await commonCrawlSearch(read,target,{collection:first,limit:1});
 await assert.rejects(commonCrawlSearch(read,'https://example.com/other',{cursor:a.coverage.next_cursor}),e=>e.code==='INVALID_CURSOR');
 await assert.rejects(commonCrawlSearch(read,target,{cursor:a.coverage.next_cursor,page_size:2}),e=>e.code==='INVALID_CURSOR');
});
test('Common Crawl does not use direct data fallback to evade rate limits',async()=>{
 let calls=0;
 const x=await commonCrawlSearch(async()=>{calls++;throw Object.assign(new Error('limit'),{status:429,code:'UPSTREAM_HTTP',retryAfter:'60'});},target,{collection:first});
 assert.equal(calls,1);assert.equal(x.results.length,0);assert.equal(x.coverage.complete,false);assert.equal(x.errors[0].http_status,429);
 assert.equal(x.coverage.next_cursor.page,0);
});
test('Common Crawl filters unrelated captures, unsafe references and invalid offsets',async()=>{
 const read=api({[first]:[[row(1),row(2,first,{url:'https://other.example.com/'}),row(3,first,{offset:'-1'}),row(4,first,{filename:'crawl-data/'+first+'/../evil.warc.gz'}),row(5,first,{status:'404'})]]});
 const x=await commonCrawlSearch(read,target,{collection:first});assert.equal(x.results.length,1);assert.equal(x.results[0].capture_at,row(1).timestamp);
});
test('Common Crawl retains cursor rather than claiming a failed page is exhausted',async()=>{
 const read=api({[first]:[[row(1)],[row(2)]]});
 const x=await commonCrawlSearch(async(url,opts)=>new URL(url).searchParams.get('page')==='1'?Promise.reject(Object.assign(new Error('timeout'),{code:'DEADLINE_EXCEEDED'})):read(url,opts),target,{collection:first});
 assert.equal(x.results.length,1);assert.equal(x.coverage.next_cursor.page,1);assert.equal(x.coverage.complete,false);
});

function archived({html='<html><head><title>Archived page</title></head><body><main>Actual historical page content.</main><script>ignored()</script></body></html>',mime='text/html; charset=utf-8',httpHeaders={},warcHeaders={},httpStatus='HTTP/1.1 200 OK',rawBody,outerBytes}={}){
 const body=rawBody||Buffer.from(html);
 const h={'Content-Type':mime,'Content-Length':String(body.length),...httpHeaders};
 for(const [key,value] of Object.entries(h))if(value==null)delete h[key];
 const http=Buffer.concat([Buffer.from(httpStatus+'\r\n'+Object.entries(h).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n'),body]);
 const w={'WARC-Type':'response','WARC-Target-URI':target,'WARC-Date':'2026-11-01T00:00:00Z','Content-Type':'application/http; msgtype=response','Content-Length':String(http.length),...warcHeaders};
 const bytes=outerBytes||gzipSync(Buffer.concat([Buffer.from('WARC/1.0\r\n'+Object.entries(w).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n'),http,Buffer.from('\r\n\r\n')]));
 const capture={url:target,collection:first,warc_file:'crawl-data/'+first+'/segments/123/warc/page.warc.gz',offset:'500',length:String(bytes.length),capture_at:'20261101000000'};
 const read=async(url,opts)=>{
  const u=new URL(url);assert.equal(u.hostname,'data.commoncrawl.org');assert.equal(opts.pinnedOrigin,'https://data.commoncrawl.org');
  assert.equal(opts.binary,true);assert.equal(opts.headers.Range,'bytes=500-'+(499+bytes.length));assert.equal(opts.maxBytes,bytes.length);
  return {status:206,body:bytes,headers:new Headers({'content-range':'bytes 500-'+(499+bytes.length)+'/'+(1000+bytes.length)})};
 };
 return {read,capture,bytes};
}
test('WARC extraction retrieves and strips actual historical HTML with provenance',async()=>{
 const {read,capture}=archived(),x=await extractWarc(read,capture);
 assert.equal(x.url,target);assert.equal(x.title,'Archived page');assert.equal(x.content,'Actual historical page content.');assert.equal(x.extraction,'warc');assert.equal(x.digest_verified,false);
 assert.equal(x.capture_at,'20261101000000');assert.equal(x.truncated,false);assert.equal(x.warc_date,'2026-11-01T00:00:00Z');
});
test('WARC extraction supports plain text and explicitly marks output truncation',async()=>{
 const {read,capture}=archived({html:'x'.repeat(2000),mime:'text/plain'}),x=await extractWarc(read,capture,1000);
 assert.equal(x.content.length,1000);assert.equal(x.truncated,true);
});
test('WARC extraction validates target identity before returning content',async()=>{
 const {read,capture}=archived({warcHeaders:{'WARC-Target-URI':'https://different.example.com/'}});
 await assert.rejects(extractWarc(read,capture),e=>e.code==='WARC_TARGET_MISMATCH');
});
test('WARC extraction rejects whole-object and wrong byte-range responses',async()=>{
 const {read,capture}=archived();
 await assert.rejects(extractWarc(async(url,opts)=>({...await read(url,opts),status:200}),capture),e=>e.code==='INVALID_RANGE');
 await assert.rejects(extractWarc(async(url,opts)=>({...await read(url,opts),headers:new Headers({'content-range':'bytes 0-1/2'})}),capture),e=>e.code==='INVALID_RANGE');
});
test('WARC extraction rejects invalid reference, unsafe bounds, status and binary MIME',async()=>{
 const a=archived();
 await assert.rejects(extractWarc(a.read,{...a.capture,warc_file:'../secret'}),e=>e.code==='INVALID_WARC_REFERENCE');
 await assert.rejects(extractWarc(a.read,{...a.capture,length:'99999999'}),e=>e.code==='INVALID_ARGUMENT');
 for(const options of [{httpStatus:'HTTP/1.1 404 Missing'},{mime:'application/pdf'}]){
  const b=archived(options);await assert.rejects(extractWarc(b.read,b.capture),e=>['UNSUPPORTED_HTTP_STATUS','UNSUPPORTED_CONTENT_TYPE'].includes(e.code));
 }
});
test('WARC extraction validates record and HTTP body lengths',async()=>{
 for(const options of [{warcHeaders:{'Content-Length':'999999'}},{httpHeaders:{'Content-Length':'1'}}]){
  const {read,capture}=archived(options);await assert.rejects(extractWarc(read,capture),e=>e.code==='INVALID_WARC');
 }
});
test('WARC extraction supports chunked archived responses',async()=>{
 const {read,capture}=archived({mime:'text/plain',rawBody:Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n'),httpHeaders:{'Transfer-Encoding':'chunked','Content-Length':null}});
 assert.equal((await extractWarc(read,capture)).content,'hello world');
});
test('WARC extraction refuses ambiguous transfer lengths and unsupported encoding',async()=>{
 for(const options of [{httpHeaders:{'Transfer-Encoding':'chunked'}},{httpHeaders:{'Content-Encoding':'br'}}]){
  const {read,capture}=archived(options);await assert.rejects(extractWarc(read,capture),e=>e.code==='UNSUPPORTED_ENCODING');
 }
});
test('WARC extraction supports inner gzip while respecting decompression bounds',async()=>{
 const {read,capture}=archived({mime:'text/plain',rawBody:gzipSync(Buffer.from('hello gzip')),httpHeaders:{'Content-Encoding':'gzip'}});
 assert.equal((await extractWarc(read,capture)).content,'hello gzip');
 const huge=archived({mime:'text/plain',rawBody:gzipSync(Buffer.alloc(9*1024*1024,120)),httpHeaders:{'Content-Encoding':'gzip'}});
 await assert.rejects(extractWarc(huge.read,huge.capture),e=>e.code==='RESPONSE_TOO_LARGE');
});
test('WARC extraction refuses invalid gzip and outer decompression bombs',async()=>{
 const a=archived({outerBytes:Buffer.from([31,139,0,1,2])});
 await assert.rejects(extractWarc(a.read,a.capture),e=>e.code==='INVALID_WARC');
 const b=archived({outerBytes:gzipSync(Buffer.alloc(13*1024*1024,120))});
 await assert.rejects(extractWarc(b.read,b.capture),e=>e.code==='RESPONSE_TOO_LARGE');
});

test('WARC extraction permits repeated non-framing HTTP headers but rejects duplicated lengths',async()=>{
 const a=archived({httpHeaders:{'Set-Cookie':'a=1\r\nSet-Cookie: b=2','Vary':'Accept-Encoding\r\nVary: Accept-Language'}});
 assert.equal((await extractWarc(a.read,a.capture)).content,'Actual historical page content.');
 const b=archived({httpHeaders:{'X-Fixture':'ok\r\nContent-Length: 1'}});
 await assert.rejects(extractWarc(b.read,b.capture),e=>e.code==='INVALID_WARC');
});

test('Common Crawl preserves large capture metadata while extraction rejects oversized downloads',async()=>{
 const length=String(5*1024*1024);
 const x=await commonCrawlSearch(api({[first]:[[row(1,first,{length})]]}),target,{collection:first});
 assert.equal(x.results.length,1);assert.equal(x.results[0].length,length);assert.equal(x.coverage.complete,true);
 let called=false;
 await assert.rejects(extractWarc(async()=>{called=true;throw new Error('must not fetch');},x.results[0]),e=>['RESPONSE_TOO_LARGE','INVALID_ARGUMENT'].includes(e.code));
 assert.equal(called,false);
});

test('WARC extraction reports archive-level truncation even when output fits max_chars',async()=>{
 const {read,capture}=archived({warcHeaders:{'WARC-Truncated':'length'}});
 const x=await extractWarc(read,capture);
 assert.equal(x.truncated,true);assert.equal(x.warc_truncated,'length');assert.equal(x.content,'Actual historical page content.');
});
// A malformed row is recorded and skipped; a cursor parked on it would stall continuation forever.
test('Common Crawl skips and records a malformed row instead of stalling the cursor',async()=>{
 const read=api({[first]:[[row(1),row(2),row(3)]]});
 const broken=async(url,options)=>{
  const response=await read(url,options);
  if(new URL(url).searchParams.has('page'))response.text=[JSON.stringify(row(1)),'{bad json',JSON.stringify(row(3))].join('\n');
  return response;
 };
 const a=await commonCrawlSearch(broken,target,{collection:first});
 assert.deepEqual(a.results.map(r=>r.capture_at),[row(1).timestamp,row(3).timestamp]);
 assert.equal(a.errors[0].code,'INVALID_RESPONSE');assert.equal(a.errors[0].row_offset,1);assert.equal(a.errors[0].malformed_rows,1);
 assert.equal(a.coverage.next_cursor,null);assert.equal(a.coverage.complete,false);
});
test('Archive output byte budget safely shortens two CJK pages and flags partial text',()=>{
 const original={target,results:[1,2].map(i=>({url:target+'?id='+i,page:{url:target+'?id='+i,content:'漢字'.repeat(6000),truncated:false}})),errors:[],partial:false,coverage:{common_crawl:{complete:true}}};
 const x=boundArchiveResult(original),bytes=new TextEncoder().encode(JSON.stringify(x)).byteLength;
 assert.ok(bytes<=50000);assert.equal(x.results.length,2);assert.equal(x.response_truncated,true);assert.equal(x.partial,true);
 assert.ok(x.results.every(r=>r.page.truncated&&r.page.response_truncated&&r.page.content.length>0));
 assert.equal(original.partial,false);assert.equal(original.results[0].page.content.length,12000);
 const envelope={content:[{type:'text',text:JSON.stringify(x)}],structuredContent:x};
 assert.ok(new TextEncoder().encode(JSON.stringify(envelope)).byteLength<131072);
});
test('Archive byte budget preserves valid surrogate pairs and bounds metadata-only oversized records',()=>{
 const x=boundArchiveResult({results:[{page:{content:'😀'.repeat(20000)}}]},1024);
 assert.ok(new TextEncoder().encode(JSON.stringify(x)).byteLength<=1024);
 assert.ok(!/[\uD800-\uDBFF]$/.test(x.results[0].page.content));
 const y=boundArchiveResult({target,results:[{url:target,digest:'Z'.repeat(60000)}],coverage:{common_crawl:{complete:true,next_cursor:{target,collections:[first],collection_index:0,page:1,row_offset:0,page_size:1}}}},1024);
 assert.ok(new TextEncoder().encode(JSON.stringify(y)).byteLength<=1024);assert.equal(y.partial,true);assert.equal(y.response_truncated,true);assert.equal(y.response_omitted_results,1);assert.equal(y.coverage.common_crawl.next_cursor.page,1);
});
test('Archive byte budget bounds excessive metadata even when results are empty',()=>{
 const x=boundArchiveResult({target,results:[],coverage:{huge:'x'.repeat(100000)},note:'x'.repeat(100000)},1024);
 assert.ok(new TextEncoder().encode(JSON.stringify(x)).byteLength<=1024);assert.equal(x.partial,true);assert.equal(x.response_truncated,true);
});

test('Common Crawl rejects ambiguous single and multiple collection inputs before requests',async()=>{
 let called=false;
 await assert.rejects(commonCrawlSearch(async()=>{called=true;},target,{collection:first,collections:[first,second]}),e=>e.code==='INVALID_ARGUMENT');
 assert.equal(called,false);
});
test('Common Crawl single collection cannot narrow a multi-collection cursor implicitly',async()=>{
 const cursor={target,collections:[first,second],collection_index:0,page:0,row_offset:0,page_size:1};
 let called=false;
 await assert.rejects(commonCrawlSearch(async()=>{called=true;},target,{collection:first,cursor}),e=>e.code==='INVALID_CURSOR');
 assert.equal(called,false);
});
test('Common Crawl rejects a cursor row beyond the returned page instead of repeating it',async()=>{
 const cursor={target,collections:[first],collection_index:0,page:0,row_offset:2,page_size:1};
 await assert.rejects(commonCrawlSearch(api({[first]:[[row(1)]]}),target,{cursor}),e=>e.code==='INVALID_CURSOR');
});
test('Common Crawl reports a nonretryable catalog failure only once',async()=>{
 let calls=0;
 const x=await commonCrawlSearch(async()=>{calls++;throw Object.assign(new Error('rate limit'),{code:'UPSTREAM_HTTP',status:429,retryAfter:'30'});},target,{});
 assert.equal(calls,1);assert.equal(x.errors.length,1);assert.equal(x.errors[0].endpoint,'catalog');assert.equal(x.errors[0].http_status,429);
});
