import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from '../src/server.js';
import {ALL_TOOL_NAMES} from '../src/catalog.js';
import {jinaRerank,jinaSearch,jinaRead} from '../src/providers/jina.js';
import {webSearch,deepSearch,batchRead,canonicalSource,mergeEvidence} from '../src/providers/aggregate.js';
import * as tv from '../src/tavily/client.js';
import {boundedMcpRequest} from '../src/core/request-body.js';

// TOOL_PROFILE=full registers the Tavily and Jina tools these tests call directly.
const env={TOOL_PROFILE:'full',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-tavily',JINA_API_KEY:'fixture-jina'};
const example={url:'https://example.com/',title:'Example',content:'source evidence'};
const reply=(data,status=200)=>Response.json(data,{status});
const tavilyTools=ALL_TOOL_NAMES.filter(x=>x.startsWith('tavily_'));
test('all 9 Tavily handlers dispatch through the owner coordinator, preserve status and never bypass global switch',async()=>{
 const calls=[],sample={tavily_search:{query:'fixture'},tavily_extract:{urls:['https://example.com/']},tavily_map:{url:'https://example.com/'},tavily_crawl:{url:'https://example.com/'},tavily_research:{input:'fixture'},tavily_research_status:{request_id:'11111111-1111-1111-1111-111111111111'},tavily_usage:{project_id:'fixture'},tavily_logs:{limit:1},tavily_feedback:{request_id:'fixture',agent_score:1}};
 const server=createServer({...env,PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',LOCAL_COORDINATOR:{async execute(name,args){calls.push({name,args});return{ok:true,value:{results:[]}}}}});
 for(const name of tavilyTools)assert.equal((await server._registeredTools[name].handler(sample[name])).isError,undefined,name);
 assert.deepEqual(calls,tavilyTools.map(name=>({name,args:sample[name]})));
 let disabledCalls=0;
 const disabled=createServer({...env,BRAVE_API_KEY:'fixture',BRAVE_FREE_ACCOUNT_CONFIRMED:'1',GLOBAL_KILL_SWITCH:'1',PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',LOCAL_COORDINATOR:{execute(){disabledCalls++;throw new Error('unexpected dispatch')}}});
 for(const name of ALL_TOOL_NAMES){const r=await disabled._registeredTools[name].handler({});assert.equal(r.isError,true,name);}
 assert.equal(disabledCalls,0);
 const failed=createServer({...env,PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',LOCAL_COORDINATOR:{async execute(){return {ok:false,code:'TAVILY_HTTP_432',error:'quota',status:432}}}});
 const out=await failed._registeredTools.tavily_search.handler({query:'test'});assert.equal(out.structuredContent.tavily_http_status,432);assert.equal(out.structuredContent.code,'TAVILY_HTTP_432');
});
test('Tavily client pins origins, uses shared HTTP, denies redirects, sanitizes provider errors, blocks disabled flags',async()=>{
 const orig=globalThis.fetch;let count=0;
 try{
 globalThis.fetch=async(url,init)=>{count++;assert.equal(new URL(url).origin,'https://api.tavily.com');assert.equal(init.headers.get('authorization'),'Bearer fixture-tavily');assert.equal(init.redirect,'manual');return reply({detail:'fixture-tavily secret echoed'},432)};
 await assert.rejects(tv.tavilySearch(env,{query:'test'}),e=>e.status===432&&e.code==='TAVILY_HTTP_432'&&!e.message.includes('fixture'));
 await assert.rejects(tv.tavilySearch({...env,TAVILY_ENABLED:'0'},{query:'test'}),{code:'PROVIDER_DISABLED'});
 await assert.rejects(tv.tavilyUsage({...env,GLOBAL_KILL_SWITCH:'1'}),{code:'SERVICE_DISABLED'});
 assert.equal(count,1);
 globalThis.fetch=async()=>{count++;return new Response(null,{status:302,headers:{location:'https://evil.example/'}})};
 await assert.rejects(tv.tavilySearch(env,{query:'test'}),{code:'REDIRECT_DENIED'});assert.equal(count,2);
 }finally{globalThis.fetch=orig;}
});
test('all Tavily endpoints send expected method, path and project header; valid attachments work; oversize or invalid never dispatch',async()=>{
 const orig=globalThis.fetch,seen=[];
 try{
 globalThis.fetch=async(url,init)=>{seen.push({path:new URL(url).pathname,method:init.method,project:init.headers.get('x-project-id'),body:init.body?JSON.parse(init.body):null});return reply({results:[example],request_id:'11111111-1111-1111-1111-111111111111',status:'pending'})};
 await tv.tavilySearch(env,{query:'fixture'});await tv.tavilyExtract(env,{urls:['https://example.com/']});await tv.tavilyMap(env,{url:'https://example.com/'});await tv.tavilyCrawl(env,{url:'https://example.com/'});
 await tv.tavilyResearch(env,{input:'fixture',files:[{name:'a.txt',data:'dGVzdA=='}]});await tv.tavilyResearchStatus(env,{request_id:'11111111-1111-1111-1111-111111111111'});await tv.tavilyUsage(env,{project_id:'fixture'});await tv.tavilyLogs(env,{});await tv.tavilyFeedback(env,{request_id:'fixture',agent_score:1});
 assert.deepEqual(seen.map(x=>x.method+' '+x.path),['POST /search','POST /extract','POST /map','POST /crawl','POST /research','GET /research/11111111-1111-1111-1111-111111111111','GET /usage','POST /logs','POST /feedback']);
 assert.equal(seen[6].project,'fixture');assert.equal(seen[4].body.files[0].data,'dGVzdA==');
 await assert.rejects(tv.tavilyResearch(env,{input:'x',files:[{name:'a.txt',data:'A'.repeat(20004)}]}));
 await assert.rejects(tv.tavilyResearch(env,{input:'x',files:[{name:'a.txt',data:'A'.repeat(12000)},{name:'b.txt',data:'A'.repeat(12000)}]}),{code:'INVALID_ARGUMENT'});
 await assert.rejects(tv.tavilyResearch(env,{input:'x',files:[{name:'a.txt',data:'not base64!'}]}),{code:'INVALID_ARGUMENT'});
 assert.equal(seen.length,9);
 const req=new Request('https://fixture.example/mcp',{method:'POST',body:JSON.stringify({files:[{data:'A'.repeat(33000)}]})});
 assert.equal((await boundedMcpRequest(req)).status,413);
 }finally{globalThis.fetch=orig;}
});
test('Jina forwards result count and Reader budget; reranking validates indices and omits document echoes',async()=>{
 await jinaSearch(env,{query:'fixture',limit:2},async(url,init)=>{assert.equal(new URL(url).searchParams.get('num'),'2');return reply({code:200,data:[example]});});
 await jinaRead(env,{url:example.url,token_budget:1000},async(url,init)=>{assert.equal(init.headers.get('x-token-budget'),'1000');return reply({code:200,data:example});});
 const r=await jinaRerank(env,{query:'fixture',documents:['a','b'],top_n:2},async(url,init)=>{
 assert.equal(url,'https://api.jina.ai/v1/rerank');assert.equal(init.headers.get('authorization'),'Bearer fixture-jina');assert.equal(JSON.parse(init.body).return_documents,false);
 return reply({results:[{index:1,relevance_score:0.9,document:{text:'b'}},{index:1,relevance_score:.8},{index:99,relevance_score:1},{index:0,relevance_score:.1}]});
 });assert.deepEqual(r.results,[{index:1,relevance_score:.9},{index:0,relevance_score:.1}]);
});
test('aggregate evidence deduplicates tracking parameters but preserves path case and functional query parameters',()=>{
 assert.equal(canonicalSource('https://example.com/ABC?id=1&utm_source=x#hash'),'https://example.com/ABC?id=1');
 const out=mergeEvidence([{provider:'jina',query:'a',results:[{...example,url:'https://example.com/ABC?id=1&utm_source=x'},{...example,url:'https://example.com/abc?id=1'}]},{provider:'tavily',query:'a',results:[{...example,url:'https://example.com/ABC?id=1',content:'longer source text'},{...example,url:'https://other.example.com/'}]}],10,2);
 assert.equal(out.length,3);assert.deepEqual(out[0].providers,['jina','tavily']);assert.equal(out[0].content,'longer source text');
});
test('web and deep search aggregate real mock sources and degrade gracefully on unavailable providers; batch returns per-URL errors',async()=>{
 const orig=globalThis.fetch;
 try{
 globalThis.fetch=async(url,init)=>{const u=new URL(url);if(u.hostname==='s.jina.ai')return reply({code:200,data:[example]});if(u.hostname==='api.tavily.com')return reply({results:[{...example,url:'https://example.com/?utm_source=test'}],usage:{credits:1}});if(u.hostname==='api.jina.ai')return reply({results:[{index:0,relevance_score:0.99}]});if(u.hostname==='bad.example.com')return new Response('error',{status:500});return new Response('<main>Fixture page</main>',{headers:{'content-type':'text/html'}})};
 let r=await webSearch(env,{query:'fixture',rerank:true});assert.equal(r.results.length,1);assert.equal(r.reranked,true);assert.equal(r.partial,false);
 r=await deepSearch(env,{queries:['one','two'],limit:4});assert.equal(r.results.length,1);assert.equal(r.results[0].queries.length,2);assert.equal(r.providers.length,4);
 r=await webSearch({...env,JINA_API_KEY:''},{query:'fixture'});assert.equal(r.partial,false);assert.equal(r.results.length,1);
 r=await webSearch({...env,JINA_API_KEY:''},{query:'fixture',providers:['tavily','jina']});assert.equal(r.partial,true);assert.equal(r.results.length,1);assert.equal(r.errors[0].code,'PROVIDER_NOT_CONFIGURED');
 r=await batchRead(env,{urls:['https://example.com/','https://bad.example.com/','http://127.0.0.1/']});assert.equal(r.results.length,1);assert.equal(r.errors.length,2);
 }finally{globalThis.fetch=orig;}
});

test('source dates are provider-reported, future/invalid/conflicting dates are not accepted by strict date filters',()=>{
 const a={url:'https://agency.gov/news',title:'Gov',content:'source',published_date:'2026-01-15'};
 const b={url:'https://university.edu/news',title:'University',content:'source',published_date:'2026-02-30'};
 const c={url:'https://example.com/future',title:'Future',content:'source',published_date:'2999-01-01'};
 const groups=[{provider:'jina',query:'a',results:[a,b,c]},{provider:'tavily',query:'a',results:[{...a,published_date:'2026-01-16'}]}];
 const all=mergeEvidence(groups);assert.equal(all[0].source_kind,'government_domain');assert.equal(all[0].publication_status,'conflicting');assert.equal(all.find(x=>x.url===b.url).publication_status,'unknown');
 assert.equal(mergeEvidence(groups,10,3,1000,{require_published_date:true}).length,0);
 const strict=mergeEvidence([{provider:'jina',query:'a',results:[a,b,c]}],10,3,1000,{start_date:'2026-01-01',end_date:'2026-01-31'});
 assert.equal(strict.length,1);assert.equal(strict[0].published_date,'2026-01-15');
});
test('Jina options forward explicit geographic, language, time and extraction controls',async()=>{
 await jinaSearch(env,{query:'test',limit:1,country:'SA',language:'ar',time_range:'week'},async url=>{const p=new URL(url).searchParams;assert.equal(p.get('gl'),'sa');assert.equal(p.get('hl'),'ar');assert.equal(p.get('tbs'),'qdr:w');return reply({code:200,data:[example]});});
 await jinaRead(env,{url:example.url,engine:'direct',respond_with:'text',target_selector:'main'},async(url,init)=>{assert.equal(init.headers.get('x-engine'),'direct');assert.equal(init.headers.get('x-respond-with'),'text');assert.equal(init.headers.get('x-target-selector'),'main');return reply({code:200,data:example});});
});

test('one provider cannot inflate evidence score with duplicate URLs',()=>{
 const result=mergeEvidence([{provider:'tavily',query:'q',results:[example,{...example,url:example.url+'?utm_source=x'},example]}]);
 assert.equal(result.length,1);assert.equal(result[0].rank_score,Number((1/61).toFixed(6)));
});
test('Jina rerank malformed responses and network failures stay typed and sanitized',async()=>{
 await assert.rejects(jinaRerank(env,{query:'q',documents:['a']},async()=>reply(null)),{code:'JINA_INVALID_RESPONSE'});
 await assert.rejects(jinaRerank(env,{query:'q',documents:['a']},async()=>reply({results:[null]})),{code:'JINA_INVALID_RESPONSE'});
 await assert.rejects(jinaRerank(env,{query:'q',documents:['a']},async()=>{throw new Error('fixture private value')}),e=>e.code==='JINA_UNAVAILABLE'&&!e.message.includes('fixture private value'));
});

test('matching-title slash variants merge provenance and preserve real citation URLs; distinct routes remain separate',()=>{
 const a={title:'Official API reference',url:'https://example.com/docs/',content:'reference excerpt'};
 const b={...a,url:'https://example.com/docs',content:'another reference excerpt'};
 const merged=mergeEvidence([{provider:'jina',query:'q',results:[a,b]},{provider:'tavily',query:'q',results:[b]}]);
 assert.equal(merged.length,1);
 assert.equal(merged[0].url,a.url);assert.deepEqual(merged[0].alternate_urls,[b.url]);
 assert.deepEqual(merged[0].providers,['jina','tavily']);
 assert.equal(merged[0].rank_score,Number((2/61).toFixed(6)));
 const distinct=mergeEvidence([{provider:'jina',query:'q',results:[a,{...b,title:'Different endpoint'},{...a,url:'https://example.com/Docs/'},{...a,url:'https://example.com/docs/?id=1'},{...a,url:'https://example.com/docs//'},{...a,url:'http://example.com/docs'}]}],10,10);
 assert.equal(distinct.length,6);
});
test('research attachment schema advertises the actual Base64 and transport limits',async()=>{
 const {RESEARCH_ATTACHMENT_DESCRIPTION,MAX_RESEARCH_BASE64_CHARS}=await import('../src/tavily/attachments.js');
 assert.match(RESEARCH_ATTACHMENT_DESCRIPTION,/20,000 Base64 characters combined/);
 assert.match(RESEARCH_ATTACHMENT_DESCRIPTION,/32 KiB/);
 assert.equal(MAX_RESEARCH_BASE64_CHARS,20000);
 const server=createServer(env);
 const schema=server._registeredTools.tavily_research.inputSchema;
 const json=schema.toJSONSchema();
 assert.equal(json.properties.files.description,RESEARCH_ATTACHMENT_DESCRIPTION);
 assert.equal(json.properties.files.items.properties.data.maxLength,20000);
});

test('aggregate ranks relevant evidence ahead of unrelated consensus and removes actual access-block pages',()=>{
 const exact={url:'https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/',title:'SQLite storage API - Durable Objects',content:'Cloudflare Durable Objects SQLite API documentation'};
 const unrelated={url:'https://example.com/other',title:'Cloud computing pricing',content:'Cloud computing overview'};
 const blocked={url:'https://community.cloudflare.com/blocked',title:'Just a moment...',content:'Performing security verification. Cloudflare.'};
 const ar={url:'https://example.com/error',title:'\u0646\u0639\u062a\u0630\u0631',content:'\u062d\u062f\u062b \u062e\u0637\u0623 \u0623\u062b\u0646\u0627\u0621 \u0645\u0639\u0627\u0644\u062c\u0629 \u0637\u0644\u0628\u0643'};
 const query='Cloudflare Durable Objects SQLite storage API documentation';
 const merged=mergeEvidence([{provider:'jina',query,results:[blocked,unrelated,ar,exact]},{provider:'tavily',query,results:[unrelated]}],10);
 assert.equal(merged[0].url,exact.url);assert.equal(merged.length,2);assert.ok(merged[0].lexical_relevance>merged[1].lexical_relevance);
 const legitimate={url:'https://example.com/guide',title:'Troubleshooting access denied errors',content:'How to resolve Cloudflare security verification errors'};
 assert.equal(mergeEvidence([{provider:'jina',query:'access denied error',results:[legitimate]}]).length,1);
});
test('rerank sees more candidates than the requested final limit',async()=>{
 const old=globalThis.fetch;let docs;
 try{
  globalThis.fetch=async (url,init)=>{const u=new URL(url);if(u.hostname==='s.jina.ai')return reply({code:200,data:Array.from({length:5},(_,i)=>({...example,url:'https://host'+i+'.example.com/',title:'Fixture '+i}))});if(u.hostname==='api.jina.ai'){docs=JSON.parse(init.body).documents;return reply({results:[{index:docs.length-1,relevance_score:0.99}]});}throw Error('unexpected provider')};
  const x=await webSearch(env,{query:'fixture',providers:['jina'],limit:1,rerank:true});assert.equal(docs.length,5);assert.equal(x.results.length,1);assert.equal(x.reranked,true);
 }finally{globalThis.fetch=old;}
});
