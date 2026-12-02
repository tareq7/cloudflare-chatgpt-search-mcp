import test from 'node:test';
import assert from 'node:assert/strict';
import {runRelease,DO_UPDATE_DELAY_SECONDS,RELEASE_PROBE_INTERVAL_MS,RELEASE_PROBE_ATTEMPTS} from '../scripts/cloud-release.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const commit='a'.repeat(40);
function fixture({drift=false,unhealthy=false,concurrent=false,priorRollback=false,unknownInactive=false,failedCommit=commit,failedMessage='Guarded Search MCP cloud release',rollbackHistory=null}={}){
 let active='old',latest=priorRollback||unknownInactive?'failed':'old',activations=[];
 const deployed=(id,message)=>({versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}});
 const resource={bindings:[{name:'OWNER_SESSION_KEY',type:'secret_text'},{name:'SEARCH_COORDINATOR',type:'durable_object_namespace',namespace_id:'fixture'},{name:'RELEASE_COMMIT',type:'plain_text',text:'oldcommit'}],script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],usage_model:'standard'}};
 const old={id:'old',resources:resource};
 const api=async(method,path,body)=>{
  if(method==='GET'&&path==='/deployments')return {deployments:priorRollback&&active==='old'?(rollbackHistory||[deployed('old','Rollback failed Search MCP release'),deployed('failed','Activate verified Search MCP release'),deployed('old','Activate verified Search MCP release')]):[deployed(active,'Activate verified Search MCP release')]};
  if(method==='GET'&&path==='/versions?per_page=1')return {items:[{id:latest}]};
  if(method==='GET'&&path==='/versions/old')return old;
  if(method==='GET'&&path==='/versions/failed')return {id:'failed',annotations:{'workers/message':failedMessage,'workers/commit_sha':failedCommit},resources:resource};
  if(method==='GET'&&path==='/versions/new')return {id:'new',resources:{...resource,bindings:resource.bindings.filter(b=>!drift||b.name!=='OWNER_SESSION_KEY').map(b=>b.name==='RELEASE_COMMIT'?{...b,text:commit}:b)}};
  if(method==='POST'&&path.startsWith('/versions?')){
   const meta=JSON.parse(await body.get('metadata').text());
   assert.equal(meta.bindings.find(b=>b.name==='OWNER_SESSION_KEY').type,'inherit');
   assert.equal(meta.bindings.find(b=>b.name==='RELEASE_COMMIT').text,commit);
   latest='new';if(concurrent)active='other';return {id:'new'};
  }
  if(method==='POST'&&path==='/deployments'){assert.deepEqual(body.code_update_strategy,{mode:'deferred',max_delay:DO_UPDATE_DELAY_SECONDS});active=body.versions[0].version_id;activations.push(active);return {id:'deployment'};}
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

test('every independent rollback evidence requirement fails closed before upload',async()=>{
 const d=(id,message)=>({versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}});
 const rb=d('old','Rollback failed Search MCP release'), act=d('failed','Activate verified Search MCP release'), old=d('old','Activate verified Search MCP release');
 for(const opts of [
  {rollbackHistory:[rb,act]},
  {rollbackHistory:[d('old','Other rollback'),act,old]},
  {rollbackHistory:[rb,d('failed','Other activation'),old]},
  {rollbackHistory:[rb,d('unrelated','Activate verified Search MCP release'),old]},
  {rollbackHistory:[rb,act,d('unrelated','Activate verified Search MCP release')]},
  {failedMessage:'Unrelated upload'}, {failedCommit:null}, {failedCommit:'g'.repeat(40)}
 ]){
  const f=fixture({priorRollback:true,...opts});
  await assert.rejects(runRelease(f.args),/Unactivated or concurrent|not a recognized guarded release/);
  assert.deepEqual(f.activations,[]);
 }
});
test('persistent readiness or authorization failure cannot activate a release successfully',async()=>{
 for(const missing of ['release_ready','anonymous_blocked']){
  const f=fixture(),events=[];
  await assert.rejects(runRelease({...f.args,report:e=>events.push(e),probe:async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:true,anonymous_blocked:true,[missing]:false,statuses:{readiness:missing==='release_ready'?503:200,anonymous_mcp:missing==='anonymous_blocked'?200:401}})}),/rolled back/);
  assert.deepEqual(f.activations,['new','old']);const probes=events.filter(e=>e.event==='release_probe');assert.equal(probes.length,RELEASE_PROBE_ATTEMPTS);assert.deepEqual(events.filter(e=>e.event!=='release_probe').map(e=>e.event),['rollback_posted']);
  for(const event of probes){assert.ok(Object.values(event.checks).every(v=>typeof v==='boolean'));assert.ok(Object.values(event.statuses).every(Number.isInteger));}
 }
});

