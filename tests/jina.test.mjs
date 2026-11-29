import test from 'node:test';
import assert from 'node:assert/strict';
import {jinaRead,jinaSearch} from '../src/providers/jina.js';
const entry={url:'https://example.com/',title:'Example',content:'Example content'};
const response=(data,status=200)=>Response.json({code:status,data},{status});
test('reader is anonymous and validates public URL',async()=>{
 const result=await jinaRead({JINA_API_KEY:'fixture'},{url:'https://example.com/'},async(url,init)=>{
  assert.equal(url,'https://r.jina.ai/');assert.equal(init.headers.has('authorization'),false);
  assert.equal(JSON.parse(init.body).url,'https://example.com/');return response(entry);
 });
 assert.equal(result.content,entry.content);
 await assert.rejects(jinaRead({},{url:'http://127.0.0.1/'},()=>assert.fail('blocked target must not fetch')),{code:'URL_BLOCKED'});
});
test('search requires key, pins origin, deduplicates and truncates',async()=>{
 await assert.rejects(jinaSearch({},{query:'example'},()=>assert.fail('missing key must not fetch')),{code:'JINA_KEY_REQUIRED'});
 const result=await jinaSearch({JINA_API_KEY:'fixture'},{query:'example & test',max_chars_per_result:500},async(url,init)=>{
  assert.equal(url,'https://s.jina.ai/example%20%26%20test');assert.equal(init.headers.get('authorization'),'Bearer fixture');
  return response([entry,entry,{...entry,url:'http://127.0.0.1/'},{...entry,url:'https://example.org/',content:'x'.repeat(800)}]);
 });
 assert.equal(result.results.length,2);assert.equal(result.results[1].content.length,500);assert.equal(result.results[1].truncated,true);
});
test('auth errors and redirects are sanitized; no credential forwarded',async()=>{
 const env={JINA_API_KEY:'fixture'};
 await assert.rejects(jinaSearch(env,{query:'example'},async()=>response('fixture',401)),{code:'JINA_AUTH_FAILED'});
 await assert.rejects(jinaSearch(env,{query:'example'},async()=>response('fixture',402)),{code:'JINA_CREDITS_EXHAUSTED'});
 await assert.rejects(jinaSearch(env,{query:'example'},async()=>response('fixture',429)),{code:'JINA_RATE_LIMITED'});
 let count=0;await assert.rejects(jinaSearch(env,{query:'example'},async()=>{count++;return new Response(null,{status:302,headers:{location:'https://evil.example/'}})}),{code:'JINA_UNAVAILABLE'});assert.equal(count,1);
});
