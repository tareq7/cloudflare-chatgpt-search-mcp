import test from 'node:test';
import assert from 'node:assert/strict';
import {runRelease} from '../scripts/cloud-release.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const commit='a'.repeat(40);
function fixture({drift=false,unhealthy=false,concurrent=false,priorRollback=false,unknownInactive=false,failedCommit=commit}={}){
 let active='old',latest=priorRollback||unknownInactive?'failed':'old',activations=[];
 const deployed=(id,message)=>({versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}});
 const resource={bindings:[{name:'OWNER_SESSION_KEY',type:'secret_text'},{name:'SEARCH_COORDINATOR',type:'durable_object_namespace',namespace_id:'fixture'},{name:'RELEASE_COMMIT',type:'plain_text',text:'oldcommit'}],script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],usage_model:'standard'}};
 const old={id:'old',resources:resource};
 const api=async(method,path,body)=>{
  if(method==='GET'&&path==='/deployments')return {deployments:priorRollback&&active==='old'?[deployed('old','Rollback failed Search MCP release'),deployed('failed','Activate verified Search MCP release'),deployed('old','Activate verified Search MCP release')]:[deployed(active,'Activate verified Search MCP release')]};
  if(method==='GET'&&path==='/versions?per_page=1')return {items:[{id:latest}]};
  if(method==='GET'&&path==='/versions/old')return old;
  if(method==='GET'&&path==='/versions/failed')return {id:'failed',annotations:{'workers/message':'Guarded Search MCP cloud release','workers/commit_sha':failedCommit},resources:resource};
  if(method==='GET'&&path==='/versions/new')return {id:'new',resources:{...resource,bindings:resource.bindings.filter(b=>!drift||b.name!=='OWNER_SESSION_KEY').map(b=>b.name==='RELEASE_COMMIT'?{...b,text:commit}:b)}};
  if(method==='POST'&&path.startsWith('/versions?')){
   const meta=JSON.parse(await body.get('metadata').text());
   assert.equal(meta.bindings.find(b=>b.name==='OWNER_SESSION_KEY').type,'inherit');
   assert.equal(meta.bindings.find(b=>b.name==='RELEASE_COMMIT').text,commit);
   latest='new';if(concurrent)active='other';return {id:'new'};
  }
  if(method==='POST'&&path==='/deployments'){active=body.versions[0].version_id;activations.push(active);return {id:'deployment'};}
  throw Error('Unexpected '+method+' '+path);
 };
 const probe=async()=>unhealthy?{version:'old'}:{version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:true,anonymous_blocked:true};
 return {args:{api,probe,commit,exclusiveWriter:true,bytes:new Uint8Array([1,2]),wait:async()=>{}},activations,active:()=>active};
}
test('guarded cloud release checks binding parity and owner health',async()=>{const f=fixture();const r=await runRelease(f.args);assert.equal(r.health_verified,true);assert.deepEqual(f.activations,['new']);assert.equal(f.active(),'new');});
test('health failure rolls back to original version',async()=>{const f=fixture({unhealthy:true});await assert.rejects(runRelease(f.args),/rolled back/);assert.deepEqual(f.activations,['new','old']);assert.equal(f.active(),'old');});
test('binding drift and concurrent deployment fail before activation',async()=>{for(const opts of [{drift:true},{concurrent:true}]){const f=fixture(opts);await assert.rejects(runRelease(f.args),/Binding drift|Concurrent/);assert.deepEqual(f.activations,[]);}});

test('release refuses activation without exclusive deployment writer',async()=>{const f=fixture();await assert.rejects(runRelease({...f.args,exclusiveWriter:false}),/Exclusive deployment writer/);assert.deepEqual(f.activations,[]);});

test('verified previous rollback permits a new guarded upload but unknown inactive version does not',async()=>{
 const f=fixture({priorRollback:true}),events=[];
 const r=await runRelease({...f.args,report:e=>events.push(e)});
 assert.equal(r.health_verified,true);assert.equal(events[0].event,'verified_previous_rollback');assert.deepEqual(f.activations,['new']);
 const unknown=fixture({unknownInactive:true});await assert.rejects(runRelease(unknown.args),/Unactivated or concurrent/);assert.deepEqual(unknown.activations,[]);
});
test('transient readiness propagation is retried without weakening readiness or authorization',async()=>{
 const f=fixture(),events=[];let attempts=0;
 const r=await runRelease({...f.args,report:e=>events.push(e),probe:async()=>{attempts++;return {version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:attempts>=12,anonymous_blocked:true,statuses:{readiness:attempts>=12?200:503}};}});
 assert.equal(r.health_verified,true);assert.equal(attempts,12);assert.equal(events[0].checks.readiness,false);assert.equal(events.at(-1).checks.readiness,true);
});

test('rollback annotations require an exact forty-character lowercase commit SHA',async()=>{
 for(const bad of [commit+'\n',commit+' ',42,commit.slice(1)]){const f=fixture({priorRollback:true,failedCommit:bad});await assert.rejects(runRelease(f.args),/not a recognized guarded release/);assert.deepEqual(f.activations,[]);}
});
