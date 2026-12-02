import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from '../src/server.js';
import {TOOL_NAMES,ADMIN_TOOL_NAMES,ALL_TOOL_NAMES} from '../src/catalog.js';

const samples=JSON.parse(readFileSync(new URL('./fixtures/tool-acceptance.json',import.meta.url),'utf8'));
const env={PUBLIC_ORIGIN:'https://fixture.example.com',OWNER_ID:'fixture-owner',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-key',JINA_API_KEY:'fixture-key',TOOL_PROFILE:'full'};
function makeServer(execute, extra={}){
 return createServer({...env,LOCAL_COORDINATOR:{execute},...extra});
}
function assertEnvelope(out){
 assert.equal(out.content[0].type,'text');
 assert.doesNotThrow(()=>JSON.parse(out.content[0].text));
 assert.ok(new TextEncoder().encode(JSON.stringify(out)).byteLength<=131072);
}

test('release acceptance fixtures cover every tool; the core profile hides only the admin tools',()=>{
 assert.equal(TOOL_NAMES.length,29);assert.equal(ADMIN_TOOL_NAMES.length,6);assert.equal(ALL_TOOL_NAMES.length,35);
 assert.deepEqual(Object.keys(samples).sort(),[...ALL_TOOL_NAMES].sort());
 assert.deepEqual(Object.keys(makeServer(()=>{})._registeredTools).sort(),[...ALL_TOOL_NAMES].sort());
 for(const profile of [undefined,'core','anything-else'])assert.deepEqual(Object.keys(makeServer(()=>{},{TOOL_PROFILE:profile})._registeredTools).sort(),[...TOOL_NAMES].sort(),String(profile));
});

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
   assert.equal(out.structuredContent.fixture_tool,name);
   assert.deepEqual(JSON.parse(out.content[0].text),out.structuredContent);
   assertEnvelope(out);
   assert.deepEqual(calls,[{tool:name,args:parsed}],'handler uses only the owner coordinator');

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
 for(const name of ALL_TOOL_NAMES.filter(x=>!['tavily_feedback','tavily_research','research_session'].includes(x))){
  assert.equal(server._registeredTools[name].annotations.readOnlyHint,true,name);
 }
});
