import test from 'node:test';
import assert from 'node:assert/strict';
import {runRelease,DO_UPDATE_DELAY_SECONDS,RELEASE_PROBE_INTERVAL_MS,RELEASE_PROBE_ATTEMPTS} from '../scripts/cloud-release.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const commit='a'.repeat(40);
// The declared configuration the fixture's production matches (no vars: nothing non-managed to compare).
// GLOBAL_KILL_SWITCH is declared and explicitly "0" in production: a release fails closed when it is missing or ambiguous.
const fixtureConfig=()=>({compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],vars:{GLOBAL_KILL_SWITCH:'0'},durable_objects:{bindings:[{name:'SEARCH_COORDINATOR',class_name:'SearchCoordinator'}]},migrations:[{tag:'owner-security-v1'}]});
function fixture({drift=false,unhealthy=false,concurrent=false,priorRollback=false,unknownInactive=false,failedCommit=commit,failedMessage='Guarded Search MCP cloud release',rollbackHistory=null}={}){
 let active='old',latest=priorRollback||unknownInactive?'failed':'old',activations=[];
 const deployed=(id,message)=>({versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}});
 const resource={bindings:[{name:'OWNER_SESSION_KEY',type:'secret_text'},{name:'SEARCH_COORDINATOR',type:'durable_object_namespace',namespace_id:'fixture',class_name:'SearchCoordinator'},{name:'RELEASE_COMMIT',type:'plain_text',text:'oldcommit'},{name:'GLOBAL_KILL_SWITCH',type:'plain_text',text:'0'}],script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],usage_model:'standard'}};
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
 return {args:{api,probe,commit,exclusiveWriter:true,bytes:new Uint8Array([1,2]),wait:async()=>{},localConfig:fixtureConfig(),readMigrationTag:async()=>'owner-security-v1'},activations,active:()=>active,setActive:v=>{active=v;}};
}
test('guarded cloud release checks binding parity and owner health',async()=>{const f=fixture();const r=await runRelease(f.args);assert.equal(r.health_verified,true);assert.deepEqual(f.activations,['new']);assert.equal(f.active(),'new');});
test('health failure rolls back to original version',async()=>{const f=fixture({unhealthy:true});await assert.rejects(runRelease(f.args),/rolled back/);assert.deepEqual(f.activations,['new','old']);assert.equal(f.active(),'old');});
test('binding drift and concurrent deployment fail before activation',async()=>{for(const opts of [{drift:true},{concurrent:true}]){const f=fixture(opts);await assert.rejects(runRelease(f.args),/Binding drift|Concurrent/);assert.deepEqual(f.activations,[]);}});

test('release refuses activation without exclusive deployment writer',async()=>{const f=fixture();await assert.rejects(runRelease({...f.args,exclusiveWriter:false}),/Exclusive deployment writer/);assert.deepEqual(f.activations,[]);});

