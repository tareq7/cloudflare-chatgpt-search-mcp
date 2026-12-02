import test from 'node:test';
import assert from 'node:assert/strict';
import * as release from '../scripts/cloud-release.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const {runRelease}=release;
const commit='a'.repeat(40);
const KS='GLOBAL_KILL_SWITCH';
const localConfig=(ks='0')=>({compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],vars:ks===undefined?{}:{[KS]:ks},durable_objects:{bindings:[{name:'SEARCH_COORDINATOR',class_name:'SearchCoordinator'}]},migrations:[{tag:'owner-security-v1'}]});
// Production fixture whose kill switch binding is controlled by the test: a
// binding object, or null for "no such binding".
function fixture({prodKs={type:'plain_text',text:'0'},local='0',migrationTag='owner-security-v1',newCommit=commit,probe}={}){
 let active='old',activations=[],uploads=0;
 const deployed=(id,message)=>({versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}});
 const bindings=[{name:'OWNER_SESSION_KEY',type:'secret_text'},{name:'SEARCH_COORDINATOR',type:'durable_object_namespace',namespace_id:'fixture',class_name:'SearchCoordinator'},{name:'RELEASE_COMMIT',type:'plain_text',text:'oldcommit'},...(prodKs?[{name:KS,...prodKs}]:[])];
 const resource={bindings,script_runtime:{compatibility_date:'2026-10-07',compatibility_flags:['nodejs_compat'],usage_model:'standard'}};
 const api=async(method,path,body)=>{
  if(method==='GET'&&path==='/deployments')return {deployments:[deployed(active,'Activate verified Search MCP release')]};
  if(method==='GET'&&path==='/versions?per_page=1')return {items:[{id:uploads?'new':'old'}]};
  if(method==='GET'&&path==='/versions/old')return {id:'old',resources:resource};
  if(method==='GET'&&path==='/versions/new')return {id:'new',resources:{...resource,bindings:bindings.map(b=>b.name==='RELEASE_COMMIT'?{...b,text:newCommit}:b)}};
  if(method==='POST'&&path.startsWith('/versions?')){uploads++;return {id:'new'};}
  if(method==='POST'&&path==='/deployments'){active=body.versions[0].version_id;activations.push(active);return {id:'deployment'};}
  throw Error('Unexpected '+method+' '+path);
 };
 const goodProbe=async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:true,anonymous_blocked:true});
 return {args:{api,probe:probe||goodProbe,commit,exclusiveWriter:true,bytes:new Uint8Array([1]),wait:async()=>{},localConfig:localConfig(local),readMigrationTag:async()=>migrationTag},activations,uploads:()=>uploads,active:()=>active};
}
const untouched=f=>{assert.equal(f.uploads(),0,'nothing may be uploaded');assert.deepEqual(f.activations,[],'nothing may be activated');assert.equal(f.active(),'old');};

test('control: an explicit kill switch of "0" still releases and is verified',async()=>{
 const f=fixture();const r=await runRelease(f.args);
 assert.equal(r.health_verified,true);assert.deepEqual(f.activations,['new']);
});

test('deliberate maintenance (production "1", local "1") is reported as intentional, is not a release pass and changes nothing',async()=>{
 const f=fixture({prodKs:{type:'plain_text',text:'1'},local:'1'});
 const err=await runRelease(f.args).then(()=>assert.fail('must not release'),e=>e);
 assert.equal(err.code,'RELEASE_MAINTENANCE_MODE');assert.equal(err.exitCode,3);
 assert.match(err.message,/deliberately engaged/i);assert.match(err.message,/not a readiness pass|not release-ready/i);
 untouched(f);
});

test('deliberate maintenance takes precedence over local drift and is still never released',async()=>{
 const f=fixture({prodKs:{type:'plain_text',text:'1'},local:'0'});
 const err=await runRelease(f.args).then(()=>assert.fail('must not release'),e=>e);
 assert.equal(err.code,'RELEASE_MAINTENANCE_MODE');untouched(f);
});

