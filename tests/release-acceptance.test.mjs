import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from '../src/server.js';
import {TOOL_NAMES,ALL_TOOL_NAMES,COORDINATOR_TOOL_FOR} from '../src/catalog.js';

const samples=JSON.parse(readFileSync(new URL('./fixtures/tool-acceptance.json',import.meta.url),'utf8'));
// TOOL_PROFILE=full with every provider configured registers every tool.
const env={PUBLIC_ORIGIN:'https://fixture.example.com',OWNER_ID:'fixture-owner',TOOL_PROFILE:'full',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-key',JINA_API_KEY:'fixture-key',BRAVE_API_KEY:'fixture-key',BRAVE_FREE_ACCOUNT_CONFIRMED:'1'};
function makeServer(execute, extra={}){
 return createServer({...env,LOCAL_COORDINATOR:{execute},...extra});
}
function assertEnvelope(out){
 assert.equal(out.content[0].type,'text');
 assert.doesNotThrow(()=>JSON.parse(out.content[0].text));
 assert.ok(new TextEncoder().encode(JSON.stringify(out)).byteLength<=131072);
}

test('release acceptance fixtures cover exactly the 25 core tools and the 44 registered with TOOL_PROFILE=full',()=>{
 assert.equal(TOOL_NAMES.length,25);
 assert.equal(ALL_TOOL_NAMES.length,44);
 assert.deepEqual(Object.keys(samples).sort(),[...ALL_TOOL_NAMES].sort());
 assert.deepEqual(Object.keys(makeServer(()=>{})._registeredTools).sort(),[...ALL_TOOL_NAMES].sort());
 assert.deepEqual(Object.keys(makeServer(()=>{},{TOOL_PROFILE:'core'})._registeredTools).sort(),[...TOOL_NAMES].sort());
});
// research_* run research_session on the coordinator; research_next without
// expected_revision reads the status first to learn the revision.
const dispatchedFor=(name,parsed)=>{
 const {detail,...args}=parsed;// detail shapes the reply at the server; it never reaches the coordinator
 if(name==='research_start')return [{tool:'research_session',args:{...args,action:'start',request_key:'auto'}}];
 // The fixture status has no revision, so research_next returns it without advancing.
 if(name==='research_next')return [{tool:'research_session',args:{action:'status',job_id:args.job_id}}];
 if(name==='research_status')return [{tool:'research_session',args:{...args,action:'status'}}];
 if(name==='research_stop')return [{tool:'research_session',args:{action:'cancel',job_id:args.job_id}}];
 return [{tool:name,args}];
};

for(const name of Object.keys(samples)){
 test('release contract: '+name,async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error('Acceptance tests must never access a live provider');};
  try{
   const calls=[];
   const server=makeServer(async(tool,args)=>{
    calls.push({tool,args});
    return {ok:true,value:{fixture_tool:tool,results:[{url:'https://example.com/evidence',title:'Fixture',content:'Synthetic acceptance evidence'}],partial:false}};
   });
   const tool=server._registeredTools[name];
   const parsed=tool.inputSchema.parse(samples[name]);
   assert.equal(tool.inputSchema.safeParse(null).success,false,'reject non-object input');
   assert.equal(tool.inputSchema.safeParse([]).success,false,'reject array input');
   for(const [field,schema] of Object.entries(tool.inputSchema.shape)){
    assert.equal(schema.safeParse(null).success,false,'reject wrong type for '+field);
   }
   const out=await tool.handler(parsed);
   assert.equal(out.isError,undefined);
   // search returns the {id,title,url,text} rows ChatGPT expects; the rest pass the coordinator value through.
   if(name==='search')assert.equal(out.structuredContent.results[0].id,'https://example.com/evidence');
   else assert.equal(out.structuredContent.fixture_tool,COORDINATOR_TOOL_FOR[name]||name);
   assert.deepEqual(JSON.parse(out.content[0].text),out.structuredContent);
   assertEnvelope(out);
   // The automatic research request_key is a hash of the arguments.
   for(const call of calls)if(call.args.request_key?.startsWith('auto-')){assert.match(call.args.request_key,/^auto-[0-9a-f]{40}$/);call.args.request_key='auto';}
   assert.deepEqual(calls,dispatchedFor(name,parsed),'handler uses only the owner coordinator');

   const failed=makeServer(async()=>({ok:false,code:'FIXTURE_THROTTLED',error:'Temporary fixture failure',status:429,retryAfter:'17'}));
   const failure=await failed._registeredTools[name].handler(parsed);
   assert.equal(failure.isError,true);
   assert.equal(failure.structuredContent.code,'FIXTURE_THROTTLED');
   assert.equal(failure.structuredContent.http_status??failure.structuredContent.tavily_http_status,429);
   assert.equal(failure.structuredContent.retry_after,'17');
   assert.equal(JSON.parse(failure.content[0].text).error,failure.structuredContent.error);
   assertEnvelope(failure);

   let dispatches=0;
   const disabled=makeServer(async()=>{dispatches++;return {ok:true,value:{}};},{GLOBAL_KILL_SWITCH:'1'});
   const blocked=await disabled._registeredTools[name].handler(parsed);
   assert.equal(blocked.isError,true);
   assert.equal(blocked.structuredContent.code,'SERVICE_DISABLED');
   assert.equal(dispatches,0,'global switch blocks every provider and feedback write');
   assertEnvelope(blocked);
  }finally{globalThis.fetch=original;}
 });
}

test('feedback remains a mutating contract and all acceptance execution is synthetic',()=>{
 const server=makeServer(()=>{});
 assert.equal(server._registeredTools.tavily_feedback.annotations.readOnlyHint,false);
 assert.equal(server._registeredTools.tavily_research.annotations.readOnlyHint,false);
 assert.equal(server._registeredTools.tavily_research.annotations.idempotentHint,false);
 assert.equal(server._registeredTools.research_session.annotations.readOnlyHint,false);
 assert.equal(server._registeredTools.research_session.annotations.idempotentHint,false);
 assert.equal(server._registeredTools.research_session.annotations.destructiveHint,true);
 assert.equal(server._registeredTools.research_next.annotations.idempotentHint,false);
 assert.equal(server._registeredTools.research_stop.annotations.destructiveHint,true);
 const writes=['tavily_feedback','tavily_research','research_session','research_start','research_next','research_stop'];
 for(const name of writes)assert.equal(server._registeredTools[name].annotations.readOnlyHint,false,name);
 // Every read-only tool is also marked safe to retry.
 for(const name of ALL_TOOL_NAMES.filter(x=>!writes.includes(x))){
  assert.equal(server._registeredTools[name].annotations.readOnlyHint,true,name);
  assert.equal(server._registeredTools[name].annotations.idempotentHint,true,name);
 }
});
