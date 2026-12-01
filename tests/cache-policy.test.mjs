import test from 'node:test';
import assert from 'node:assert/strict';
import {cacheableTool,cacheTTL,cacheSafe} from '../src/core/cache-policy.js';
test('temporal intent and filters shorten TTL across supported languages',()=>{
 for(const query of ['latest NVIDIA release','dernières nouvelles économie','أحدث أخبار الاقتصاد']){
  assert.equal(cacheTTL('web_search',{query},{results:[{url:'https://example.com'}]}),120000);
 }
 assert.equal(cacheTTL('web_search',{query:'documentation',time_range:'week'},{results:[{}]}),120000);
 assert.equal(cacheTTL('web_search',{query:'documentation',end_date:'2026-11-30'},{results:[{}]}),120000);
 assert.equal(cacheTTL('web_search',{query:'API',mode:'technical'},{results:[{}]}),21600000);
 assert.equal(cacheTTL('jina_read',{page:2,ocr:true},{content:'text'}),300000);
 assert.equal(cacheTTL('jina_rerank',{}, {results:[{}]}),21600000);
 assert.equal(cacheTTL('web_search',{}, {results:[]}),60000);
});
test('partial/error/Brave data is never persisted; fresh bypasses both cache and coalescing',()=>{
 assert.equal(cacheableTool('jina_rerank',{}),true);
 assert.equal(cacheableTool('brave_search',{}),false);
 assert.equal(cacheableTool('jina_read',{fresh:true}),false);
 for(const v of [{partial:true},{errors:[{code:'TIMEOUT'}]},{failed_results:[{}]},{incomplete_results:true},{error:'x'},{isError:true},{results:[{providers:['brave']}]}])assert.equal(cacheSafe(v),false);
 assert.equal(cacheSafe({results:[{url:'https://example.com',providers:['jina']}]}),true);
});
