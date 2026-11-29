import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import worker from '../src/providers/gdelt-data-worker.js';
import {gdeltNews} from '../src/providers/specialized.js';
const prefix='https://data.gdeltproject.org/gdeltv3/gal/';
async function mock(fetcher,fn){const old=globalThis.fetch;globalThis.fetch=fetcher;try{await fn();}finally{globalThis.fetch=old;}}
test('GAL transport is private dataset-only, forwards bytes and rate-limit header, rejects arbitrary URLs',async()=>{
 const stamp='20261129174700',url=prefix+stamp+'.gal.json.gz';let calls=0;
 await mock(async (target,init)=>{calls++;assert.equal(target,url);assert.equal(init.cache,'no-store');assert.equal(init.redirect,'manual');return calls===1?new Response(Uint8Array.from([31,139,8,0]),{headers:{'content-length':'4'}}):new Response('throttled',{status:429,headers:{'retry-after':'120'}})},async()=>{
  assert.equal((await worker.fetch(new Request('https://example.com/'))).status,400);
  assert.equal((await worker.fetch(new Request(prefix+'feed.rss'))).status,400);
  assert.equal((await worker.fetch(new Request(url,{method:'POST'}))).status,400);
  const first=await worker.fetch(new Request(url+'?mcp_dataset=gal'));assert.equal(first.status,200);assert.deepEqual([...new Uint8Array(await first.arrayBuffer())],[31,139,8,0]);
  const second=await worker.fetch(new Request(url));assert.equal(second.status,429);assert.equal(second.headers.get('retry-after'),'120');assert.equal(calls,2);
 });
});
test('GDELT news uses private service binding only for GAL minute files, never DOC or RSS',async()=>{
 const stamp=new Date(Date.now()-60000);stamp.setUTCSeconds(0,0);let serviceCalls=0,doc=0,feed=0;
 const env={GDELT_DATA:{async fetch(req){serviceCalls++;assert.match(new URL(req.url).pathname,/\.gal\.json\.gz$/);return new Response(gzipSync(JSON.stringify({url:'https://example.com/sports',title:'Football report',lang:'en'})+'\n'));}}};
 await mock(async url=>{const u=new URL(url);if(u.hostname==='api.gdeltproject.org'){doc++;return new Response(null,{status:429});}assert.equal(u.pathname,'/gdeltv3/gal/feed.rss');feed++;return new Response('<rss><channel><lastBuildDate>'+stamp.toUTCString()+'</lastBuildDate></channel></rss>');},async()=>{
  const x=await gdeltNews(env,{query:'football',language:'english',limit:1,timespan:'1h'});assert.equal(x.results[0].language,'en');assert.equal(x.coverage.mode,'gal_metadata');assert.equal(serviceCalls,1);assert.equal(doc,1);assert.equal(feed,1);
 });
});
