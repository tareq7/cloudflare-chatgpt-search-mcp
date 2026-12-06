import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverSite,wikiLookup,scholarlySearch} from '../src/providers/verticals.js';
import {searchAndVerify} from '../src/research/orchestrate.js';
import {mergeEvidence,webSearch} from '../src/providers/aggregate.js';
import {extractionQuality} from '../src/research/passages.js';
import {initialState,nextAction,addSources} from '../src/research/session.js';
const j=x=>Response.json(x);
async function mockFetch(fetcher,body){const old=globalThis.fetch;globalThis.fetch=fetcher;try{return await body();}finally{globalThis.fetch=old;}}

test('site discovery checks real destination, not embedded origin identity',async()=>{
 for(const destination of ['https://r.jina.ai/https://example.com/sitemap.xml','https://web.archive.org/web/20240101000000/https://example.com/sitemap.xml']){
  const calls=[];await mockFetch(async url=>{calls.push(url);return calls.length===1?new Response(null,{status:302,headers:{location:destination}}):new Response('<urlset></urlset>');},async()=>{
   await assert.rejects(discoverSite({},{url:'https://example.com/sitemap.xml',mode:'sitemap'}),{code:'REDIRECT_DENIED'});
  });assert.equal(calls.length,1);
  const nestedCalls=[];await mockFetch(async url=>{nestedCalls.push(url);return new Response('<sitemapindex><sitemap><loc>'+destination+'</loc></sitemap></sitemapindex>');},async()=>{await discoverSite({},{url:'https://example.com/sitemap.xml',mode:'sitemap'});});assert.equal(nestedCalls.length,1);
 }
});
test('Wikipedia query object lacking pages is malformed',async()=>{
 await mockFetch(async()=>j({batchcomplete:true,query:{}}),async()=>{await assert.rejects(wikiLookup({},{query:'x',include_wikidata:false}),{code:'INVALID_RESPONSE'});});
});
test('scholarly search never conflates distinct known DOIs on a shared URL',async()=>{
 const works=['10.1000/a','10.1000/b','10.1000/b'].map((doi,i)=>({id:'https://openalex.org/W'+i,doi,display_name:'Paper '+i,primary_location:{landing_page_url:'https://journal.example/list'},cited_by_count:i}));
 await mockFetch(async()=>j({meta:{count:3},results:works}),async()=>{const result=await scholarlySearch({},{query:'papers',source:'openalex',limit:3});assert.deepEqual(result.results.map(x=>x.doi),['10.1000/a','10.1000/b']);});
});
test('arXiv sends a bounded year range upstream',async()=>{
 let query;await mockFetch(async url=>{query=new URL(url).searchParams.get('search_query');return new Response('<feed></feed>');},async()=>{await scholarlySearch({},{query:'test',source:'arxiv',year_from:2020,year_to:2024,limit:1});});
 assert.match(query,/submittedDate:\[202001010000 TO 202412312359\]/);
});
test('composite search forwards all advertised search controls',async()=>{
 let got;await searchAndVerify({},{query:'test',jina_country:'FR',content_dedup:false,max_per_domain:1,max_chars_per_result:200},{search:async(_e,a)=>{got=a;return {results:[]};}});
 assert.deepEqual([got.jina_country,got.content_dedup,got.max_per_domain,got.max_chars_per_result],['FR',false,1,200]);
});
test('filetype filters retain unknown suffixes as unverified but reject known mismatches',()=>{
 const results=mergeEvidence([{provider:'jina',query:'report',results:[{url:'https://example.com/download?id=42',title:'report'},{url:'https://example.org/report.html',title:'HTML'},{url:'https://example.net/report.pdf',title:'PDF'}]}],10,3,1000,{filetype:'pdf'});
 assert.deepEqual(results.map(x=>x.url).sort(),['https://example.com/download?id=42','https://example.net/report.pdf']);
 assert.equal(results.find(x=>x.url.includes('/download')).filetype_match,'unknown');
});
test('long query retains whole appended search operators',async()=>{
 let q;await mockFetch(async url=>{q=decodeURIComponent(url);return j({code:200,data:[]});},async()=>{await webSearch({JINA_API_KEY:'mock'},{query:'x'.repeat(500),providers:['jina'],include_domains:['example.com'],exclude_domains:['bad.example.com'],filetype:'pdf'});});
 assert.match(q,/site:example.com -site:bad.example.com filetype:pdf/);
});
test('query-less short loading page requires extraction fallback',()=>{assert.equal(extractionQuality({content:'Loading…'},'').sufficient,false);assert.equal(extractionQuality({content:'a'.repeat(210)},'').sufficient,true);});
test('opt-in research prioritizes uncovered independence units',()=>{
 const s=initialState({query:'storage latency',stop_when_sufficient:true,min_domains:2,max_rounds:2,max_sources:2},0);
 s.searched=s.planned_queries.slice(0,2).map(q=>({...q,checked_sources_at_search:0,results:3}));
 s.sources=[{url:'https://docs.example.com/read',domain:'docs.example.com',verified_domain:'docs.example.com',checked:true,verification:{url:'https://docs.example.com/read',minimum_matching_terms:1,extraction_sha256:'x',source_flags:[],passages:[{matched_terms:2,untrusted_excerpt:'storage latency'}]}},{url:'https://blog.example.com/read',domain:'blog.example.com',checked:false,search_rank_score:9,verification_query:s.query},{url:'https://other.example/read',domain:'other.example',checked:false,search_rank_score:1,verification_query:s.query}];
 assert.equal(nextAction(s).url,'https://other.example/read');
});

