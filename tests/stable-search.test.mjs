import test from 'node:test';import assert from 'node:assert/strict';import {searchStable}from '../src/providers/stable-search.js';import {withDeadline}from '../src/core/deadline.js';
const env={SERPAPI_ENABLED:'1',SERPAPI_API_KEY:'serp-fixture',TAVILY_ENABLED:'1',TAVILY_FREE_ACCOUNT_CONFIRMED:'1',TAVILY_API_KEY:'tavily-fixture'};
test('fallback runs once only after primary has no allowed results',async()=>{
 const calls=[];const output=await searchStable(env,{query:'CPU limits',domains:['docs.example.com']},async(url)=>{calls.push(new URL(url).hostname);return url.includes('serpapi.com')?Response.json({organic_results:[{title:'Wrong host',link:'https://other.example.com/'}]}):Response.json({results:[{title:'Limits',url:'https://docs.example.com/limits',content:'CPU source'}]});});
 assert.deepEqual(calls,['serpapi.com','api.tavily.com']);assert.equal(output.backend,'tavily-basic');assert.equal(output.primary_status,'NO_ALLOWED_RESULTS');assert.equal(output.results.length,1);
});
test('primary success avoids fallback and shared attempt cap prevents extra dispatch',async()=>{
 let calls=0;const fetcher=async()=>{calls++;return Response.json({organic_results:[{title:'Fixture',link:'https://example.com/good'}]});};await searchStable(env,{query:'fixture'},fetcher);assert.equal(calls,1);
 calls=0;await assert.rejects(withDeadline(1000,()=>searchStable(env,{query:'fixture'},async()=>{calls++;return Response.json({organic_results:[]});}),1),e=>e.code==='BUDGET_EXHAUSTED');assert.equal(calls,1);
});
test('primary throttle permits separate free fallback without retrying primary',async()=>{
 const hosts=[];const output=await searchStable(env,{query:'fixture'},async(url)=>{hosts.push(new URL(url).hostname);return url.includes('serpapi.com')?new Response('rate limited',{status:429}):Response.json({results:[]});});assert.deepEqual(hosts,['serpapi.com','api.tavily.com']);assert.equal(output.primary_status,'PROVIDER_RATE_LIMITED');assert.deepEqual(output.fallbacks_used,[]);
});
test('observed unrelated primary triggers one independent fallback and preserves raw relevant evidence',async()=>{
 let calls=0;const result=await searchStable(env,{query:'What is the difference between UTC and local time?',limit:3},async url=>{calls++;return url.includes('serpapi.com')?Response.json({organic_results:[{title:'Between couples app',link:'https://example.com/app',snippet:'Chat with your partner'}]}):Response.json({results:[{title:'UTC and local time',url:'https://example.com/time',content:'Original source wording preserved.'}]});});
 assert.equal(calls,2);assert.equal(result.primary_status,'NO_RELEVANT_RESULTS');assert.equal(result.results.length,1);assert.equal(result.results[0].snippet,'Original source wording preserved.');
});
test('irrelevant results from both engines return insufficient_results without invented sources',async()=>{
 const result=await searchStable(env,{query:'Cloudflare Workers CPU limits',mode:'technical'},async url=>url.includes('serpapi.com')?Response.json({organic_results:[{title:'Cloudflare One download',link:'https://example.com/download'}]}):Response.json({results:[{title:'Cloudflare Workers download',url:'https://example.com/download'}]}));assert.equal(result.status,'insufficient_results');assert.deepEqual(result.results,[]);assert.equal(result.quality.rejected_relevance,1);
});
test('a provider-local timeout can use independent fallback while aggregate deadline is live',async()=>{
 const hosts=[];const result=await withDeadline(1000,()=>searchStable(env,{query:'fixture'},async url=>{hosts.push(new URL(url).hostname);if(url.includes('serpapi.com'))throw Object.assign(new Error('fixture timeout'),{code:'DEADLINE_EXCEEDED'});return Response.json({results:[{title:'Source',url:'https://example.com/source',content:'Source text'}]});}),3);assert.equal(result.backend,'tavily-basic');assert.equal(result.primary_status,'PROVIDER_TIMEOUT');assert.deepEqual(hosts,['serpapi.com','api.tavily.com']);
});

test('technical fallback quotes one bare underscore identifier without changing the public query or quoted phrases',async()=>{
 for(const [query,expected] of [['Cloudflare Workers global_fetch_strictly_public','Cloudflare Workers "global_fetch_strictly_public"'],['Cloudflare "global_fetch_strictly_public"','Cloudflare "global_fetch_strictly_public"'],['Cloudflare "flag global_fetch_strictly_public mode"','Cloudflare "flag global_fetch_strictly_public mode"']]){let fallbackQuery,calls=0;const value=await searchStable(env,{query,mode:'technical',domains:['developers.cloudflare.com']},async(url,init)=>{calls++;if(url.includes('serpapi.com'))return Response.json({organic_results:[]});fallbackQuery=JSON.parse(init.body).query;return Response.json({results:[{title:'Cloudflare Workers compatibility',url:'https://developers.cloudflare.com/workers/flags',content:'global_fetch_strictly_public flag mode'}]});});assert.equal(fallbackQuery,expected);assert.equal(value.query,query);assert.equal(calls,2);assert.equal(value.results.length,1);assert.ok(value.search_queries.includes(expected));}
});

test('fallback never quotes identifier-like text inside URLs or site operators',async()=>{let query;await searchStable(env,{query:'Cloudflare https://example.com/foo_bar site:example_domain',mode:'technical'},async(url,init)=>{if(url.includes('serpapi.com'))return Response.json({organic_results:[]});query=JSON.parse(init.body).query;return Response.json({results:[]});});assert.equal(query,'Cloudflare https://example.com/foo_bar site:example_domain');});