test('readiness polling spans the explicit Durable Object deferral plus propagation',async()=>{
 const f=fixture();let elapsed=0;
 assert.equal(DO_UPDATE_DELAY_SECONDS,180);
 assert.ok((RELEASE_PROBE_ATTEMPTS-1)*RELEASE_PROBE_INTERVAL_MS>=(DO_UPDATE_DELAY_SECONDS+90)*1000);
 const result=await runRelease({...f.args,wait:async ms=>{elapsed+=ms;},probe:async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:elapsed>=DO_UPDATE_DELAY_SECONDS*1000+30000,anonymous_blocked:true})});
 assert.equal(result.health_verified,true);assert.ok(elapsed>=210000);assert.deepEqual(f.activations,['new']);
});

test('rollback retries transient POST failures and preserves original health error',async()=>{
 const f=fixture({unhealthy:true});const original=f.args.api;let failures=0;
 f.args.api=async(method,path,body)=>{if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old'&&failures++<2)throw Error('transient API failure');return original(method,path,body);};
 await assert.rejects(runRelease(f.args),/Release health.*rolled back to old/);
 assert.equal(f.active(),'old');assert.equal(failures,3);
});
test('wall-clock probe bound leaves time to rollback even with slow network probes',async()=>{
 const f=fixture();let now=0,probes=0;
 await assert.rejects(runRelease({...f.args,now:()=>now,wait:async ms=>{now+=ms;},probe:async()=>{probes++;now+=10000;return {version:'old'};}}),/rolled back/);
 assert.ok(probes<RELEASE_PROBE_ATTEMPTS);assert.ok(now<=280000);assert.equal(f.active(),'old');
});

// ---- H2: rollback failure paths ----
const healthyProbe=async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:true,anonymous_blocked:true});
test('H2: persistent rollback POST failure reports live version, original cause and manual action',async()=>{
 const f=fixture({unhealthy:true});const original=f.args.api;
 f.args.api=async(method,path,body)=>{if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old')throw Error('Cloudflare POST failed: HTTP 500');return original(method,path,body);};
 const err=await runRelease(f.args).catch(e=>e);
 assert.match(err.message,/^Release health, schema, authorization or readiness verification failed; rollback FAILED/);
 assert.match(err.message,/HTTP 500/);assert.match(err.message,/live version=new/);assert.match(err.message,/manual intervention required/);
 assert.match(err.cause.message,/^Release health/);assert.equal(f.active(),'new');
});
test('H2: unreadable deployment state in the catch path still attempts rollback',async()=>{
 const f=fixture({unhealthy:true});const original=f.args.api;let outage=0,probes=0,rollbackPosts=0;
 f.args.probe=async()=>{if(++probes===RELEASE_PROBE_ATTEMPTS)outage=3;return {version:'old'};};
 f.args.api=async(method,path,body)=>{
  if(method==='GET'&&path==='/deployments'&&outage>0){outage--;throw Error('Cloudflare GET failed: HTTP 503');}
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old')rollbackPosts++;
  return original(method,path,body);
 };
 await assert.rejects(runRelease(f.args),/^Error: Release health.*rolled back to old$/);
 assert.equal(outage,0);assert.equal(rollbackPosts,1);assert.equal(f.active(),'old');
});
test('H2: timed-out activation that applies later is fenced by rollback',async()=>{
 const f=fixture();const original=f.args.api;let pendingLate=false,observations=0;
 f.args.api=async(method,path,body)=>{
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='new'){pendingLate=true;throw Error('The operation was aborted due to timeout');}
  if(method==='GET'&&path==='/deployments'&&pendingLate&&++observations===9){pendingLate=false;await original('POST','/deployments',{code_update_strategy:{mode:'deferred',max_delay:DO_UPDATE_DELAY_SECONDS},versions:[{version_id:'new',percentage:100}]});}
  return original(method,path,body);
 };
 const events=[];
 const err=await runRelease({...f.args,report:e=>events.push(e)}).catch(e=>e);
 assert.match(err.message,/activation outcome not confirmed/);
 assert.match(err.message,/rolled back to old/);
 assert.equal(f.active(),'old');
 assert.ok(events.some(e=>e.event==='rollback_posted'));
 assert.ok(events.some(e=>e.event==='late_activation_fenced'),JSON.stringify(events));
});
test('H2: unconfirmed activation that never applies still posts a fencing rollback and does not loop',async()=>{
 const f=fixture();const original=f.args.api;let waits=0;
 f.args.api=async(method,path,body)=>{if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='new')throw Error('timeout');return original(method,path,body);};
 await assert.rejects(runRelease({...f.args,wait:async()=>{waits++;}}),/activation outcome not confirmed.*rolled back to old/);
 assert.deepEqual(f.activations,['old']);assert.equal(f.active(),'old');assert.ok(waits<40);
});
test('H2: concurrent third-party activation is never overwritten',async()=>{
 const f=fixture({unhealthy:true});const original=f.args.api;let hijack=false;
 f.args.probe=async()=>{hijack=true;return {version:'old'};};
 f.args.api=async(method,path,body)=>{if(hijack&&method==='GET'&&path==='/deployments'){return {deployments:[{versions:[{version_id:'other',percentage:100}]}]};}return original(method,path,body);};
 await assert.rejects(runRelease(f.args),/concurrent activation detected; no rollback attempted; live version=other/);
 assert.deepEqual(f.activations,['new']);
});
test('H2: failures before the activation POST never write to deployments',async()=>{
 const f=fixture();const original=f.args.api;
 f.args.api=async(method,path,body)=>{if(method==='GET'&&path==='/versions/new')throw Error('Cloudflare GET failed: HTTP 502');return original(method,path,body);};
 await assert.rejects(runRelease(f.args),/HTTP 502/);assert.deepEqual(f.activations,[]);
});
test('H2: successful release is unchanged by the fencing logic',async()=>{
 const f=fixture();const r=await runRelease({...f.args,probe:healthyProbe});assert.equal(r.health_verified,true);assert.deepEqual(f.activations,['new']);
});