test('site discovery rejects HTML error documents and preserves valid empty XML feeds',async()=>{
 for(const mode of ['sitemap','feed']){
  const url='https://example.com/'+(mode==='sitemap'?'sitemap.xml':'feed.xml');
  await mockFetch(async()=>new Response('<html><body>Temporary error</body></html>',{headers:{'content-type':'text/html'}}),async()=>{
   await assert.rejects(discoverSite({},{url,mode}),{code:'INVALID_RESPONSE'});
  });
  await mockFetch(async()=>new Response(mode==='sitemap'?'<?xml version="1.0"?><urlset/>':'<?xml version="1.0"?><rss><channel></channel></rss>'),async()=>{
   const r=await discoverSite({},{url,mode});assert.equal(r.partial,false);assert.equal(r.mode,mode==='feed'?'rss':'sitemap');
  });
 }
});
test('Atom href decodes XML entities exactly once, resolves relative paths and keeps query meaning',async()=>{
 await mockFetch(async()=>new Response('<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Example</title><link rel="alternate" href="/article?a=1&amp;b=2&amp;c=%26amp%3B"/></entry></feed>'),async()=>{
  const r=await discoverSite({},{url:'https://example.com/feed.xml',mode:'feed'});
  assert.equal(r.items[0]?.url,'https://example.com/article?a=1&b=2&c=%26amp%3B');
 });
});
test('page publication dates ignore unrelated navigation timestamps',async()=>{
 const {fetchPage}=await import('../src/search.js');
 await mockFetch(async()=>new Response('<html><header><time datetime="2024-01-01">Header</time></header><main><article>Published: <time datetime="2025-01-02">2 January 2025</time><p>Article content.</p></article></main></html>',{headers:{'content-type':'text/html'}}),async()=>{
  const r=await fetchPage({},{url:'https://example.com/article'});assert.equal(r.published_date,'2025-01-02');assert.equal(r.metadata?.published_date,'2025-01-02');
 });
 await mockFetch(async()=>new Response('<html><header><time datetime="2024-01-01">Header</time></header><main><p>Undated article.</p></main></html>',{headers:{'content-type':'text/html'}}),async()=>{
  const r=await fetchPage({},{url:'https://example.com/article'});assert.equal(r.published_date,undefined);assert.equal(r.metadata?.published_date,undefined);
 });
});
