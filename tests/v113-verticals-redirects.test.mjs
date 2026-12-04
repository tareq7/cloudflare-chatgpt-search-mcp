// Regression: site-discovery sitemap/feed/robots redirects are followed manually,
// bounded, and every hop must stay public, same-site and never downgrade protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverSite} from '../src/providers/verticals.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

const redirect=(location,status=301)=>new Response(null,{status,headers:{location}});
const xml=body=>new Response(body,{headers:{'content-type':'application/xml'}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}
const URLSET='<urlset><url><loc>https://www.example.com/docs/a</loc></url></urlset>';

// Records every dispatched request so tests can prove a blocked hop is never fetched.
function recorder(routes){
 const calls=[];
 const fetcher=async(url,init={})=>{
  calls.push({url:String(url),redirect:init.redirect,headers:Object.fromEntries(new Headers(init.headers))});
  const route=routes[String(url)];
  if(!route)throw new Error('Unexpected fetch '+url);
  return route();
 };
 return {calls,fetcher};
}

test('discover_site follows a legitimate same-site sitemap redirect (relative and absolute Location) with manual handling',async()=>{
 const {calls,fetcher}=recorder({
  'https://example.com/sitemap.xml':()=>redirect('https://www.example.com/sitemap.xml'),
  'https://www.example.com/sitemap.xml':()=>redirect('/sitemaps/main.xml',302),
  'https://www.example.com/sitemaps/main.xml':()=>xml(URLSET),
 });
 await mockFetch(fetcher,async()=>{
  const res=await discoverSite({},{url:'https://example.com/sitemap.xml',mode:'sitemap'});
  assert.ok(TOOL_OUTPUT_SCHEMAS.discover_site.safeParse(res).success);
  assert.deepEqual(res.urls,[{url:'https://www.example.com/docs/a',lastmod:null}]);
 });
 assert.deepEqual(calls.map(c=>c.url),['https://example.com/sitemap.xml','https://www.example.com/sitemap.xml','https://www.example.com/sitemaps/main.xml']);
 for(const c of calls){
  assert.equal(c.redirect,'manual','fetch must never follow redirects automatically');
  assert.deepEqual(Object.keys(c.headers).sort(),['accept','user-agent'],'no auth/cookie headers on any hop');
 }
});

test('discover_site follows same-site robots.txt and feed redirects',async()=>{
 const {fetcher}=recorder({
  'https://example.com/robots.txt':()=>redirect('https://www.example.com/robots.txt'),
  'https://www.example.com/robots.txt':()=>new Response('Sitemap: https://www.example.com/sitemap.xml\n'),
  'https://www.example.com/sitemap.xml':()=>xml(URLSET),
  'https://example.com/feed.xml':()=>redirect('https://feeds.example.com/feed.xml',307),
  'https://feeds.example.com/feed.xml':()=>xml('<rss><channel><item><title>Post</title><link>https://example.com/p</link></item></channel></rss>'),
 });
 await mockFetch(fetcher,async()=>{
  const auto=await discoverSite({},{url:'https://example.com/',mode:'auto'});
  assert.deepEqual(auto.errors,[]);
  assert.equal(auto.robots.sitemap_count,1);
  assert.deepEqual(auto.urls,[{url:'https://www.example.com/docs/a',lastmod:null}]);
  const feed=await discoverSite({},{url:'https://example.com/feed.xml',mode:'feed'});
  assert.equal(feed.items.length,1);
 });
});

test('discover_site rejects cross-site sitemap and feed redirects on every hop without fetching the other site',async()=>{
 for(const start of ['http://site-a.example/sitemap.xml','https://site-a.example/sitemap.xml']){
  const {calls,fetcher}=recorder({
   [start]:()=>redirect('https://www.site-a.example/next.xml'),
   'https://www.site-a.example/next.xml':()=>redirect('https://unrelated-third-party.example/sitemap.xml',302),
   'https://unrelated-third-party.example/sitemap.xml':()=>xml(URLSET),
  });
  await mockFetch(fetcher,async()=>{
   await assert.rejects(discoverSite({},{url:start,mode:'sitemap'}),{code:'REDIRECT_DENIED'});
  });
  assert.ok(!calls.some(c=>c.url.includes('unrelated-third-party')),'cross-site hop must never be dispatched: '+start);
 }
 const {calls,fetcher}=recorder({
  'http://site-a.example/feed.xml':()=>redirect('https://unrelated-third-party.example/feed.xml'),
  'https://unrelated-third-party.example/feed.xml':()=>xml('<rss></rss>'),
 });
 await mockFetch(fetcher,async()=>{
  await assert.rejects(discoverSite({},{url:'http://site-a.example/feed.xml',mode:'feed'}),{code:'REDIRECT_DENIED'});
 });
 assert.deepEqual(calls.map(c=>c.url),['http://site-a.example/feed.xml']);
});

test('discover_site rejects redirects to private, loopback, link-local, metadata, non-HTTP and credentialed targets',async()=>{
 const blocked=[
  'http://169.254.169.254/latest/meta-data/',
  'http://127.0.0.1/sitemap.xml',
  'http://10.0.0.5/sitemap.xml',
  'http://localhost/sitemap.xml',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://[::1]/sitemap.xml',
  'file:///etc/passwd',
  'ftp://www.example.com/sitemap.xml',
  'https://user:secret@www.example.com/sitemap.xml',
 ];
 for(const start of ['http://example.com/sitemap.xml','https://example.com/sitemap.xml'])for(const location of blocked){
  const {calls,fetcher}=recorder({[start]:()=>redirect(location,302)});
  await mockFetch(fetcher,async()=>{
   await assert.rejects(discoverSite({},{url:start,mode:'sitemap'}),e=>['URL_BLOCKED','REDIRECT_DENIED'].includes(e.code),location);
  });
  assert.deepEqual(calls.map(c=>c.url),[start],'blocked hop must never be dispatched: '+location);
 }
 // A same-site HTTPS -> HTTP downgrade is not followed either.
 const {calls,fetcher}=recorder({'https://example.com/sitemap.xml':()=>redirect('http://www.example.com/sitemap.xml')});
 await mockFetch(fetcher,async()=>{
  await assert.rejects(discoverSite({},{url:'https://example.com/sitemap.xml',mode:'sitemap'}),{code:'REDIRECT_DENIED'});
 });
 assert.equal(calls.length,1);
});

test('discover_site bounds same-site redirect loops and chains',async()=>{
 const loop=recorder({
  'https://example.com/a.xml':()=>redirect('https://example.com/b.xml'),
  'https://example.com/b.xml':()=>redirect('/a.xml'),
 });
 await mockFetch(loop.fetcher,async()=>{
  await assert.rejects(discoverSite({},{url:'https://example.com/a.xml',mode:'sitemap'}),{code:'TOO_MANY_REDIRECTS'});
 });
 assert.ok(loop.calls.length<=4,'redirect loop must stop after a small bounded number of hops, saw '+loop.calls.length);
 const chain=recorder(Object.fromEntries([0,1,2,3,4,5].map(i=>[`https://example.com/r${i}.xml`,()=>redirect(`/r${i+1}.xml`)])));
 await mockFetch(chain.fetcher,async()=>{
  await assert.rejects(discoverSite({},{url:'https://example.com/r0.xml',mode:'sitemap'}),{code:'TOO_MANY_REDIRECTS'});
 });
 assert.ok(chain.calls.length<=4);
});