test('verified previous rollback permits a new guarded upload but unknown inactive version does not',async()=>{
 const f=fixture({priorRollback:true}),events=[];
 const r=await runRelease({...f.args,report:e=>events.push(e)});
 assert.equal(r.health_verified,true);assert.equal(events[0].event,'verified_previous_rollback');assert.ok(events.some(e=>e.event==='migration_tag_verified'));assert.deepEqual(f.activations,['new']);
 const unknown=fixture({unknownInactive:true});await assert.rejects(runRelease(unknown.args),/Unactivated or concurrent/);assert.deepEqual(unknown.activations,[]);
});
test('transient readiness propagation is retried without weakening readiness or authorization',async()=>{
 const f=fixture(),events=[];let attempts=0;
 const r=await runRelease({...f.args,report:e=>events.push(e),probe:async()=>{attempts++;return {version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:attempts>=12,anonymous_blocked:true,statuses:{readiness:attempts>=12?200:503}};}});
 assert.equal(r.health_verified,true);assert.equal(attempts,12);const probes=events.filter(e=>e.event==='release_probe');assert.equal(probes[0].checks.readiness,false);assert.equal(probes.at(-1).checks.readiness,true);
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
  assert.deepEqual(f.activations,['new','old']);const probes=events.filter(e=>e.event==='release_probe');assert.equal(probes.length,RELEASE_PROBE_ATTEMPTS);assert.deepEqual(events.filter(e=>e.event!=='release_probe').map(e=>e.event),['migration_tag_verified','rollback_posted']);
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
 assert.deepEqual(Object.keys(PRODUCTION_MANAGED_VARS).sort(),['ALLOW_PAID_WEBSEARCH','BRAVE_FREE_ACCOUNT_CONFIRMED','ENABLE_BING_RSS','JINA_RERANK_MODEL','SEC_CONTACT_EMAIL','SERPAPI_ENABLED','TAVILY_ENABLED','TAVILY_FREE_ACCOUNT_CONFIRMED','TAVILY_VERIFIED_ADDON_CREDITS','TOOL_PROFILE','WEBSEARCH_GATEWAY_ID']);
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
 const cfg={...checkedIn(),ai:{binding:'AI'},browser:{binding:'BROWSER'},analytics_engine_datasets:[{binding:'AE'}],vectorize:[{binding:'VEC'}],hyperdrive:[{binding:'HD'}],mtls_certificates:[{binding:'MTLS'}],dispatch_namespaces:[{binding:'DISPATCH'}],send_email:[{name:'MAIL'}],workflows:[{binding:'WF'}],version_metadata:{binding:'VM'},images:{binding:'IMG'},secrets_store_secrets:[{binding:'SS'}],pipelines:[{binding:'PIPE'}],r2_buckets:[{binding:'R2'}],d1_databases:[{binding:'DB'}],services:[{binding:'SVC',service:'target'}],queues:{producers:[{binding:'Q'}]}};
 const expected={AI:'ai',BROWSER:'browser',AE:'analytics_engine',VEC:'vectorize',HD:'hyperdrive',MTLS:'mtls_certificate',DISPATCH:'dispatch_namespace',MAIL:'send_email',WF:'workflow',VM:'version_metadata',IMG:'images',SS:'secrets_store_secret',PIPE:'pipelines',R2:'r2_bucket',DB:'d1',SVC:'service',Q:'queue'};
 const extra=Object.entries(expected).map(([name,type])=>({name,type,...(name==='SVC'?{service:'target'}:{})}));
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
 const r=await runRelease({api,probe,commit,exclusiveWriter:true,bytes:new Uint8Array([1]),wait:async()=>{},localConfig:cfg,readMigrationTag:async()=>'owner-security-v1'});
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
// ---- PR52 P1: declared config, production migration tag gate, rollbackProbe fencing ----
import {verifyMigrationTag,migrationTagReader,formatError} from '../scripts/cloud-release.mjs';
import {spawnSync} from 'node:child_process';
// The nine vars from PR55 plus TOOL_PROFILE and SEC_CONTACT_EMAIL (v1.14.0).
const MANAGED=['ALLOW_PAID_WEBSEARCH','BRAVE_FREE_ACCOUNT_CONFIRMED','ENABLE_BING_RSS','JINA_RERANK_MODEL','SEC_CONTACT_EMAIL','SERPAPI_ENABLED','TAVILY_ENABLED','TAVILY_FREE_ACCOUNT_CONFIRMED','TAVILY_VERIFIED_ADDON_CREDITS','TOOL_PROFILE','WEBSEARCH_GATEWAY_ID'];
const withVar=(name,value)=>({...checkedIn(),vars:{...checkedIn().vars,[name]:value}});
const withBindings=(extra,names=[])=>[...prodBindings().filter(b=>!names.includes(b.name)),...extra];
// Counts uploads (POST /versions) and activations so a gate can be proven to run first.
function counted(f){const calls={uploads:0,posts:0};const inner=f.args.api;f.args.api=async(m,p,b)=>{if(m==='POST'&&p.startsWith('/versions?'))calls.uploads++;if(m==='POST')calls.posts++;return inner(m,p,b);};return calls;}
test('PR52-1: the production-managed vars from PR55 are unchanged; TOOL_PROFILE and SEC_CONTACT_EMAIL are added',()=>{
 assert.equal(Object.keys(PRODUCTION_MANAGED_VARS).length,11);
 assert.deepEqual(Object.keys(PRODUCTION_MANAGED_VARS).sort(),MANAGED);
 assert.ok(Object.isFrozen(PRODUCTION_MANAGED_VARS));
 assert.deepEqual(PRODUCTION_MANAGED_VARS.TAVILY_ENABLED,{placeholder:'0',values:['0','1']});
 assert.deepEqual(PRODUCTION_MANAGED_VARS.TOOL_PROFILE,{values:['core','extended','full']});
 assert.deepEqual(PRODUCTION_MANAGED_VARS.SEC_CONTACT_EMAIL,{types:['plain_text','secret_text']});
 for(const n of MANAGED.filter(n=>!['TAVILY_ENABLED','TOOL_PROFILE','SEC_CONTACT_EMAIL'].includes(n)))assert.deepEqual(PRODUCTION_MANAGED_VARS[n],{});
});
test('PR52-1: managed vars stay exempt from the declared-vs-remote comparison',()=>{
 // TAVILY_ENABLED differs from production by value (placeholder '0' vs live '1'): still no drift.
 assert.deepEqual(configDrift(checkedIn(),prod(withBindings([],[]).map(b=>b.name==='TAVILY_ENABLED'?{...b,text:'1'}:b))),[]);
 // Every managed name declared with its production value is accepted; none is value-compared.
 const live=n=>n==='TAVILY_ENABLED'?'1':n==='TOOL_PROFILE'?'full':'live-'+n;
 const bindings=[...prodBindings().filter(b=>!MANAGED.includes(b.name)),...MANAGED.map(name=>({name,type:'plain_text',text:live(name)}))];
 const vars={...checkedIn().vars};for(const n of MANAGED)vars[n]=live(n);
 assert.deepEqual(configDrift({...checkedIn(),vars},prod(bindings)),[]);
 // They keep their PR55 meaning: a non-placeholder local value that production does not hold is still unapplied intent.
 assert.match(configDrift(withVar('SERPAPI_ENABLED','1'),prod(withBindings([{name:'SERPAPI_ENABLED',type:'plain_text',text:'0'}]))).join(),/production-managed var SERPAPI_ENABLED declares a non-placeholder local value/);
 // TOOL_PROFILE set only in production is inherited; a value outside core/extended/full fails closed without printing it.
 for(const value of ['core','extended','full'])assert.deepEqual(configDrift(checkedIn(),prod(withBindings([{name:'TOOL_PROFILE',type:'plain_text',text:value}]))),[],value);
 const bad=configDrift(checkedIn(),prod(withBindings([{name:'TOOL_PROFILE',type:'plain_text',text:'everything'}]))).join();
 assert.match(bad,/production-managed var TOOL_PROFILE has a value outside the allowed set \(value not shown\)/);assert.doesNotMatch(bad,/everything/);
});
test('PR52-1: a non-managed var value mismatch is drift (value never printed)',()=>{
 const d=configDrift(withVar('CUSTOM_FLAG','local-secretish'),prod(withBindings([{name:'CUSTOM_FLAG',type:'plain_text',text:'remote-value'}]))).join();
 assert.match(d,/var CUSTOM_FLAG value differs from production/);assert.doesNotMatch(d,/local-secretish|remote-value/);
 assert.deepEqual(configDrift(withVar('CUSTOM_FLAG','same'),prod(withBindings([{name:'CUSTOM_FLAG',type:'plain_text',text:'same'}]))),[]);
 assert.match(configDrift(withVar('CUSTOM_JSON',{a:1}),prod(withBindings([{name:'CUSTOM_JSON',type:'json',json:{a:2}}]))).join(),/var CUSTOM_JSON value differs/);
 assert.deepEqual(configDrift(withVar('CUSTOM_JSON',{a:1,b:[1]}),prod(withBindings([{name:'CUSTOM_JSON',type:'json',json:{b:[1],a:1}}]))),[]);
 assert.match(configDrift(withVar('AUTH_EPOCH','9'),prod()).join(),/security var AUTH_EPOCH local="9" production="2"/);
});
test('PR52-1: a non-managed var type mismatch is drift (plain_text vs json vs secret_text)',()=>{
 assert.match(configDrift(withVar('CUSTOM_FLAG','1'),prod(withBindings([{name:'CUSTOM_FLAG',type:'json',json:'1'}]))).join(),/var CUSTOM_FLAG type local=plain_text production=json/);
 assert.match(configDrift(withVar('CUSTOM_FLAG',1),prod(withBindings([{name:'CUSTOM_FLAG',type:'plain_text',text:'1'}]))).join(),/var CUSTOM_FLAG type local=json production=plain_text/);
 assert.match(configDrift(withVar('CUSTOM_FLAG','x'),prod(withBindings([{name:'CUSTOM_FLAG',type:'secret_text'}]))).join(),/var CUSTOM_FLAG type local=plain_text production=secret_text/);
 assert.match(configDrift(withVar('CUSTOM_FLAG','x'),prod(withBindings([]))).join(),/bindings missing in production: CUSTOM_FLAG/);
});
test('PR52-1: Durable Object class_name and script_name mismatches, missing and extra remote bindings are drift',()=>{
 const cfg=checkedIn();
 assert.match(configDrift(cfg,prod(withBinding('SEARCH_COORDINATOR',{class_name:'OtherClass'}))).join(),/durable object binding SEARCH_COORDINATOR class_name local=SearchCoordinator production=OtherClass/);
 assert.match(configDrift(cfg,prod(withBinding('SEARCH_COORDINATOR',{script_name:'other-worker'}))).join(),/durable object binding SEARCH_COORDINATOR script_name local=\(none\) production=other-worker/);
 const scripted={...cfg,durable_objects:{bindings:[{name:'SEARCH_COORDINATOR',class_name:'SearchCoordinator',script_name:'owner-worker'}]}};
 assert.deepEqual(configDrift(scripted,prod(withBinding('SEARCH_COORDINATOR',{script_name:'owner-worker'}))),[]);
 assert.match(configDrift(scripted,prod(withBinding('SEARCH_COORDINATOR',{script_name:'wrong'}))).join(),/script_name local=owner-worker production=wrong/);
 assert.match(configDrift(scripted,prod()).join(),/script_name local=owner-worker production=\(none\)/);
 assert.match(configDrift(cfg,prod(without('SEARCH_COORDINATOR'))).join(),/bindings missing in production: SEARCH_COORDINATOR/);
 assert.match(configDrift(cfg,prod(withBindings([{name:'EXTRA_DO',type:'durable_object_namespace',class_name:'X'}]))).join(),/bindings removed locally: EXTRA_DO/);
 assert.match(configDrift({...cfg,durable_objects:{bindings:[{name:'SEARCH_COORDINATOR'}]}},prod()).join(),/durable object binding SEARCH_COORDINATOR declares no class_name/);
});
test('PR52-1: service binding target service, environment and entrypoint mismatches are drift',()=>{
 const cfg={...checkedIn(),services:[{binding:'AUTH_SVC',service:'auth-worker',environment:'staging'}]};
 const remote=(patch={})=>prod(withBindings([{name:'AUTH_SVC',type:'service',service:'auth-worker',environment:'staging',...patch}]));
 assert.deepEqual(configDrift(cfg,remote()),[]);
 assert.match(configDrift(cfg,remote({service:'evil-worker'})).join(),/service binding AUTH_SVC service local=auth-worker production=evil-worker/);
 assert.match(configDrift(cfg,remote({environment:'production'})).join(),/service binding AUTH_SVC environment local=staging production=production/);
 assert.match(configDrift(cfg,remote({entrypoint:'Admin'})).join(),/service binding AUTH_SVC entrypoint local=\(default\) production=Admin/);
 assert.match(configDrift(cfg,prod()).join(),/bindings missing in production: AUTH_SVC/);
 assert.match(configDrift(checkedIn(),remote()).join(),/bindings removed locally: AUTH_SVC/);
 // An undeclared environment means Cloudflare's default 'production'.
 assert.deepEqual(configDrift({...cfg,services:[{binding:'AUTH_SVC',service:'auth-worker'}]},remote({environment:'production'})),[]);
 assert.deepEqual(configDrift({...cfg,services:[{binding:'AUTH_SVC',service:'auth-worker'}]},remote({environment:undefined})),[]);
});
test('PR52-1: remote state that cannot be determined is never a match',()=>{
 const cfg=checkedIn(),svc={...cfg,services:[{binding:'AUTH_SVC',service:'auth-worker'}]};
 assert.match(configDrift(withVar('CUSTOM_FLAG','x'),prod(withBindings([{name:'CUSTOM_FLAG',type:'plain_text'}]))).join(),/var CUSTOM_FLAG: production state cannot be determined/);
 assert.match(configDrift(withVar('CUSTOM_FLAG','x'),prod(withBindings([{name:'CUSTOM_FLAG'}]))).join(),/CUSTOM_FLAG production type cannot be determined/);
 assert.match(configDrift(withVar('CUSTOM_JSON',{a:1}),prod(withBindings([{name:'CUSTOM_JSON',type:'json'}]))).join(),/var CUSTOM_JSON: production state cannot be determined/);
 assert.match(configDrift(cfg,prod(withBinding('SEARCH_COORDINATOR',{class_name:undefined}))).join(),/durable object binding SEARCH_COORDINATOR: production state cannot be determined/);
 assert.match(configDrift(svc,prod(withBindings([{name:'AUTH_SVC',type:'service'}]))).join(),/service binding AUTH_SVC: production state cannot be determined/);
 assert.throws(()=>configDrift(cfg,{resources:{script_runtime:{}}}),/Remote binding state cannot be determined/);
 assert.throws(()=>configDrift(cfg,{resources:{bindings:'oops',script_runtime:{}}}),/Remote binding state cannot be determined/);
 assert.throws(()=>configDrift(cfg,undefined),/Remote binding state cannot be determined/);
 assert.match(configDrift(cfg,{resources:{bindings:prodBindings()}}).join(),/production runtime settings cannot be determined/);
});
test('PR52-1: every declared-config mismatch aborts runRelease before upload',async()=>{
 const base=fixtureConfig();
 const cases=[
  ['vars value',{...base,vars:{CUSTOM_FLAG:'local'}},[{name:'CUSTOM_FLAG',type:'plain_text',text:'remote'}],/var CUSTOM_FLAG value differs/],
  ['vars type',{...base,vars:{CUSTOM_FLAG:'1'}},[{name:'CUSTOM_FLAG',type:'secret_text'}],/var CUSTOM_FLAG type local=plain_text production=secret_text/],
  ['DO class',{...base,durable_objects:{bindings:[{name:'SEARCH_COORDINATOR',class_name:'Different'}]}},[],/class_name local=Different production=SearchCoordinator/],
  ['service target',{...base,services:[{binding:'SVC',service:'a'}]},[{name:'SVC',type:'service',service:'b'}],/service binding SVC service local=a production=b/],
  ['missing remote',{...base,vars:{CUSTOM_FLAG:'x'}},[],/bindings missing in production: CUSTOM_FLAG/],
  ['extra remote',base,[{name:'EXTRA_SVC',type:'service',service:'x'}],/bindings removed locally: EXTRA_SVC/],
  ['undeterminable',{...base,vars:{CUSTOM_FLAG:'x'}},[{name:'CUSTOM_FLAG',type:'plain_text'}],/var CUSTOM_FLAG: production state cannot be determined/]
 ];
 for(const [label,localConfig,extra,pattern] of cases){
  const f=fixture(),orig=f.args.api;
  f.args.api=async(m,p,b)=>{const r=await orig(m,p,b);return m==='GET'&&p==='/versions/old'?{...r,resources:{...r.resources,bindings:[...r.resources.bindings,...extra]}}:r;};
  const calls=counted(f);
  await assert.rejects(runRelease({...f.args,localConfig}),e=>pattern.test(e.message)&&/No production changes made/.test(e.message),label);
  assert.equal(calls.uploads,0,label);assert.equal(calls.posts,0,label);assert.deepEqual(f.activations,[],label);
 }
});
test('PR52-1: unparseable remote bindings and a missing local config abort before upload',async()=>{
 const f=fixture(),orig=f.args.api;f.args.api=async(m,p,b)=>{const r=await orig(m,p,b);return m==='GET'&&p==='/versions/old'?{...r,resources:{...r.resources,bindings:null}}:r;};
 const calls=counted(f);
 await assert.rejects(runRelease(f.args),/Remote binding state cannot be determined/);assert.equal(calls.uploads,0);
 const g=fixture(),gc=counted(g);
 await assert.rejects(runRelease({...g.args,localConfig:undefined}),/Local wrangler\.jsonc configuration required/);assert.equal(gc.uploads,0);
});
test('PR52-1: a matching declared configuration with managed vars still releases',async()=>{
 const f=fixture(),orig=f.args.api;
 f.args.api=async(m,p,b)=>{const r=await orig(m,p,b);return m==='GET'&&(p==='/versions/old'||p==='/versions/new')?{...r,resources:{...r.resources,bindings:[...r.resources.bindings,{name:'CUSTOM_FLAG',type:'plain_text',text:'x'},{name:'TAVILY_ENABLED',type:'plain_text',text:'1'},{name:'AUTH_SVC',type:'service',service:'auth-worker',environment:'production'}]}}:r;};
 const r=await runRelease({...f.args,localConfig:{...fixtureConfig(),vars:{GLOBAL_KILL_SWITCH:'0',CUSTOM_FLAG:'x',TAVILY_ENABLED:'0'},services:[{binding:'AUTH_SVC',service:'auth-worker'}]}});
 assert.equal(r.health_verified,true);assert.deepEqual(f.activations,['new']);
});
test('PR52-2: a matching live migration tag lets the release proceed',async()=>{
 const f=fixture(),events=[];let reads=0;
 const r=await runRelease({...f.args,readMigrationTag:async()=>{reads++;return 'owner-security-v1';},report:e=>events.push(e)});
 assert.equal(r.health_verified,true);assert.equal(reads,1);assert.deepEqual(f.activations,['new']);
 assert.deepEqual(events.find(e=>e.event==='migration_tag_verified'),{event:'migration_tag_verified',tag:'owner-security-v1'});
 // The last migration decides, not the first.
 assert.equal(await verifyMigrationTag({localConfig:{migrations:[{tag:'v0'},{tag:'owner-security-v1'}]},readMigrationTag:async()=>'owner-security-v1'}),'owner-security-v1');
});
test('PR52-2: migration tag mismatch, missing tag and API error each abort before upload',async()=>{
 const cases=[
  ['mismatch',async()=>'owner-security-v2',/migration tag differs from wrangler\.jsonc \(local=owner-security-v1 live=owner-security-v2\)/],
  ['case difference',async()=>'Owner-Security-V1',/differs from wrangler\.jsonc/],
  ['padded',async()=>'owner-security-v1 ',/differs from wrangler\.jsonc/],
  ['missing',async()=>undefined,/Live Durable Object migration tag is missing/],
  ['null',async()=>null,/Live Durable Object migration tag is missing/],
  ['empty',async()=>'',/Live Durable Object migration tag is missing/],
  ['not a string',async()=>7,/Live Durable Object migration tag is missing/],
  ['API error',async()=>{throw Error('HTTP 500');},/Cannot read the live Durable Object migration tag \(HTTP 500\)/],
  ['no reader',undefined,/tag reader required/]
 ];
 for(const [label,readMigrationTag,pattern] of cases){
  const f=fixture(),calls=counted(f);
  await assert.rejects(runRelease({...f.args,readMigrationTag}),e=>pattern.test(e.message)&&/No production changes made/.test(e.message),label);
  assert.equal(calls.uploads,0,label);assert.equal(calls.posts,0,label);assert.deepEqual(f.activations,[],label);
 }
 const f=fixture(),calls=counted(f);
 await assert.rejects(runRelease({...f.args,localConfig:{...fixtureConfig(),migrations:[]}}),/declares no Durable Object migration tag/);
 assert.equal(calls.uploads,0);
});
test('PR52-2: the live migration tag is read from the Cloudflare API and fails closed',async()=>{
 const reply=(rows,{ok=true,success=true}={})=>async url=>{assert.match(url,/\/accounts\/acct\/workers\/scripts$/);return {ok,status:ok?200:500,json:async()=>({success,result:rows})};};
 const read=fetchImpl=>migrationTagReader({account:'acct',token:'t',worker:'w',fetchImpl})();
 assert.equal(await read(reply([{id:'other',migration_tag:'x'},{id:'w',migration_tag:'owner-security-v1'}])),'owner-security-v1');
 assert.equal(await read(reply([{id:'w'}])),undefined);
 assert.equal(await read(reply([{id:'other',migration_tag:'x'}])),undefined);
 await assert.rejects(read(reply([],{ok:false})),/HTTP 500/);
 await assert.rejects(read(reply([],{success:false})),/script list failed/);
 await assert.rejects(read(reply(null)),/script list failed/);
 await assert.rejects(read(async()=>{throw Error('network down');}),/network down/);
});
test('PR52-3: a rejecting rollbackProbe still runs the final observe and the fence, fails, and keeps its error',async()=>{
 const f=fixture({unhealthy:true}),events=[],log=[];let probes=0;
 const orig=f.args.api;f.args.api=async(m,p,b)=>{log.push(m+' '+p+(b?.versions?' '+b.versions[0].version_id:''));return orig(m,p,b);};
 const rollbackProbe=async()=>{probes++;log.push('rollbackProbe');f.setActive('new');throw Error('probe boom');};// the candidate re-activates late
 await assert.rejects(runRelease({...f.args,rollbackProbe,report:e=>events.push(e)}),e=>{
  assert.match(e.message,/Release health, schema, authorization or readiness verification failed/);
  assert.match(e.message,/rolled back to old but prior readiness is unverified/);
  assert.match(e.message,/last rollbackProbe error: probe boom/);
  assert.match(e.message,/live version=old/);
  assert.equal(e.errors.length,2);assert.match(e.errors[1].cause.message,/probe boom/);
  return true;
 });
 assert.equal(probes,RELEASE_PROBE_ATTEMPTS);
 // Final observe (GET /deployments) and the fence (POST old) both ran after the last probe.
 const tail=log.slice(log.lastIndexOf('rollbackProbe')+1);
 assert.ok(tail.includes('GET /deployments'),'final observe ran');assert.ok(tail.includes('POST /deployments old'),'fence ran');
 assert.ok(events.some(e=>e.event==='fence_attempt'&&e.phase==='final confirmation'&&e.outcome==='confirmed'));
 assert.equal(f.active(),'old');assert.deepEqual(f.activations.slice(0,2),['new','old']);assert.equal(f.activations.at(-1),'old');
});
test('PR52-3: a synchronously throwing rollbackProbe is treated the same way',async()=>{
 const f=fixture({unhealthy:true}),events=[];
 await assert.rejects(runRelease({...f.args,rollbackProbe:()=>{f.setActive('new');throw Error('sync boom');},report:e=>events.push(e)}),/sync boom/);
 assert.ok(events.some(e=>e.event==='fence_attempt'));assert.equal(f.active(),'old');
});
test('PR52-3: probe error and final observe/fence error are combined, neither replaces the other',async()=>{
 const f=fixture({unhealthy:true});let broken=false;const orig=f.args.api;
 f.args.api=async(m,p,b)=>{if(broken&&p==='/deployments')throw Error('deployments API down');return orig(m,p,b);};
 let err;
 await runRelease({...f.args,rollbackProbe:async()=>{broken=true;throw Error('probe boom');}}).catch(e=>{err=e;});
 assert.ok(err,'overall result is a failure');
 assert.match(err.message,/Release health, schema/);assert.match(err.message,/probe boom/);assert.match(err.message,/final observe\/fence also failed/);assert.match(err.message,/rollback to old could not be confirmed.*deployments API down/);
 assert.equal(err.errors.length,3);
 assert.match(formatError(err),/probe boom/);assert.match(formatError(err),/deployments API down/);
});
test('PR52-3: an unexpected failure inside the probe loop does not skip the final observe/fence',async()=>{
 const f=fixture({unhealthy:true}),events=[];let armed=false;
 const wait=async()=>{if(armed)throw Error('wait exploded');};
 await assert.rejects(runRelease({...f.args,wait,rollbackProbe:async()=>{armed=true;f.setActive('new');throw Error('probe boom');},report:e=>events.push(e)}),/rollbackProbe aborted unexpectedly \(wait exploded\)/);
 assert.ok(events.some(e=>e.event==='fence_attempt'));assert.equal(f.active(),'old');
});
test('PR52-3: a healthy rollbackProbe and an unhealthy (non-throwing) one keep their behavior',async()=>{
 const ok=fixture({unhealthy:true});
 await assert.rejects(runRelease({...ok.args,rollbackProbe:async()=>({source_commit:'oldcommit',release_ready:true,anonymous_blocked:true})}),e=>/rolled back to old$/.test(e.message)&&!/unverified/.test(e.message));
 const bad=fixture({unhealthy:true}),events=[];
 await assert.rejects(runRelease({...bad.args,report:e=>events.push(e),rollbackProbe:async()=>{bad.setActive('new');return {source_commit:'wrong'};}}),/prior readiness is unverified/);
 assert.ok(events.some(e=>e.event==='fence_attempt'),'fence also runs when the probe merely reports unhealthy');
});
test('PR52-3: the CLI exits non-zero and prints the failure',()=>{
 const env={PATH:process.env.PATH,HOME:process.env.HOME};
 const r=spawnSync(process.execPath,['scripts/cloud-release.mjs'],{cwd:new URL('..',import.meta.url),env,encoding:'utf8'});
 assert.equal(r.status,1);assert.match(r.stderr,/Release failed: Exclusive writer policy not confirmed/);
});

// ---- v1.14.0 review fixes ----
import {probeVerdict} from '../scripts/cloud-release.mjs';
import {expectedToolNames} from '../src/tool-profiles.js';
test('v1.14: SEC_CONTACT_EMAIL may be a production secret or var; other managed vars stay plain_text',()=>{
 const withSec=binding=>prod([...prodBindings().filter(b=>b.name!=='SEC_CONTACT_EMAIL'),{name:'SEC_CONTACT_EMAIL',...binding}]);
 assert.deepEqual(configDrift(checkedIn(),withSec({type:'secret_text'})),[],'the documented wrangler secret put path');
 assert.deepEqual(configDrift(checkedIn(),withSec({type:'plain_text',text:'research@search-owner.dev'})),[]);
 const json=configDrift(checkedIn(),withSec({type:'json',json:{}})).join();
 assert.match(json,/binding type mismatch: SEC_CONTACT_EMAIL local=\(production-managed\) plain_text\|secret_text production=json/);
 assert.doesNotMatch(json,/search-owner/);
 assert.match(configDrift(checkedIn(),prod([...prodBindings().filter(b=>b.name!=='TOOL_PROFILE'),{name:'TOOL_PROFILE',type:'secret_text'}])).join(),/binding type mismatch: TOOL_PROFILE local=\(production-managed\) plain_text production=secret_text/);
});
test('v1.14: the release probe checks the candidate catalog, and judges a rolled-back version by its own contract',()=>{
 const providers={tavily:true,jina:true,brave:false};
 const health={version:VERSION,source_commit:'c'.repeat(40),schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,tool_profile:'full'};
 const ready={ok:true,version:VERSION,source_commit:'c'.repeat(40),schema_sha256:SCHEMA_HASH,tool_count:TOOL_NAMES.length,tool_profile:'full',tool_providers:providers,listed_tools:expectedToolNames('full',providers)};
 assert.deepEqual(probeVerdict({health,readiness:ready,readyOk:true,expectedProfile:'full'}),{maintenance:false,release_ready:true});
 const missing=probeVerdict({health,readiness:{...ready,listed_tools:ready.listed_tools.slice(1)},readyOk:true});
 assert.equal(missing.release_ready,false);assert.match(missing.catalog_problems.join(),/missing search/);
 assert.equal(probeVerdict({health,readiness:ready,readyOk:true,expectedProfile:'core'}).release_ready,false);
 assert.match(probeVerdict({health,readiness:{...ready,sec_contact_configured:false},readyOk:true,requireSecContact:true}).catalog_problems.join(),/SEC_CONTACT_EMAIL is not configured/);
 assert.equal(probeVerdict({health,readiness:{...ready,sec_contact_configured:true},readyOk:true,requireSecContact:true}).release_ready,true);
 // v1.13.0 after a rollback: no catalog fields, still healthy.
 const old={version:'1.13.0',source_commit:'b'.repeat(40),schema_sha256:'d'.repeat(64),tools:['fetch_page']};
 assert.deepEqual(probeVerdict({health:old,readiness:{ok:true,...old,tool_count:1},readyOk:true,expectedProfile:'full'}),{maintenance:false,release_ready:true});
 assert.deepEqual(probeVerdict({health:old,readiness:{ok:false,status:'maintenance',code:'SERVICE_DISABLED'},readyOk:false}),{maintenance:true,release_ready:false});
});
