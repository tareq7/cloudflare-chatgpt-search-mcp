import test from 'node:test';
import assert from 'node:assert/strict';
import {webSearch} from '../src/providers/aggregate.js';
import {archiveSearch,gdeltNews} from '../src/providers/specialized.js';
import {classifyQuery,routeProviders} from '../src/core/provider-routing.js';
const mock=async(fn,body)=>{const old=globalThis.fetch;globalThis.fetch=fn;try{await body();}finally{globalThis.fetch=old;}};
test('Crossref aggregate preserves full publication dates and retraction notices',async()=>mock(async()=>Response.json({message:{items:[{DOI:'10.1000/retracted',URL:'https://example.com/paper',title:['Systematic review'],published:{'date-parts':[[2026,1,2]]},'updated-by':[{type:'retraction',DOI:'10.1000/notice'}]}]}}),async()=>{
 const r=await webSearch({},{query:'systematic review',providers:['crossref'],require_published_date:true});
 assert.equal(r.results[0].published_date,'2026-01-02');assert.match(r.results[0].content,/Retraction indicated/);assert.match(r.results[0].content,/10.1000\/notice/);
}));
test('partial Crossref dates are not invented as exact publication dates',async()=>mock(async()=>Response.json({message:{items:[{DOI:'10.1000/year',URL:'https://example.com/paper',title:['Review'],published:{'date-parts':[[2026]]}}]}}),async()=>{
 const r=await webSearch({},{query:'review',providers:['crossref'],require_published_date:true});assert.equal(r.results.length,0);
}));
test('GDELT aggregate preserves uppercase and non-trio ISO language filters',async()=>{
 for(const [language,expected] of [['EN','english'],['de','german']]){
  await mock(async url=>{assert.equal(new URL(url).searchParams.get('query'),'football sourcelang:'+expected);return Response.json({articles:[]});},async()=>webSearch({},{query:'football',providers:['gdelt'],language}));
 }
});
test('Common Crawl continuation omits repeated Wayback calls',async()=>mock(async url=>{
 const u=new URL(url);assert.equal(u.hostname,'index.commoncrawl.org');assert.equal(u.searchParams.get('showNumPages'),'true');return Response.json({pages:0,pageSize:1});
},async()=>{
 const r=await archiveSearch({},{url:'https://example.com/',cursor:{target:'https://example.com/',collections:['CC-MAIN-2026-47'],collection_index:0,page:0,row_offset:0,page_size:1}});
 assert.deepEqual(Object.keys(r.coverage),['common_crawl']);
 await assert.rejects(archiveSearch({},{url:'https://example.com/',provider:'wayback',cursor:{}}),{code:'INVALID_ARGUMENT'});
}));
test('explicit metadata sampling does not create a false DOC failure',async()=>{
 const seen=new Date(Date.now()-60000);seen.setUTCSeconds(0,0);
 await mock(async url=>{assert.ok(url.endsWith('feed.rss'));return new Response('<rss><channel><lastBuildDate>'+seen.toUTCString()+'</lastBuildDate><item><title>Football report</title><link>https://example.com/news</link><pubDate>'+seen.toUTCString()+'</pubDate></item></channel></rss>');},async()=>{
  const r=await gdeltNews({},{query:'football',search_in:'metadata',timespan:'1h',limit:1});assert.equal(r.results.length,1);assert.equal(r.errors.length,0);assert.equal(r.partial,true);
 });
});
test('routing reasons and specialist plural cases describe actual dispatch',()=>{
 assert.equal(classifyQuery('latest API documentation'),'technical');
 for(const q of ['systematic reviews','meta-analyses','journal articles'])assert.equal(classifyQuery(q),'scholarly');
 for(const q of ['executive orders','proposed rules'])assert.equal(classifyQuery(q),'regulatory');
 assert.equal(routeProviders({},['systematic reviews']).reason,'query_specialist');
 assert.deepEqual(routeProviders({},['systematic reviews']).providers,['crossref','openalex']);
 assert.deepEqual(routeProviders({},['executive orders']).providers,['federal_register']);
 assert.equal(routeProviders({},['ordinary query']).reason,'keyless_fallback');
});
