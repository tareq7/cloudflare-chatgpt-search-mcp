import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQueryForKey,canonicalCacheArgs} from '../src/core/cache-keys.js';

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
