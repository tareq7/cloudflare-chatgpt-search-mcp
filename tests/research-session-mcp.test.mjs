import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {createServer} from '../src/server.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {TOOL_SCHEMA} from '../src/generated/tool-schema.js';
import {initializeResearch,ResearchSessions} from '../src/research/session.js';

function storage(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(query,...args){
  if(query.startsWith('CREATE TABLE')){db.exec(query);return {toArray:()=>[]};}
  const rows=db.prepare(query).all(...args);return {toArray:()=>rows,one:()=>rows[0]};
 }};
 initializeResearch(sql);
 return {sql,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
}
// The public server path needs the owner coordinator; drive the real session
// store through the same LOCAL_COORDINATOR seam the other protocol tests use.
async function connect(t,execute){
 const sessions=new ResearchSessions(storage(t),async()=>assert.fail('start must not dispatch'),()=>1000);
 // TOOL_PROFILE=extended also lists the legacy research_session tool.
 const server=createServer({PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',TOOL_PROFILE:'extended',LOCAL_COORDINATOR:{execute:execute||(async(name,args)=>({ok:true,value:await sessions.run(args)}))}});
 const [a,b]=InMemoryTransport.createLinkedPair(),client=new Client({name:'research-session-test',version:'1'});
 await server.connect(a);await client.connect(b);
 t.after(async()=>{await client.close();await server.close();});
 return client;
}

test('research_start and research_session list the objectives and stop_when_sufficient inputs',async t=>{
 const client=await connect(t);
 const tools=(await client.listTools()).tools;
 for(const [name,required] of [['research_start',['query']],['research_session',['action']]]){
  const tool=tools.find(x=>x.name===name);
  const {objectives,stop_when_sufficient}=tool.inputSchema.properties;
  assert.equal(objectives.type,'array');assert.equal(objectives.maxItems,4);assert.equal(objectives.items.maxLength,300);assert.equal(objectives.items.minLength,1);
  assert.equal(stop_when_sufficient.type,'boolean');assert.match(stop_when_sufficient.description,/\w/);
  assert.deepEqual(tool.inputSchema.required||[],required,'request_key and the new inputs are optional');
  for(const k of ['stop_criteria','objectives','request_identity','next_call'])assert.ok(tool.outputSchema.properties[k],name+' '+k);
 }
 const start=tools.find(x=>x.name==='research_start');
 assert.match(start.description,/not truth verification/);
 const published=TOOL_SCHEMA.find(x=>x.name==='research_start');
 assert.deepEqual(published.inputSchema.properties.objectives,start.inputSchema.properties.objectives,'generated schema is synchronized');
 const legacy=tools.find(x=>x.name==='research_session');
 assert.deepEqual(TOOL_SCHEMA.find(x=>x.name==='research_session').inputSchema,legacy.inputSchema,'the legacy tool schema is synchronized too');
});

test('research_session start accepts the new options and its output validates',async t=>{
 const client=await connect(t);
 const args={action:'start',request_key:'mcp-research-0001',query:'storage latency',objectives:['durability guarantees'],stop_when_sufficient:true};
 const result=await client.callTool({name:'research_session',arguments:args});
 assert.notEqual(result.isError,true,JSON.stringify(result.content));
 const out=result.structuredContent;
 assert.equal(TOOL_OUTPUT_SCHEMAS.research_session.safeParse(out).success,true);
 assert.deepEqual(out.objectives,['durability guarantees']);
 assert.equal(out.stop_criteria.mode,'stop_when_sufficient');assert.equal(out.stop_criteria.sufficient,false);
 assert.equal(out.stop_criteria.completion_confidence,'not_sufficient');
 assert.equal(out.stop_criteria.limits.rounds_used,0);assert.ok(Array.isArray(out.stop_criteria.advisories));
 assert.equal(out.evidence_gaps.relaxation_conditions.opt_in,true);
 // Same key and options replay the same session; different options conflict.
 assert.equal((await client.callTool({name:'research_session',arguments:args})).structuredContent.job_id,out.job_id);
 const conflict=await client.callTool({name:'research_session',arguments:{...args,objectives:['other objective']}});
 assert.equal(conflict.isError,true);assert.equal(conflict.structuredContent.code,'IDEMPOTENCY_CONFLICT');
 // Default requests omit the new fields.
 const plain=(await client.callTool({name:'research_session',arguments:{action:'start',request_key:'mcp-research-0002',query:'storage latency'}})).structuredContent;
 assert.equal(TOOL_OUTPUT_SCHEMAS.research_session.safeParse(plain).success,true);
 assert.equal(plain.stop_criteria.mode,'default');assert.equal('objectives' in plain,false);
 // research_start with the same key starts the same session.
 const {action,...startArgs}=args;
 assert.equal((await client.callTool({name:'research_start',arguments:startArgs})).structuredContent.job_id,out.job_id);
 // Without request_key, the same arguments give the same job, and next_call names the next step.
 const auto=await client.callTool({name:'research_start',arguments:{query:'storage latency',max_rounds:2}});
 assert.notEqual(auto.isError,true,JSON.stringify(auto.content));
 assert.equal((await client.callTool({name:'research_start',arguments:{query:'storage latency',max_rounds:2}})).structuredContent.job_id,auto.structuredContent.job_id);
 assert.deepEqual(auto.structuredContent.next_call,{tool:'research_next',arguments:{job_id:auto.structuredContent.job_id,expected_revision:auto.structuredContent.revision},why:'run the next research step'});
});

// Only the server's own input-validation rejection may be converted into "rejected".
// A server failure, transport error or any unexpected exception must propagate.
const INVALID_PARAMS=-32602;
async function rejectedByValidation(client,args){
 let result;
 try{result=await client.callTool({name:'research_session',arguments:args});}
 catch(e){if(e?.code===INVALID_PARAMS)return true;throw e;}
 if(result.isError!==true)return false;
 const text=(result.content||[]).map(x=>x?.text||'').join(' ');
 // Rejected input is a structured INVALID_ARGUMENT naming the bad fields.
 if(result.structuredContent?.code==='INVALID_ARGUMENT'&&Array.isArray(result.structuredContent.fields))return true;
 throw new Error('research_session failed without a validation error: '+text);
}

test('research_session rejects too many objectives and accepts fixable values with warnings',async t=>{
 const client=await connect(t);
 const base={action:'start',request_key:'mcp-research-0003',query:'storage latency'};
 for(const extra of [{objectives:['a','b','c','d','e']},{objectives:['']},{objectives:['x'.repeat(301)]},{objectives:{a:1}},{stop_when_sufficient:'maybe'}])
  assert.equal(await rejectedByValidation(client,{...base,...extra}),true,JSON.stringify(extra));
 // A single objective is wrapped in a list and "yes"/1 mean true; each fix is reported.
 let n=10;
 for(const [extra,warning] of [[{objectives:'durability'},/objectives: wrapped/],[{stop_when_sufficient:'yes'},/stop_when_sufficient: used true/],[{stop_when_sufficient:1},/stop_when_sufficient: used true/]]){
  const result=await client.callTool({name:'research_session',arguments:{...base,request_key:'mcp-research-00'+(n++),...extra}});
  assert.notEqual(result.isError,true,JSON.stringify(result.content));
  assert.ok(result.structuredContent.input_warnings.some(w=>warning.test(w)),JSON.stringify(result.structuredContent.input_warnings));
 }
 // A valid request is not a validation rejection.
 assert.equal(await rejectedByValidation(client,{...base,request_key:'mcp-research-0004'}),false);
});

test('MCP validation handling does not swallow server failures',async t=>{
 const args={action:'start',request_key:'mcp-research-0005',query:'storage latency'};
 // A coordinator/server failure is an error result, but not a validation error.
 const failing=await connect(t,async()=>{throw Object.assign(new Error('upstream 503'),{code:'SERVICE_UNAVAILABLE'});});
 await assert.rejects(rejectedByValidation(failing,args),/failed without a validation error: .*upstream 503/);
 // Even an invalid request still surfaces as validation (the schema rejects before the coordinator runs).
 assert.equal(await rejectedByValidation(failing,{...args,objectives:{a:1}}),true);
 // Thrown non-validation errors (transport failure, unexpected exception, 5xx-style codes) propagate unchanged.
 for(const failure of [new Error('connection reset'),Object.assign(new Error('internal error'),{code:-32603}),Object.assign(new Error('HTTP 500'),{status:500}),new TypeError('boom')]){
  const thrower={async callTool(){throw failure;}};
  await assert.rejects(rejectedByValidation(thrower,args),e=>e===failure,failure.message);
 }
 // Only the InvalidParams error code is converted when the client throws.
 assert.equal(await rejectedByValidation({async callTool(){throw Object.assign(new Error('Invalid params'),{code:INVALID_PARAMS});}},args),true);
});

test('research_start without request_key: two spellings of a query are two jobs, never IDEMPOTENCY_CONFLICT',async t=>{
 const client=await connect(t);
 const first=await client.callTool({name:'research_start',arguments:{query:'storage  latency'}});
 const second=await client.callTool({name:'research_start',arguments:{query:'storage latency'}});
 assert.notEqual(first.isError,true,JSON.stringify(first.content));
 assert.notEqual(second.isError,true,JSON.stringify(second.content));
 assert.notEqual(first.structuredContent.job_id,second.structuredContent.job_id);
 // The same spelling again is the same job.
 assert.equal((await client.callTool({name:'research_start',arguments:{query:'storage latency'}})).structuredContent.job_id,second.structuredContent.job_id);
});
