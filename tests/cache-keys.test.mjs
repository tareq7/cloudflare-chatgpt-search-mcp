import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQueryForKey,canonicalCacheArgs,cacheNamespace,cacheToolTag} from '../src/core/cache-keys.js';

test('cache keys fold whitespace only; case and Unicode forms keep distinct entries',()=>{
 assert.equal(normalizeQueryForKey('  a \t b\n\nc  '),'a b c');
 assert.notEqual(normalizeQueryForKey('US tariffs'),normalizeQueryForKey('us tariffs'),'case is not folded');
 assert.notEqual(normalizeQueryForKey('x²'),normalizeQueryForKey('x2'),'no NFKC compatibility folding');
 assert.equal(normalizeQueryForKey(42),'42');
});
test('canonical cache arguments are order-independent and normalize only query text',()=>{
 const a=canonicalCacheArgs({query:'  hello   world ',limit:3,url:'https://x.example/ a ',nested:{b:2,a:1}});
 const b=canonicalCacheArgs({nested:{a:1,b:2},url:'https://x.example/ a ',limit:3,query:'hello world'});
 assert.equal(JSON.stringify(a),JSON.stringify(b));
 assert.equal(a.url,'https://x.example/ a ','non-query strings are untouched');
 assert.deepEqual(canonicalCacheArgs({queries:[' a  b ','c'],other:[' a  b ']}),{other:[' a  b '],queries:['a b','c']});
 assert.deepEqual(canonicalCacheArgs({query:['  x  ',{query:' y  z '}]}),{query:['x',{query:'y z'}]},'nested query keys are normalized');
 assert.equal(canonicalCacheArgs(null),null);assert.equal(canonicalCacheArgs(7),7);
 const polluted=JSON.parse('{"__proto__":{"polluted":true},"query":" a  b "}');
 assert.equal(canonicalCacheArgs(polluted).query,'a b');assert.equal({}.polluted,undefined,'no prototype pollution');
});

test('cache migration isolates changed response contracts without evicting unrelated searches',()=>{for(const tool of ['tech_registry_search','scholarly_search','fetch_page','fetch','batch_read','search_and_verify','deep_search'])assert.equal(cacheNamespace(tool),'search-cache-v15',tool);for(const tool of ['tavily_search','tavily_usage','jina_search','web_search','github_search','archive_search'])assert.equal(cacheNamespace(tool),'search-cache-v14',tool);});

test('changed official provider result contracts have isolated cache versions',()=>{for(const tool of ['world_bank_indicator','federal_register_search'])assert.notEqual(cacheToolTag(tool),tool);assert.equal(cacheToolTag('eurostat_data'),'eurostat_data');});