test('ambiguous kill switch state fails closed before upload, with a defect (not maintenance) classification',async()=>{
 const cases=[
  ['missing in production',{prodKs:null,local:undefined}],
  ['unknown string',{prodKs:{type:'plain_text',text:'true'},local:'true'}],
  ['empty string',{prodKs:{type:'plain_text',text:''},local:''}],
  ['whitespace-padded',{prodKs:{type:'plain_text',text:' 1'},local:' 1'}],
  ['json boolean',{prodKs:{type:'json',json:true},local:true}],
  ['secret text (unverifiable)',{prodKs:{type:'secret_text'},local:undefined}],
  ['plain text without a readable value',{prodKs:{type:'plain_text'},local:undefined}],
  ['locally malformed while production is "0"',{prodKs:{type:'plain_text',text:'0'},local:'off'}],
  ['locally "1" while production is "0"',{prodKs:{type:'plain_text',text:'0'},local:'1'}],
 ];
 for(const [name,opts] of cases){
  const f=fixture(opts);
  const err=await runRelease(f.args).then(()=>assert.fail(name+': must not release'),e=>e);
  assert.notEqual(err.code,'RELEASE_MAINTENANCE_MODE',name);
  assert.match(err.message,/kill switch|GLOBAL_KILL_SWITCH/i,name);
  assert.match(err.message,/No production changes made/,name);
  untouched(f);
 }
});

test('no override environment variable or option can skip the kill switch gate',async()=>{
 for(const name of ['RELEASE_ALLOW_MAINTENANCE','RELEASE_SKIP_KILL_SWITCH','RELEASE_FORCE','FORCE'])process.env[name]='1';
 try{
  const f=fixture({prodKs:{type:'plain_text',text:'1'},local:'1'});
  await assert.rejects(runRelease({...f.args,allowMaintenance:true,force:true,skipKillSwitch:true}),{code:'RELEASE_MAINTENANCE_MODE'});untouched(f);
 }finally{for(const name of ['RELEASE_ALLOW_MAINTENANCE','RELEASE_SKIP_KILL_SWITCH','RELEASE_FORCE','FORCE'])delete process.env[name];}
});

test('exit code mapping: maintenance is distinct from failure and success',()=>{
 assert.equal(typeof release.exitCodeFor,'function');
 const maintenance=new release.MaintenanceModeError('m');
 assert.equal(release.exitCodeFor(maintenance),3);
 assert.equal(release.exitCodeFor(Object.assign(Error('spoof'),{code:'RELEASE_MAINTENANCE_MODE',exitCode:3})),1,'a lookalike error is a plain failure');
 assert.equal(release.exitCodeFor(Error('boom')),1);
 assert.equal(release.exitCodeFor(Object.assign(Error('x'),{exitCode:0})),1,'a thrown error can never map to success');
 assert.equal(release.exitCodeFor(new Error('wrapped',{cause:maintenance})),1,'only a direct maintenance error is maintenance');
});

test('kill switch classifier is exact and fail-closed',()=>{
 assert.equal(typeof release.killSwitchState,'function');
 const s=b=>release.killSwitchState(b).state;
 assert.equal(s({name:KS,type:'plain_text',text:'0'}),'off');
 assert.equal(s({name:KS,type:'plain_text',text:'1'}),'engaged');
 for(const b of [undefined,null,{},{name:KS,type:'plain_text'},{name:KS,type:'secret_text'},{name:KS,type:'json',json:false},{name:KS,type:'plain_text',text:'true'},{name:KS,type:'plain_text',text:'01'},{name:KS,type:'plain_text',text:'1\n'},{name:KS,type:'plain_text',text:1}])
  assert.notEqual(['off','engaged'].includes(s(b)),true,JSON.stringify(b));
});

// ---- Preserved guards: each must still hold with the kill switch explicitly "0" ----
test('preserved: migration tag gate still aborts before any upload',async()=>{
 for(const tag of ['owner-security-v0',undefined,'']){
  const f=fixture();
  await assert.rejects(runRelease({...f.args,readMigrationTag:async()=>tag}),/migration tag/i);untouched(f);
 }
});

