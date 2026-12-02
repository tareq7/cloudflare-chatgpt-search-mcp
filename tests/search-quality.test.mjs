import test from 'node:test';
import assert from 'node:assert/strict';
import {directQuality,aggregateQuality,qualityRates} from '../src/core/search-quality.js';
const now=Date.UTC(2026,10,29);
const hit=(url,date)=>({url,title:'private title',content:'private content',published_date:date});
test('direct metrics exclude caches, preserve malformed URL and duplicate counts, never record raw evidence',()=>{
 const [r]=directQuality('jina_search',{query:'private query',language:'ar'},{results:[hit('https://example.gov/a?utm_source=x','2026-11-20'),hit('https://example.gov/a'),hit('https://example.com/b','2026-12-01'),hit('http://127.0.0.1/'),{url:'broken'}]},null,40,now);
 assert.equal(r.provider,'jina');assert.equal(r.language,'ar');assert.equal(r.returned,5);assert.equal(r.valid_urls,3);assert.equal(r.distinct_urls,2);assert.equal(r.duplicates,1);assert.equal(r.official_domain_urls,1);assert.equal(r.dated_urls,1);assert.equal(r.recent_urls,1);
 assert.equal(JSON.stringify(r).includes('private'),false);assert.equal(JSON.stringify(r).includes('example'),false);
 assert.deepEqual(directQuality('jina_search',{}, {results:[],cache:{status:'hit'}},null,1,now),[]);
 assert.deepEqual(directQuality('jina_search',{}, {results:[],cache:{status:'coalesced'}},null,1,now),[]);
 assert.deepEqual(directQuality('world_bank_indicator',{}, {results:[hit('https://example.com')]},null,1,now),[]);
});
test('aggregate unique contribution compares same query and only successful peers',()=>{
 const groups=[{provider:'jina',query:'A',results:[hit('https://shared.com/a'),hit('https://jina-only.com/a'),hit('https://jina-only.com/a')],elapsed_ms:10},{provider:'tavily',query:'A',results:[hit('https://shared.com/a'),hit('https://tavily-only.com/a')],elapsed_ms:20},{provider:'jina',query:'B',results:[hit('https://tavily-only.com/a')],elapsed_ms:30}];
 const rows=aggregateQuality('deep_search',{topic:'news',language:'en'},groups,[{provider:'tavily',query:'B',code:'DEADLINE_EXCEEDED',elapsed_ms:30}],now);
 const j=rows.find(r=>r.provider==='jina'),t=rows.find(r=>r.provider==='tavily');
 assert.equal(j.samples,2);assert.equal(j.comparable_urls,2);assert.equal(j.exclusive_urls,1);assert.equal(j.duplicates,1);assert.equal(j.latency_ms,40);assert.equal(t.errors,1);assert.equal(t.successes,1);assert.equal(t.comparable_urls,2);assert.equal(t.exclusive_urls,1);assert.equal(qualityRates(t).success_rate_pct,50);assert.equal(qualityRates(j).exclusive_share_of_comparable_pct,50);
 assert.equal(j.category,'news');assert.equal(j.language,'en');assert.ok(!JSON.stringify(rows).includes('https://'));
});
test('unconfigured providers and missing publication dates are not counted as provider failures or verified recency',()=>{
 const [r]=directQuality('brave_search',{},null,{code:'PROVIDER_NOT_CONFIGURED'},25,now);assert.equal(r.skipped,1);assert.equal(r.errors,0);assert.equal(r.latency_samples,0);assert.equal(qualityRates(r).success_rate_pct,null);
 const [g]=directQuality('gdelt_news',{language:'arabic'},{results:[{url:'https://example.com',seen_at:'2026-11-28',page_age:'2026-11-28',retrieved_at:'2026-11-29'}]},null,8,now);assert.equal(g.dated_urls,0);assert.equal(g.language,'ar');assert.equal(qualityRates(g).recent_share_of_dated_pct,null);
});
test('monitoring is a pure computation with no fetch or inference',()=>{
 const old=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected network request');};
 try{assert.equal(aggregateQuality('web_search',{},[{provider:'jina',query:'test',results:[]}],[],now)[0].empty,1);assert.equal(directQuality('tavily_search',{}, {results:[]},null,5,now)[0].successes,1);}finally{globalThis.fetch=old;}
});
test('a missing Jina key is an unconfigured provider, not a provider failure',()=>{
 const [r]=directQuality('jina_search',{},null,{code:'JINA_KEY_REQUIRED'},12,now);
 assert.equal(r.skipped,1);assert.equal(r.errors,0);assert.equal(r.latency_samples,0);assert.equal(qualityRates(r).success_rate_pct,null);
});
