import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {jinaRerank} from '../src/providers/jina.js';
import {deepSearch,webSearch} from '../src/providers/aggregate.js';
import {routeProviders} from '../src/core/provider-routing.js';
import {createServer} from '../src/server.js';
import {TOOL_SCHEMA,SCHEMA_HASH} from '../src/generated/tool-schema.js';
const env={TAVILY_API_KEY:'fixture',JINA_API_KEY:'fixture',TAVILY_ENABLED:'1'};
test('actual tools/list schema is synchronized; model and archive parameters are discoverable',()=>{
 const r=spawnSync(process.execPath,['scripts/sync-tool-schema.mjs','--check'],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
 assert.match(r.stdout,new RegExp(SCHEMA_HASH));
 // The generated schema describes the default (core) tool list.
 assert.equal(TOOL_SCHEMA.length,25);
 const tools=Object.fromEntries(TOOL_SCHEMA.map(t=>[t.name,t]));
 for(const k of ['rerank_model','expansion_languages','verify_claims','include_domains','exclude_domains','filetype','latency_budget_ms'])assert.ok(tools.web_search.inputSchema.properties[k]);
 assert.deepEqual(tools.web_search.inputSchema.properties.rerank_model.enum,['jina-reranker-v3.5','jina-reranker-v2-base-multilingual']);
 assert.ok(tools.archive_search.inputSchema.properties.include_content);
 // Provider tools are listed with TOOL_PROFILE=extended or full.
 const full=createServer({...env,TOOL_PROFILE:'full'})._registeredTools;
 assert.deepEqual(full.jina_rerank.inputSchema.toJSONSchema().properties.model.enum,['jina-reranker-v3.5','jina-reranker-v2-base-multilingual']);
 assert.equal(full.tavily_research.annotations.readOnlyHint,false);
 assert.equal(full.tavily_research.annotations.idempotentHint,false);
});
test('new model is passed exactly, malformed indexes excluded, and unsupported models fail closed',async()=>{
 let requests=0;
 const result=await jinaRerank(env,{query:'test',documents:['irrelevant','relevant'],model:'jina-reranker-v3.5'},async(url,init)=>{
  requests++;assert.equal(JSON.parse(init.body).model,'jina-reranker-v3.5');
  return Response.json({results:[{index:0,relevance_score:0.1},{index:1,relevance_score:0.9},{index:7,relevance_score:1}]});
 });
 assert.equal(result.model,'jina-reranker-v3.5');assert.deepEqual(result.results.map(r=>r.index),[1,0]);
 await assert.rejects(jinaRerank(env,{query:'test',documents:['text'],model:'unapproved'},()=>assert.fail()),{code:'INVALID_RERANK_MODEL'});assert.equal(requests,1);
});
test('multi-angle rerank calls each query separately and fuses ranks',async()=>{
 const old=globalThis.fetch; const ranked=[];
 try{
  globalThis.fetch=async(url,init)=>{
   const u=new URL(url),b=JSON.parse(init.body||'{}');
   if(u.hostname==='api.tavily.com')return Response.json({results:[{url:'https://example.com/'+encodeURIComponent(b.query),title:b.query,content:b.query+' relevant evidence'}]});
   assert.equal(u.hostname,'api.jina.ai');ranked.push(b.query);assert.equal(b.model,'jina-reranker-v3.5');
   return Response.json({results:b.documents.map((d,index)=>({index,relevance_score:d.includes(b.query)?0.99:0.01}))});
  };
  const r=await deepSearch(env,{queries:['alpha test','beta test'],providers:['tavily'],rerank:true,rerank_model:'jina-reranker-v3.5',limit:2});
  assert.deepEqual(ranked.sort(),['alpha test','beta test']);assert.equal(r.reranked,true);assert.equal(r.rerank_details.length,2);assert.ok(r.results.every(x=>Number.isFinite(x.semantic_rank_score)));
 }finally{globalThis.fetch=old;}
});
test('routing prioritizes reliable observed provider without excluding another or overriding explicit selection',()=>{
 const observations={jina:{samples:30,successes:30,mean_latency_ms:100},tavily:{samples:30,successes:10,mean_latency_ms:8000}};
 assert.deepEqual(routeProviders(env,['ordinary question'],{},observations).providers,['jina','tavily']);
 assert.deepEqual(routeProviders(env,['ordinary question'],{providers:['tavily']},observations).providers,['tavily']);
});