test('preserved: allowlisted production settings are still validated (value outside the allowed set)',async()=>{
 const f=fixture();
 const api=f.args.api;
 const withTavily=bindings=>bindings.concat([{name:'TAVILY_ENABLED',type:'plain_text',text:'maybe'}]);
 const wrapped=async(m,p,b)=>{const r=await api(m,p,b);return m==='GET'&&p.startsWith('/versions/')&&r.resources?{...r,resources:{...r.resources,bindings:withTavily(r.resources.bindings)}}:r;};
 await assert.rejects(runRelease({...f.args,api:wrapped}),/TAVILY_ENABLED has a value outside the allowed set/);untouched(f);
 const g=fixture();const apiG=g.args.api;
 const declared=async(m,p,b)=>{const r=await apiG(m,p,b);return m==='GET'&&p.startsWith('/versions/')&&r.resources?{...r,resources:{...r.resources,bindings:r.resources.bindings.concat([{name:'TAVILY_ENABLED',type:'plain_text',text:'0'}])}}:r;};
 await assert.rejects(runRelease({...g.args,api:declared,localConfig:{...localConfig('0'),vars:{[KS]:'0',TAVILY_ENABLED:'1'}}}),/non-placeholder local value/);untouched(g);
});

test('preserved: exact-commit guard — the uploaded version must carry exactly the requested commit',async()=>{
 const f=fixture({newCommit:'b'.repeat(40)});
 await assert.rejects(runRelease(f.args),/Release commit mismatch/);assert.deepEqual(f.activations,[]);
});

test('exact-commit guard rejects anything that is not a full lowercase 40-hex SHA before upload',async()=>{
 for(const bad of ['abc','A'.repeat(40),commit+'\n','',undefined]){
  const g=fixture();
  await assert.rejects(runRelease({...g.args,commit:bad}),/commit/i,String(bad));untouched(g);
 }
});

test('preserved: a failed post-activation probe still rolls back to the original version',async()=>{
 const f=fixture({probe:async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:false,anonymous_blocked:true})});
 await assert.rejects(runRelease(f.args),/rolled back to old/);
 assert.deepEqual(f.activations,['new','old']);assert.equal(f.active(),'old');
});

test('a kill switch that engages after activation is a readiness defect and rolls back (never a pass)',async()=>{
 const f=fixture({probe:async()=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,release_ready:false,maintenance:true,anonymous_blocked:true,statuses:{readiness:503}})});
 await assert.rejects(runRelease(f.args),/rolled back to old/);
 assert.deepEqual(f.activations,['new','old']);
});

// ---- Worker-side decision (src/release-readiness.js), pure and offline ----
test('worker readiness decision: ready only with an explicit "0" that the coordinator snapshot agrees with',async()=>{
 const {releaseReadiness}=await import('../src/release-readiness.js');
 const snapshot=(kill_switch)=>({version:VERSION,source_commit:commit,schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES,kill_switch});
 const decide=(value,kill_switch,extra={})=>releaseReadiness({snapshot:{...snapshot(kill_switch),...extra},env:{...(value===undefined?{}:{GLOBAL_KILL_SWITCH:value}),RELEASE_COMMIT:commit},version:VERSION,schemaHash:SCHEMA_HASH,toolCount:TOOL_NAMES.length});
 assert.equal(decide('0',false).status,200);assert.equal(decide('0',false).body.ok,true);
 const m=decide('1',true);assert.equal(m.status,503);assert.equal(m.body.status,'maintenance');assert.equal(m.body.intentional,true);assert.equal(m.body.release_ready,false);
 for(const [value,flag] of [['0',true],['1',false],['0',undefined],['1',undefined],[undefined,false],['true',false],['true',true],['',false],['01',false]]){
  const r=decide(value,flag);assert.equal(r.status,503,value+'/'+flag);assert.equal(r.body.code,'KILL_SWITCH_STATE_UNVERIFIABLE',value+'/'+flag);assert.notEqual(r.body.status,'maintenance');
 }
 // The existing version, commit, schema and tool-count checks are unchanged.
 for(const extra of [{version:'0'},{source_commit:'b'.repeat(40)},{schema_sha256:'x'},{tools:[]}])assert.equal(decide('0',false,extra).status,503,JSON.stringify(Object.keys(extra)));
});
