import test from 'node:test';
import assert from 'node:assert/strict';
import {searchSerpapi,canonicalDomains} from '../src/providers/serpapi.js';
const env={SERPAPI_ENABLED:'1',SERPAPI_API_KEY:'fixture-secret'};
test('SerpAPI preserves raw results, enforces domain boundary, and omits answer/key fields',async()=>{
 let requested;
 const value=await searchSerpapi(env,{query:'MCP API -course',domains:['example.com']},async(url,init)=>{requested=new URL(url);assert.equal(init.redirect,'manual');return Response.json({answer_box:{answer:'untrusted summary'},organic_results:[{title:'Exact title',link:'https://docs.example.com/a',snippet:'Raw snippet'},{title:'Lookalike',link:'https://example.com.evil.org/a'},{title:'Private',link:'http://127.0.0.1/a'}]});});
 assert.equal(requested.searchParams.get('q'),'MCP API -course (site:example.com)');assert.equal(requested.searchParams.get('api_key'),'fixture-secret');
 assert.equal(value.results.length,1);assert.equal(value.results[0].title,'Exact title');assert.equal(value.results[0].snippet,'Raw snippet');assert.ok(!JSON.stringify(value).includes('fixture-secret'));assert.ok(!JSON.stringify(value).includes('untrusted summary'));
});
test('SerpAPI does not retry throttles or expose credentialed error URLs',async()=>{
 let calls=0;await assert.rejects(searchSerpapi(env,{query:'test'},async()=>{calls++;return new Response('key fixture-secret',{status:429});}),e=>e.code==='PROVIDER_RATE_LIMITED');assert.equal(calls,1);
 await assert.rejects(searchSerpapi(env,{query:'test'},async()=>{throw new Error('https://serpapi.com/?api_key=fixture-secret');}),e=>e.code==='PROVIDER_UNAVAILABLE'&&!e.message.includes('fixture-secret'));
});
test('disabled provider and malformed domain make no requests',async()=>{
 const noFetch=()=>{throw new Error('must not dispatch');};
 await assert.rejects(searchSerpapi({}, {query:'test'},noFetch),e=>e.code==='PROVIDER_UNAVAILABLE');
 assert.throws(()=>canonicalDomains(['example.com/path']),e=>e.code==='INVALID_DOMAIN');
 await assert.rejects(searchSerpapi(env,{query:'test',domains:['localhost']},noFetch));
});
test('news publication time stays separate from retrieval time',async()=>{
 const value=await searchSerpapi(env,{query:'news',mode:'news'},async()=>Response.json({news_results:[{stories:[{title:'Report',link:'https://example.com/news',date:'2 hours ago'}]}]}));
 assert.equal(value.results[0].published_at,null);assert.equal(value.results[0].publication_date_text,'2 hours ago');assert.ok(value.results[0].retrieved_at);
});
