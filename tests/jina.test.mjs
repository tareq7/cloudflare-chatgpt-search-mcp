import test from 'node:test';
import assert from 'node:assert/strict';
import {jinaRead,jinaSearch,jinaRerank} from '../src/providers/jina.js';
import {withDeadline} from '../src/core/deadline.js';
const entry={url:'https://example.com/',title:'Example',content:'Example content'};
const response=(data,status=200)=>Response.json({code:status,data},{status});
test('reader uses authenticated access, retains anonymous mode, and validates public URL',async()=>{
 const result=await jinaRead({JINA_API_KEY:'fixture'},{url:'https://example.com/'},async(url,init)=>{
  assert.equal(url,'https://r.jina.ai/');assert.equal(init.headers.get('authorization'),'Bearer fixture');assert.equal(init.headers.get('content-type'),'application/json');
  assert.equal(JSON.parse(init.body).url,'https://example.com/');return response(entry);
 });
 assert.equal(result.content,entry.content);
 const anonymous=await jinaRead({},{url:'https://example.com/'},async(url,init)=>{assert.equal(init.headers.has('authorization'),false);return response(entry);});assert.equal(anonymous.content,entry.content);
 await assert.rejects(jinaRead({},{url:'http://127.0.0.1/'},()=>assert.fail('blocked target must not fetch')),{code:'URL_BLOCKED'});
});
test('search requires key, pins origin, deduplicates and truncates',async()=>{
 await assert.rejects(jinaSearch({},{query:'example'},()=>assert.fail('missing key must not fetch')),{code:'JINA_KEY_REQUIRED'});
 const result=await jinaSearch({JINA_API_KEY:'fixture'},{query:'example & test',max_chars_per_result:500},async(url,init)=>{
  assert.equal(url,'https://s.jina.ai/example%20%26%20test?num=5');assert.equal(init.headers.get('authorization'),'Bearer fixture');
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

test('authenticated Reader fails closed without leaking the key or retrying anonymously',async()=>{const env={JINA_API_KEY:'fixture'};for(const [status,code] of [[401,'JINA_AUTH_FAILED'],[402,'JINA_CREDITS_EXHAUSTED'],[429,'JINA_RATE_LIMITED']]){let count=0;await assert.rejects(jinaRead(env,{url:'https://example.com/'},async(url,init)=>{count++;assert.equal(init.headers.get('authorization'),'Bearer fixture');return response('fixture',status);}),{code});assert.equal(count,1);}let count=0;await assert.rejects(jinaRead(env,{url:'https://example.com/'},async()=>{count++;return new Response(null,{status:302,headers:{location:'https://evil.example/'}})}),{code:'JINA_UNAVAILABLE'});assert.equal(count,1);});
test('PROVIDER_RECOVERING admission rejection is preserved for read, search and rerank',async()=>{
 const env={JINA_API_KEY:'fixture'};
 const admission=()=>Object.assign(new Error('x'),{code:'PROVIDER_RECOVERING'});
 const calls=[
  ['search',fetcher=>jinaSearch(env,{query:'example'},fetcher)],
  ['read',fetcher=>jinaRead(env,{url:'https://example.com/'},fetcher)],
  ['rerank',fetcher=>jinaRerank(env,{query:'example',documents:['a','b']},fetcher)]
 ];
 for(const [name,call] of calls){
  let fetched=0;
  await assert.rejects(withDeadline(1000,()=>call(async()=>{fetched++;return response(entry);}),1,{beforeFetch:async()=>{throw admission();}}),{code:'PROVIDER_RECOVERING'},name);
  assert.equal(fetched,0,name+' must not reach the fetcher');
 }
});

test('Jina search retains safe section citations and strips sensitive fragments',async()=>{
 const result=await jinaSearch({JINA_API_KEY:'fixture'},{query:'example'},async()=>new Response(JSON.stringify({code:200,data:[{url:'https://example.com/a#section-2',title:'A',content:'a'},{url:'https://example.com/b#access_token=secret',title:'B',content:'b'}]})));
 assert.deepEqual(result.results[0].original_urls,['https://example.com/a#section-2']);
 assert.equal(result.results[1].original_urls,undefined);
});