// ---- H2 (follow-up): bounded re-fence, uncertain observations need a human ----
// Activation POST times out and applies later; the Nth deployment read after that reveals it.
function lateActivation(f,{atObservation=9,beforeLate}={}){
 const original=f.args.api,state={pendingLate:false,observations:0,oldPosts:0,applied:false};
 f.args.api=async(method,path,body)=>{
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='new'&&!state.applied){state.pendingLate=true;throw Error('The operation was aborted due to timeout');}
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old'){state.oldPosts++;if(state.fenceFailure?.(state.oldPosts))throw Error('Cloudflare POST failed: HTTP 500');}
  if(method==='GET'&&path==='/deployments'&&state.pendingLate){
   state.observations++;
   if(state.observations===atObservation){state.pendingLate=false;state.applied=true;await original('POST','/deployments',{code_update_strategy:{mode:'deferred',max_delay:DO_UPDATE_DELAY_SECONDS},versions:[{version_id:'new',percentage:100}]});}
   if(state.observations>=atObservation&&state.readFailure?.(state.observations))throw Error('Cloudflare GET failed: HTTP 503');
   if(state.observations===atObservation&&beforeLate)return beforeLate();
  }
  return original(method,path,body);
 };
 return state;
}
test('H2b: late activation re-fence retries after a failed POST and then succeeds',async()=>{
 const f=fixture(),events=[],state=lateActivation(f);state.fenceFailure=n=>n===2;
 const err=await runRelease({...f.args,report:e=>events.push(e)}).catch(e=>e);
 assert.match(err.message,/^Activation POST failed.*activation outcome not confirmed/);assert.match(err.message,/; rolled back to old$/);
 assert.equal(f.active(),'old');assert.equal(state.oldPosts,3);
 const attempts=events.filter(e=>e.event==='fence_attempt');
 assert.deepEqual(attempts.map(e=>[e.attempt,e.outcome]),[[1,'post_failed'],[2,'confirmed']]);
});
test('H2b: re-fence that never succeeds ends in manual intervention with the live version',async()=>{
 const f=fixture(),events=[],state=lateActivation(f);state.fenceFailure=n=>n>=2;
 const err=await runRelease({...f.args,report:e=>events.push(e)}).catch(e=>e);
 assert.match(err.message,/^Activation POST failed/);assert.match(err.message,/could not be fenced after 3 attempts/);assert.match(err.message,/HTTP 500/);
 assert.match(err.message,/manual intervention required/);assert.match(err.message,/live version=new/);assert.doesNotMatch(err.message,/; rolled back to old$/);
 assert.match(err.cause.message,/^Activation POST failed/);assert.equal(f.active(),'new');
 assert.equal(events.filter(e=>e.event==='fence_attempt').length,3);assert.equal(state.oldPosts,4);
});
test('H2b: unreadable state throughout the settle window is never reported as rolled back',async()=>{
 const f=fixture(),state=lateActivation(f,{atObservation:1e9});state.readFailure=()=>false;
 const original=f.args.api;let restoredSeen=false;
 f.args.api=async(method,path,body)=>{
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old')restoredSeen='posted';
  if(method==='GET'&&path==='/deployments'&&restoredSeen==='after'){throw Error('Cloudflare GET failed: HTTP 503');}
  const r=await original(method,path,body);
  if(method==='GET'&&path==='/deployments'&&restoredSeen==='posted')restoredSeen='after';
  return r;
 };
 const err=await runRelease(f.args).catch(e=>e);
 assert.match(err.message,/^Activation POST failed/);assert.match(err.message,/manual intervention required/);assert.match(err.message,/live version=unknown/);assert.match(err.message,/HTTP 503/);
 assert.doesNotMatch(err.message,/; rolled back to old$/);assert.match(err.cause.message,/^Activation POST failed/);
});
test('H2b: uncertain final observation after a confirmed activation needs manual intervention',async()=>{
 const f=fixture({unhealthy:true});const original=f.args.api;let rollbackPosted=false,readsAfter=0;
 f.args.api=async(method,path,body)=>{
  if(method==='GET'&&path==='/deployments'&&rollbackPosted&&++readsAfter>1)throw Error('Cloudflare GET failed: HTTP 503');
  const r=await original(method,path,body);
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old')rollbackPosted=true;
  return r;
 };
 const err=await runRelease(f.args).catch(e=>e);
 assert.match(err.message,/^Release health, schema, authorization or readiness verification failed/);
 assert.match(err.message,/rollback to old could not be confirmed/);assert.match(err.message,/HTTP 503/);assert.match(err.message,/manual intervention required/);assert.match(err.message,/live version=unknown/);
 assert.doesNotMatch(err.message,/; rolled back to old$/);assert.equal(f.active(),'old');
});
test('H2b: a third-party version appearing in the settle window is never overwritten',async()=>{
 const f=fixture();const original=f.args.api;let pending=false,observations=0,oldPosts=0;
 f.args.api=async(method,path,body)=>{
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='new'){pending=true;throw Error('timeout');}
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old')oldPosts++;
  if(method==='GET'&&path==='/deployments'&&pending&&++observations>=8)return {deployments:[{versions:[{version_id:'other',percentage:100}]}]};
  return original(method,path,body);
 };
 const err=await runRelease(f.args).catch(e=>e);
 assert.match(err.message,/concurrent activation detected after rollback; live version=other/);
 assert.equal(oldPosts,1);assert.deepEqual(f.activations,['old']);
});
test('H2b: a third-party version appearing between fence attempts aborts without another POST',async()=>{
 const f=fixture(),state=lateActivation(f);state.fenceFailure=n=>n===2;
 const original=f.args.api;let hijack=false;
 f.args.api=async(method,path,body)=>{
  if(method==='POST'&&path==='/deployments'&&body.versions[0].version_id==='old'&&state.oldPosts===1)hijack=true;
  if(method==='GET'&&path==='/deployments'&&hijack&&state.oldPosts>=2)return {deployments:[{versions:[{version_id:'other',percentage:100}]}]};
  return original(method,path,body);
 };
 const err=await runRelease(f.args).catch(e=>e);
 assert.match(err.message,/concurrent activation detected during settle window; no further fence attempted; live version=other/);
 assert.equal(state.oldPosts,2);
});

