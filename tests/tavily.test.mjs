import test from 'node:test';import assert from 'node:assert/strict';
const api=await import('../src/providers/tavily.js').catch(()=>({}));
const env={TAVILY_ENABLED:'1',TAVILY_FREE_ACCOUNT_CONFIRMED:'1',TAVILY_API_KEY:'fixture-key'};
test('Tavily basic requests disable model answers and advanced automatic parameters',async()=>{
 assert.equal(typeof api.searchTavily,'function');let body;
 const output=await api.searchTavily(env,{query:'Cloudflare CPU limits -courses',mode:'technical',domains:['developers.cloudflare.com'],limit:3},async(url,init)=>{assert.equal(url,'https://api.tavily.com/search');assert.equal(init.headers.get('authorization'),'Bearer fixture-key');assert.equal(init.redirect,'manual');body=JSON.parse(init.body);return Response.json({answer:'DO NOT RETURN',results:[{title:'Limits',url:'https://developers.cloudflare.com/workers/platform/limits/',content:'Raw limits snippet'},{title:'Lookalike',url:'https://developers.cloudflare.com.evil.org/',content:'Bad'}],usage:{credits:1}});});
 assert.equal(body.search_depth,'basic');assert.equal(body.auto_parameters,false);assert.equal(body.include_answer,false);assert.equal(body.include_raw_content,false);assert.deepEqual(body.include_domains,['developers.cloudflare.com']);assert.equal(body.query,'Cloudflare CPU limits -courses');assert.equal(output.results.length,1);assert.equal(output.results[0].snippet,'Raw limits snippet');assert.ok(!JSON.stringify(output).includes('DO NOT RETURN'));assert.ok(!JSON.stringify(output).includes('fixture-key'));
});
test('Tavily needs no free-credit verification, disabled provider never dispatches and actual rate limits do not retry',async()=>{
 assert.equal(typeof api.searchTavily,'function');let calls=0;
 await api.searchTavily({...env,TAVILY_FREE_ACCOUNT_CONFIRMED:'0'},{query:'test'},async()=>{calls++;return Response.json({results:[]});});assert.equal(calls,1);
 await assert.rejects(api.searchTavily({...env,TAVILY_ENABLED:'0'},{query:'test'},()=>{calls++;}),e=>e.code==='PROVIDER_UNAVAILABLE');assert.equal(calls,1);
 await assert.rejects(api.searchTavily(env,{query:'test'},async()=>{calls++;return new Response('fixture-key',{status:429});}),e=>e.code==='PROVIDER_RATE_LIMITED');assert.equal(calls,2);
});
test('unrestricted fallback omits domain mode required only with nonempty include_domains',async()=>{
 let body;const value=await api.searchTavily(env,{query:'Mac mini M4 dock UAE',market:'AE'},async(url,init)=>{body=JSON.parse(init.body);if(body.include_domains_mode&&!body.include_domains.length)return new Response('Mode requires domains',{status:400});return Response.json({results:[{title:'M4 dock',url:'https://example.com/m4',content:'Mac mini M4 dock'}]});});assert.equal(value.results.length,1);assert.equal(body.include_domains_mode,undefined);assert.equal(body.country,'united arab emirates');
});

test('news fallback explicitly requests the current month without advanced search',async()=>{await api.searchTavily(env,{query:'ecommerce news',mode:'news'},async(url,init)=>{const body=JSON.parse(init.body);assert.equal(body.time_range,'month');assert.equal(body.search_depth,'basic');assert.equal(body.topic,'news');return Response.json({results:[]});});});
