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
async function connect(t){
 const sessions=new ResearchSessions(storage(t),async()=>assert.fail('start must not dispatch'),()=>1000);
 const server=createServer({PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',LOCAL_COORDINATOR:{async execute(name,args){return {ok:true,value:await sessions.run(args)};}}});
 const [a,b]=InMemoryTransport.createLinkedPair(),client=new Client({name:'research-session-test',version:'1'});
 await server.connect(a);await client.connect(b);
 t.after(async()=>{await client.close();await server.close();});
 return client;
}

test('research_session lists the objectives and stop_when_sufficient inputs',async t=>{
 const client=await connect(t);
 const tool=(await client.listTools()).tools.find(x=>x.name==='research_session');
 const {objectives,stop_when_sufficient}=tool.inputSchema.properties;
 assert.equal(objectives.type,'array');assert.equal(objectives.maxItems,4);assert.equal(objectives.items.maxLength,300);assert.equal(objectives.items.minLength,1);
 assert.equal(stop_when_sufficient.type,'boolean');
 assert.deepEqual(tool.inputSchema.required||[],['action'],'new inputs are optional');
 assert.match(tool.description,/stop_when_sufficient/);assert.match(tool.description,/not truth verification/);
 const published=TOOL_SCHEMA.find(x=>x.name==='research_session');
 assert.deepEqual(published.inputSchema.properties.objectives,objectives,'generated schema is synchronized');
 for(const k of ['stop_criteria','objectives','request_identity'])assert.ok(tool.outputSchema.properties[k],k);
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
});

test('research_session rejects too many objectives and non-boolean stop_when_sufficient',async t=>{
 const client=await connect(t);
 const base={action:'start',request_key:'mcp-research-0003',query:'storage latency'};
 for(const extra of [{objectives:['a','b','c','d','e']},{objectives:['']},{objectives:['x'.repeat(301)]},{objectives:'a'},{stop_when_sufficient:'yes'},{stop_when_sufficient:1}]){
  let rejected=false;
  try{const r=await client.callTool({name:'research_session',arguments:{...base,...extra}});rejected=r.isError===true;}catch{rejected=true;}
  assert.equal(rejected,true,JSON.stringify(extra));
 }
});