// ---- M5: configuration drift fails closed ----
import {configDrift,stripJsonc,localBindingNames,localBindings,ENVIRONMENT_MANAGED_BINDINGS,VALUE_VERIFIED_VARS,PRODUCTION_MANAGED_VARS,UNAPPLIED_SETTINGS} from '../scripts/cloud-release.mjs';
import {readFileSync} from 'node:fs';
const checkedIn=()=>JSON.parse(stripJsonc(readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8')));
// Realistic production: real values differ from the checked-in placeholders.
const prodBindings=()=>[
 {name:'OAUTH_KV',type:'kv_namespace',namespace_id:'4f1c2a9e8b7d4c3fa0e1d2c3b4a59687'},
 {name:'SEARCH_COORDINATOR',type:'durable_object_namespace',class_name:'SearchCoordinator'},
 {name:'TAVILY_ENABLED',type:'plain_text',text:'0'},
 {name:'GLOBAL_KILL_SWITCH',type:'plain_text',text:'0'},
 {name:'PUBLIC_ORIGIN',type:'plain_text',text:'https://search.example.org'},
 {name:'OWNER_ID',type:'plain_text',text:'owner-7f3a'},
 {name:'AUTH_EPOCH',type:'plain_text',text:'2'},
 {name:'RELEASE_COMMIT',type:'plain_text',text:'abc'},
 {name:'RELEASE_READINESS_SHA256',type:'secret_text'},
 {name:'OWNER_SESSION_KEY',type:'secret_text'}
];
const prod=(bindings=prodBindings(),runtime={})=>({resources:{bindings,script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['global_fetch_strictly_public','nodejs_compat'],usage_model:'standard',...runtime}}});
const withBinding=(name,patch)=>prodBindings().map(b=>b.name===name?{...b,...patch}:b);
const without=name=>prodBindings().filter(b=>b.name!==name);
test('M5: committed wrangler.jsonc parses and matches a realistic production with placeholder differences',()=>{
 const cfg=checkedIn();
 assert.equal(cfg.vars.OWNER_ID,'primary-owner');assert.equal(cfg.vars.AUTH_EPOCH,'2');
 assert.deepEqual(configDrift(cfg,prod(),{productionMigrationTag:'owner-security-v1'}),[]);
 assert.ok(localBindingNames(cfg).includes('SEARCH_COORDINATOR'));assert.deepEqual(localBindings(cfg).unsupported,[]);
});
test('M5: environment-managed set is explicit and placeholder values never cause drift',()=>{
 assert.deepEqual(Object.keys(ENVIRONMENT_MANAGED_BINDINGS).sort(),['OAUTH_KV','OWNER_ID','PUBLIC_ORIGIN','RELEASE_COMMIT','RELEASE_READINESS_SHA256']);
 assert.deepEqual([...VALUE_VERIFIED_VARS],['AUTH_EPOCH','GLOBAL_KILL_SWITCH']);
 assert.deepEqual(Object.keys(PRODUCTION_MANAGED_VARS).sort(),['ALLOW_PAID_WEBSEARCH','BRAVE_FREE_ACCOUNT_CONFIRMED','ENABLE_BING_RSS','JINA_RERANK_MODEL','SERPAPI_ENABLED','TAVILY_ENABLED','TAVILY_FREE_ACCOUNT_CONFIRMED','TAVILY_VERIFIED_ADDON_CREDITS','WEBSEARCH_GATEWAY_ID']);
 assert.ok(Object.isFrozen(PRODUCTION_MANAGED_VARS));
 const cfg=checkedIn();
 for(const [name,patch] of [['OWNER_ID',{text:'someone-else'}],['PUBLIC_ORIGIN',{text:'https://other.example.net'}],['OAUTH_KV',{namespace_id:'ffffffffffffffffffffffffffffffff'}]])
  assert.deepEqual(configDrift(cfg,prod(withBinding(name,patch))),[],name);
 // Presence and compatible type are still required for locally declared managed bindings.
 assert.match(configDrift(cfg,prod(without('OWNER_ID'))).join(),/bindings missing in production: OWNER_ID/);
 assert.match(configDrift(cfg,prod(withBinding('OAUTH_KV',{type:'plain_text',text:'x'}))).join(),/binding type mismatch: OAUTH_KV/);
 assert.match(configDrift(cfg,prod(withBinding('PUBLIC_ORIGIN',{type:'secret_text'}))).join(),/binding type mismatch: PUBLIC_ORIGIN/);
 assert.deepEqual(configDrift(cfg,prod(withBinding('OWNER_ID',{type:'secret_text',text:undefined}))),[],'OWNER_ID may be a secret in production');
});
test('M5: security vars are verified by value against production plain_text bindings',()=>{
 const cfg=checkedIn();
 assert.match(configDrift({...cfg,vars:{...cfg.vars,AUTH_EPOCH:'2'}},prod(withBinding('AUTH_EPOCH',{text:'1'}))).join(),/security var AUTH_EPOCH local="2" production="1"/);
 assert.match(configDrift(cfg,prod(withBinding('GLOBAL_KILL_SWITCH',{text:'1'}))).join(),/security var GLOBAL_KILL_SWITCH local="0" production="1"/);
 assert.match(configDrift(cfg,prod(withBinding('AUTH_EPOCH',{type:'secret_text',text:undefined}))).join(),/binding type mismatch: AUTH_EPOCH/);
 assert.match(configDrift({...cfg,vars:{...cfg.vars,GLOBAL_KILL_SWITCH:true}},prod(withBinding('GLOBAL_KILL_SWITCH',{type:'json',json:false}))).join(),/security var GLOBAL_KILL_SWITCH local=true production=false/);
});
test('M5: compat date, flags, new bindings and migrations are reported as drift',()=>{
 const cfg=checkedIn(),tag='owner-security-v1';
 assert.match(configDrift({...cfg,compatibility_date:'2026-12-01'},prod()).join(),/compatibility_date local=2026-12-01 production=2026-10-07/);
 assert.match(configDrift({...cfg,compatibility_flags:['nodejs_compat']},prod()).join(),/compatibility_flags/);
 assert.match(configDrift({...cfg,vars:{...cfg.vars,NEW_FLAG:'1'}},prod()).join(),/bindings missing in production: NEW_FLAG/);
 assert.match(configDrift({...cfg,migrations:[...cfg.migrations,{tag:'v2'}]},prod(),{productionMigrationTag:tag}).join(),/durable_object_migration local=v2 production=owner-security-v1/);
 assert.deepEqual(configDrift({...cfg,migrations:[...cfg.migrations,{tag:'v2'}]},prod()),[],'unknown production tag is reported separately, not as drift');
 assert.deepEqual(configDrift(undefined,prod()),[],'callers that pass no config keep previous behaviour');
 assert.match(configDrift({...cfg,usage_model:'bundled'},prod()).join(),/usage_model local=bundled production=standard/);
});
test('M5: omitted runtime fields use explicit semantics',()=>{
 const {compatibility_date,compatibility_flags,usage_model,...rest}=checkedIn();
 // compatibility_date omitted while production has one -> drift
 assert.match(configDrift({...rest,compatibility_flags},prod()).join(),/compatibility_date local=\(omitted\) production=2026-10-07/);
 // flags omitted -> compared as [] -> drift when production has flags, none when it has none
 assert.match(configDrift({...rest,compatibility_date},prod()).join(),/compatibility_flags local=\(omitted: none\) production=global_fetch_strictly_public,nodejs_compat/);
 assert.deepEqual(configDrift({...rest,compatibility_date},prod(prodBindings(),{compatibility_flags:undefined})),[]);
 assert.deepEqual(configDrift({...rest,compatibility_date},prod(prodBindings(),{compatibility_flags:[]})),[]);
 // flags declared but production omits them -> drift
 assert.match(configDrift({...rest,compatibility_date,compatibility_flags},prod(prodBindings(),{compatibility_flags:undefined})).join(),/compatibility_flags/);
 // usage_model omitted -> not compared (no invented default)
 assert.deepEqual(configDrift({...rest,compatibility_date,compatibility_flags},prod(prodBindings(),{usage_model:'unbound'})),[]);
});
test('M5: unknown binding-bearing and unrecognised sections fail closed',()=>{
 const cfg=checkedIn();
 for(const key of ['analytics_engine_datasets_x','unsafe','wasm_modules','text_blobs','data_blobs','tail_consumers','env','assets','limits','placement','triggers','vpc_services','ratelimits']){
  assert.match(configDrift({...cfg,[key]:{}},prod()).join(),new RegExp('unsupported config section: '+key+'(;|$)'),key);
 }
 assert.match(configDrift({...cfg,durable_objects:{...cfg.durable_objects,extra:1}},prod()).join(),/unsupported config section: durable_objects\.extra/);
 assert.match(configDrift({...cfg,queues:{producers:[],extra:1}},prod()).join(),/unsupported config section: queues\.extra/);
 assert.match(configDrift({...cfg,kv_namespaces:{}},prod()).join(),/unsupported config section: kv_namespaces/);
 // Build/bundling settings are allowed; routes, observability, logpush and
 // queue consumers are never applied by a code-only release and are rejected.
 assert.deepEqual(configDrift({...cfg,minify:true,build:{command:'x'},rules:[]},prod()),[]);
 assert.deepEqual([...UNAPPLIED_SETTINGS],['route','routes','observability','logpush']);
 for(const [key,value] of [['routes',[{pattern:'x.example.org/*'}]],['route','x.example.org/*'],['observability',{enabled:true}],['logpush',true]])
  assert.match(configDrift({...cfg,[key]:value},prod()).join(),new RegExp('unsupported config section: '+key+' \\(not applied by a code-only release\\)'),key);
 assert.match(configDrift({...cfg,queues:{consumers:[{queue:'q'}]}},prod()).join(),/unsupported config section: queues\.consumers \(not applied by a code-only release\)/);
 assert.deepEqual(configDrift({...cfg,queues:{producers:[]}},prod()),[]);
});
test('M5: known binding sections are name- and type-aware',()=>{
 const cfg={...checkedIn(),ai:{binding:'AI'},browser:{binding:'BROWSER'},analytics_engine_datasets:[{binding:'AE'}],vectorize:[{binding:'VEC'}],hyperdrive:[{binding:'HD'}],mtls_certificates:[{binding:'MTLS'}],dispatch_namespaces:[{binding:'DISPATCH'}],send_email:[{name:'MAIL'}],workflows:[{binding:'WF'}],version_metadata:{binding:'VM'},images:{binding:'IMG'},secrets_store_secrets:[{binding:'SS'}],pipelines:[{binding:'PIPE'}],r2_buckets:[{binding:'R2'}],d1_databases:[{binding:'DB'}],services:[{binding:'SVC'}],queues:{producers:[{binding:'Q'}]}};
 const expected={AI:'ai',BROWSER:'browser',AE:'analytics_engine',VEC:'vectorize',HD:'hyperdrive',MTLS:'mtls_certificate',DISPATCH:'dispatch_namespace',MAIL:'send_email',WF:'workflow',VM:'version_metadata',IMG:'images',SS:'secrets_store_secret',PIPE:'pipelines',R2:'r2_bucket',DB:'d1',SVC:'service',Q:'queue'};
 const extra=Object.entries(expected).map(([name,type])=>({name,type}));
 assert.deepEqual(localBindings(cfg).unsupported,[]);
 assert.deepEqual(configDrift(cfg,prod([...prodBindings(),...extra])),[]);
 assert.match(configDrift(cfg,prod(prodBindings())).join(),/bindings missing in production: AE,AI,BROWSER,DB,DISPATCH,HD,IMG,MAIL,MTLS,PIPE,Q,R2,SS,SVC,VEC,VM,WF/);
 assert.match(configDrift(cfg,prod([...prodBindings(),...extra.map(b=>b.name==='AI'?{name:'AI',type:'plain_text',text:'x'}:b)])).join(),/binding type mismatch: AI local=ai production=plain_text/);
 assert.match(configDrift({...cfg,vars:{...cfg.vars,NEW_VAR:'x'}},prod([...prodBindings(),...extra,{name:'NEW_VAR',type:'secret_text'}])).join(),/binding type mismatch: NEW_VAR local=plain_text production=secret_text/);
});
test('M5: bindings removed locally are detected, except managed and secret ones',()=>{
 const cfg=checkedIn();
 const extra=[{name:'OLD_SERVICE',type:'service'},{name:'LEGACY_FLAG',type:'plain_text',text:'1'},{name:'API_KEY',type:'secret_text'},{name:'SIGNING',type:'secret_key'}];
 const drift=configDrift(cfg,prod([...prodBindings(),...extra]));
 assert.deepEqual(drift,['bindings removed locally: LEGACY_FLAG,OLD_SERVICE']);
 const {durable_objects,...noDo}=cfg;
 assert.match(configDrift(noDo,prod()).join(),/bindings removed locally: SEARCH_COORDINATOR/);
 const {OWNER_ID,PUBLIC_ORIGIN,...vars}=cfg.vars;
 assert.deepEqual(configDrift({...cfg,vars,kv_namespaces:[]},prod()),[],'managed bindings may be absent locally');
});
// Actual production shape (read-only observation, values redacted except the
// non-secret flags the policy depends on). Placeholder ids/origins are fakes.
const actualProduction=()=>[
 {name:'ALLOW_PAID_WEBSEARCH',type:'plain_text',text:'<redacted>'},
 {name:'AUTH_EPOCH',type:'plain_text',text:'2'},
 {name:'BRAVE_FREE_ACCOUNT_CONFIRMED',type:'plain_text',text:'<redacted>'},
 {name:'ENABLE_BING_RSS',type:'plain_text',text:'<redacted>'},
 {name:'GLOBAL_KILL_SWITCH',type:'plain_text',text:'0'},
 {name:'JINA_RERANK_MODEL',type:'plain_text',text:'<redacted>'},
 {name:'OAUTH_KV',type:'kv_namespace',namespace_id:'<redacted>'},
 {name:'OWNER_ID',type:'plain_text',text:'<redacted>'},
 {name:'PUBLIC_ORIGIN',type:'plain_text',text:'https://redacted.example.org'},
 {name:'RELEASE_COMMIT',type:'plain_text',text:'<redacted>'},
 {name:'RELEASE_READINESS_SHA256',type:'secret_text'},
 {name:'SEARCH_COORDINATOR',type:'durable_object_namespace',class_name:'SearchCoordinator'},
 {name:'SERPAPI_ENABLED',type:'plain_text',text:'<redacted>'},
 {name:'TAVILY_ENABLED',type:'plain_text',text:'1'},
 {name:'TAVILY_FREE_ACCOUNT_CONFIRMED',type:'plain_text',text:'<redacted>'},
 {name:'TAVILY_VERIFIED_ADDON_CREDITS',type:'plain_text',text:'<redacted>'},
 {name:'WEBSEARCH_GATEWAY_ID',type:'plain_text',text:'<redacted>'},
 {name:'TAVILY_API_KEY',type:'secret_text'},{name:'JINA_API_KEY',type:'secret_text'},{name:'OWNER_SESSION_KEY',type:'secret_text'}
];
const actualWith=(name,patch)=>actualProduction().map(b=>b.name===name?{...b,...patch}:b);
test('production-managed: actual redacted production shape has no drift and values are inherited, never changed',async()=>{
 const cfg=checkedIn();assert.equal(cfg.vars.TAVILY_ENABLED,'0','repo keeps its placeholder');
 assert.deepEqual(configDrift(cfg,prod(actualProduction()),{productionMigrationTag:'owner-security-v1'}),[]);
 // End to end: upload metadata inherits every binding (Tavily stays '1'); only RELEASE_COMMIT is set.
 const before={id:'old',resources:{bindings:actualProduction(),script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat','global_fetch_strictly_public'],usage_model:'standard'}}};
 let meta,activated=[];
 const api=async(m,p,b)=>{
  if(m==='GET'&&p==='/deployments')return {deployments:[{versions:[{version_id:activated.at(-1)||'old',percentage:100}]}]};
  if(m==='GET'&&p==='/versions?per_page=1')return {items:[{id:meta?'new':'old'}]};
  if(m==='GET'&&p==='/versions/old')return before;
  if(m==='GET'&&p==='/versions/new')return {id:'new',resources:{...before.resources,bindings:before.resources.bindings.map(x=>x.name==='RELEASE_COMMIT'?{...x,text:commit}:x)}};
  if(m==='POST'&&p.startsWith('/versions?')){meta=JSON.parse(await b.get('metadata').text());return {id:'new'};}
  if(m==='POST'&&p==='/deployments'){activated.push(b.versions[0].version_id);return {};}
  throw Error('Unexpected '+m+' '+p);
 };
 const probe=async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:true,anonymous_blocked:true});
 const r=await runRelease({api,probe,commit,exclusiveWriter:true,bytes:new Uint8Array([1]),wait:async()=>{},localConfig:cfg,productionMigrationTag:'owner-security-v1'});
 assert.equal(r.health_verified,true);assert.equal(r.bindings_preserved,actualProduction().length);
 for(const x of meta.bindings)assert.deepEqual(x,x.name==='RELEASE_COMMIT'?{name:x.name,type:'plain_text',text:commit}:{name:x.name,type:'inherit'});
 assert.equal(meta.compatibility_date,'2026-10-07');assert.equal(meta.usage_model,'standard');
 assert.deepEqual(activated,['new']);
});
test('production-managed: fail-closed intent policy and security checks on the actual shape',()=>{
 const cfg=checkedIn(),P=b=>prod(b);
 // A production TAVILY_ENABLED='0' is also accepted with the placeholder.
 assert.deepEqual(configDrift(cfg,P(actualWith('TAVILY_ENABLED',{text:'0'}))),[]);
 // Local non-placeholder intent that differs from production fails closed; equal intent is accepted.
 const on={...cfg,vars:{...cfg.vars,TAVILY_ENABLED:'1'}};
 assert.match(configDrift(on,P(actualWith('TAVILY_ENABLED',{text:'0'}))).join(),/production-managed var TAVILY_ENABLED declares a non-placeholder local value/);
 assert.deepEqual(configDrift(on,P(actualProduction())),[]);
 assert.match(configDrift({...cfg,vars:{...cfg.vars,TAVILY_ENABLED:true}},P(actualProduction())).join(),/binding type mismatch: TAVILY_ENABLED local=json production=plain_text/);
 assert.match(configDrift({...cfg,vars:{...cfg.vars,SERPAPI_ENABLED:'1'}},P(actualProduction())).join(),/production-managed var SERPAPI_ENABLED declares a non-placeholder local value/);
 // Production values outside the allowed set or with the wrong type fail closed; values are never printed.
 const bad=configDrift(cfg,P(actualWith('TAVILY_ENABLED',{text:'yes'}))).join();
 assert.match(bad,/production-managed var TAVILY_ENABLED has a value outside the allowed set \(value not shown\)/);assert.doesNotMatch(bad,/yes/);
 assert.match(configDrift(cfg,P(actualWith('TAVILY_ENABLED',{type:'secret_text',text:undefined}))).join(),/binding type mismatch: TAVILY_ENABLED/);
 assert.match(configDrift(cfg,P(actualWith('JINA_RERANK_MODEL',{type:'secret_text',text:undefined}))).join(),/binding type mismatch: JINA_RERANK_MODEL local=\(production-managed\) plain_text production=secret_text/);
 for(const d of [configDrift(cfg,P(actualProduction())),configDrift(on,P(actualWith('TAVILY_ENABLED',{text:'0'})))])assert.doesNotMatch(d.join(),/redacted/);
 // AUTH_EPOCH and GLOBAL_KILL_SWITCH remain value-verified.
 assert.match(configDrift(cfg,P(actualWith('AUTH_EPOCH',{text:'3'}))).join(),/security var AUTH_EPOCH local="2" production="3"/);
 assert.match(configDrift(cfg,P(actualWith('GLOBAL_KILL_SWITCH',{text:'1'}))).join(),/security var GLOBAL_KILL_SWITCH local="0" production="1"/);
 // Unknown unmanaged plain-text or resource bindings remain prohibited; secrets are still ignored.
 assert.deepEqual(configDrift(cfg,P([...actualProduction(),{name:'SURPRISE_FLAG',type:'plain_text',text:'1'},{name:'EXTRA_KV',type:'kv_namespace'},{name:'NEW_SECRET',type:'secret_text'}])),['bindings removed locally: EXTRA_KV,SURPRISE_FLAG']);
 // Runtime and migration remain verified on the actual shape.
 assert.match(configDrift({...cfg,compatibility_date:'2026-12-01'},P(actualProduction())).join(),/compatibility_date/);
 assert.match(configDrift(cfg,P(actualProduction()),{productionMigrationTag:'other'}).join(),/durable_object_migration local=owner-security-v1 production=other/);
});
test('M5: drift blocks the release before any upload or activation',async()=>{
 const f=fixture();let uploads=0;const original=f.args.api;f.args.api=async(m,p,b)=>{if(m==='POST')uploads++;return original(m,p,b);};
 await assert.rejects(runRelease({...f.args,localConfig:{compatibility_date:'2027-01-01'}}),/wrangler\.jsonc differs from production.*No production changes made/);
 assert.equal(uploads,0);assert.deepEqual(f.activations,[]);
});
test('M5: unverifiable migration state is reported but does not block',async()=>{
 const f=fixture(),events=[];
 const r=await runRelease({...f.args,report:e=>events.push(e),localConfig:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],durable_objects:{bindings:[{name:'SEARCH_COORDINATOR',class_name:'SearchCoordinator'}]},migrations:[{tag:'owner-security-v1'}]}});
 assert.equal(r.health_verified,true);assert.ok(events.some(e=>e.event==='migration_state_unverified'));
});
test('M5: stripJsonc keeps comment-like text inside strings',()=>{
 assert.deepEqual(JSON.parse(stripJsonc('{"a":"http://x/*y*/", // c\n /* b */ "b":[1,2,],}')),{a:'http://x/*y*/',b:[1,2]});
});
test('M5: stripJsonc removes trailing commas only outside strings',()=>{
 const parse=t=>JSON.parse(stripJsonc(t));
 assert.deepEqual(parse('{"a":",}","b":", ]","c":"x,\\n}",}'),{a:',}',b:', ]',c:'x,\n}'});
 assert.deepEqual(parse('{"a":"//","b":"/*","c":"*/","d":"say \\"hi,}\\" // no", }'),{a:'//',b:'/*',c:'*/',d:'say "hi,}" // no'});
 assert.deepEqual(parse('{"a":"\\\\",}'),{a:'\\'},'escaped backslash before the closing quote');
 assert.deepEqual(parse('{"a":1, // trailing\n}'),{a:1});
 assert.deepEqual(parse('{"a":1, /* c */ }'),{a:1});
 assert.deepEqual(parse('{"a":[1,2, // x\n /* y */ ], /* z */ // w\n}'),{a:[1,2]});
 assert.deepEqual(parse('{"a":{"b":[{"c":1,},{"d":[2,3,],},],},"e":",",}'),{a:{b:[{c:1},{d:[2,3]}]},e:','});
 assert.deepEqual(parse('[1,\n2,\n]'),[1,2]);
 assert.deepEqual(parse('{"a":"1,"\n,"b":2}'),{a:'1,',b:2},'a comma before another key is kept');
});
