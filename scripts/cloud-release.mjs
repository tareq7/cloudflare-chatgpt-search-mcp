import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {catalogProblems} from './lib/catalog-check.mjs';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
import {KILL_SWITCH_VAR,MaintenanceModeError,assertKillSwitchReleasable,exitCodeFor} from './lib/kill-switch.mjs';
export {KILL_SWITCH_VAR,MaintenanceModeError,assertKillSwitchReleasable,exitCodeFor};
import {EXIT_MAINTENANCE} from './lib/kill-switch.mjs';
export {killSwitchState,localKillSwitchState,EXIT_MAINTENANCE,MAINTENANCE_CODE} from './lib/kill-switch.mjs';
const FULL_SHA=/^[a-f0-9]{40}$/;
const hash=b=>createHash('sha256').update(b).digest('hex');
const canon=v=>Array.isArray(v)?v.map(canon):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
const same=(a,b)=>JSON.stringify(canon(a))===JSON.stringify(canon(b));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Cloudflare defaults to deferred DO code updates (up to 300s). Our longest
// admitted operation has a 180s lease. Explicitly allow that time to settle,
// then leave 90s for propagation, retaining the full readiness gate.
export const DO_UPDATE_DELAY_SECONDS=180;
export const RELEASE_PROBE_INTERVAL_MS=3000;
export const RELEASE_PROBE_WINDOW_MS=(DO_UPDATE_DELAY_SECONDS+90)*1000;
export const RELEASE_PROBE_ATTEMPTS=1+Math.ceil(RELEASE_PROBE_WINDOW_MS/RELEASE_PROBE_INTERVAL_MS);
const FENCE_ATTEMPTS=3;
const active=d=>{const vs=d?.versions||[];if(vs.length!==1||vs[0].percentage!==100||!vs[0].version_id)throw Error('Refusing release during a multi-version or missing deployment');return vs[0].version_id;};
const describe=e=>e?.message||String(e);
// Remote state that cannot be read or parsed is never treated as a match.
const bindings=v=>{const b=v?.resources?.bindings;if(!Array.isArray(b))throw Error('Remote binding state cannot be determined (no binding list in the version resources). No production changes made.');return b;};
function bindingParity(before,after,commit){
 const normalize=xs=>xs.map(x=>({...x,...(x.name==='RELEASE_COMMIT'?{text:'COMMIT'}:{})})).sort((a,b)=>a.name.localeCompare(b.name));
 if(!same(normalize(bindings(before)),normalize(bindings(after))))throw Error('Binding drift');
 if(bindings(after).find(x=>x.name==='RELEASE_COMMIT')?.text!==commit)throw Error('Release commit mismatch');
 if(!same(before.resources.script_runtime,after.resources.script_runtime))throw Error('Runtime drift');
}
// Guarded releases upload code only: runtime settings and bindings are copied
// from production. Fail closed when the committed wrangler.jsonc declares a
// change this path can never apply (M5), so it is not silently dropped.
export function stripJsonc(text){
 let out='',i=0,str=false;
 // Index of the next character that is neither whitespace nor a comment.
 const significant=start=>{
  let j=start;
  for(;;){
   while(j<text.length&&/\s/.test(text[j]))j++;
   if(text[j]==='/'&&text[j+1]==='/'){while(j<text.length&&text[j]!=='\n')j++;continue;}
   if(text[j]==='/'&&text[j+1]==='*'){const end=text.indexOf('*/',j+2);j=end<0?text.length:end+2;continue;}
   return j;
  }
 };
 while(i<text.length){
  const c=text[i],n=text[i+1];
  if(str){out+=c;if(c==='\\'){out+=n??'';i+=2;continue;}if(c==='"')str=false;i++;continue;}
  if(c==='"'){str=true;out+=c;i++;continue;}
  if(c==='/'&&n==='/'){while(i<text.length&&text[i]!=='\n')i++;continue;}
  if(c==='/'&&n==='*'){const end=text.indexOf('*/',i+2);i=end<0?text.length:end+2;continue;}
  // Trailing commas are removed here, outside strings only, so string values
  // such as ",}" are never rewritten.
  if(c===','){const j=significant(i+1);if(text[j]==='}'||text[j]===']'){i++;continue;}}
  out+=c;i++;
 }
 return out;
}
// Bindings whose values (or ids) are owned by the production environment. The
// checked-in wrangler.jsonc carries placeholders for these (OWNER_ID
// "primary-owner", PUBLIC_ORIGIN "https://your-worker...", the all-zero KV id),
// so they are NEVER compared by value and are never treated as desired
// production values: a locally declared one only has to exist in production
// with a compatible type. Names here are also not reported as unmanaged when
// wrangler.jsonc does not declare them (RELEASE_COMMIT and
// RELEASE_READINESS_SHA256 are injected or set outside wrangler.jsonc).
export const ENVIRONMENT_MANAGED_BINDINGS=Object.freeze({
 OWNER_ID:Object.freeze(['plain_text','secret_text']),
 PUBLIC_ORIGIN:Object.freeze(['plain_text']),
 OAUTH_KV:Object.freeze(['kv_namespace']),
 RELEASE_COMMIT:Object.freeze(['plain_text']),
 RELEASE_READINESS_SHA256:Object.freeze(['secret_text','plain_text'])
});
// Production-managed plain-text vars: an explicit, narrow allowlist of operator
// settings whose values live only in the production environment. A guarded
// release inherits them unchanged (bindings_inherit=strict, verified by
// bindingParity) and never compares, prints or rewrites their values; it
// therefore never enables or disables a provider.
//  - TAVILY_ENABLED is declared in wrangler.jsonc with the placeholder "0"
//    (local default). Production may hold "0" or "1".
//  - The others are intentionally present in production and absent from
//    wrangler.jsonc. BRAVE_FREE_ACCOUNT_CONFIRMED and JINA_RERANK_MODEL are read
//    by src/; the rest are legacy/operator markers no current code reads.
//  - TOOL_PROFILE (core, extended or full) chooses which tools the server lists;
//    absent means core. Production may hold one of the three values.
//  - SEC_CONTACT_EMAIL is the contact SEC EDGAR requires in the User-Agent. It
//    may be a plain var or a secret (policy `types`); its value is never compared or printed.
// Fail-closed intent policy: a local value equal to the documented placeholder
// is not an intent to change production. Any other local value (or a non-string
// one) for a production-managed var is an unapplied intent and is drift, unless
// it already equals production. Production must hold the allowed type (and, for
// TAVILY_ENABLED and TOOL_PROFILE, an allowed value) or the release fails closed.
export const PRODUCTION_MANAGED_VARS=Object.freeze({
 TAVILY_ENABLED:Object.freeze({placeholder:'0',values:Object.freeze(['0','1'])}),
 ALLOW_PAID_WEBSEARCH:Object.freeze({}),
 BRAVE_FREE_ACCOUNT_CONFIRMED:Object.freeze({}),
 ENABLE_BING_RSS:Object.freeze({}),
 JINA_RERANK_MODEL:Object.freeze({}),
 SERPAPI_ENABLED:Object.freeze({}),
 TAVILY_FREE_ACCOUNT_CONFIRMED:Object.freeze({}),
 TAVILY_VERIFIED_ADDON_CREDITS:Object.freeze({}),
 WEBSEARCH_GATEWAY_ID:Object.freeze({}),
 TOOL_PROFILE:Object.freeze({values:Object.freeze(['core','extended','full'])}),
 SEC_CONTACT_EMAIL:Object.freeze({types:Object.freeze(['plain_text','secret_text'])})
});
// Security-relevant vars that a code-only release cannot change. A local value
// that differs from the production plain_text binding is drift (for example a
// local AUTH_EPOCH bump that would silently not be applied).
export const VALUE_VERIFIED_VARS=Object.freeze(['AUTH_EPOCH','GLOBAL_KILL_SWITCH']);
// Settings a code-only upload never applies and this script cannot read back
// from the version API. Declaring them locally is an unapplied intent: fail closed.
export const UNAPPLIED_SETTINGS=Object.freeze(['route','routes','observability','logpush']);
// Production binding types that hold secrets: never reported as removed locally.
const SECRET_BINDING_TYPES=new Set(['secret_text','secret_key']);
// Binding-bearing top-level sections: key -> [name field, production binding type].
const ARRAY_BINDING_SECTIONS=Object.freeze({
 kv_namespaces:['binding','kv_namespace'],r2_buckets:['binding','r2_bucket'],d1_databases:['binding','d1'],services:['binding','service'],
 analytics_engine_datasets:['binding','analytics_engine'],vectorize:['binding','vectorize'],hyperdrive:['binding','hyperdrive'],
 mtls_certificates:['binding','mtls_certificate'],dispatch_namespaces:['binding','dispatch_namespace'],send_email:['name','send_email'],
 workflows:['binding','workflow'],secrets_store_secrets:['binding','secrets_store_secret'],pipelines:['binding','pipelines']
});
const OBJECT_BINDING_SECTIONS=Object.freeze({ai:'ai',browser:'browser',version_metadata:'version_metadata',images:'images'});
// Top-level keys that declare no binding and that a code-only upload needs
// neither to apply nor verify (build/bundling and local-dev settings). Keys that
// are neither here nor binding sections fail closed; routes, observability,
// logpush and queue consumers are rejected (UNAPPLIED_SETTINGS); tail_consumers
// is unrecognised and fails closed too.
const NON_BINDING_KEYS=new Set(['$schema','name','main','account_id','compatibility_date','compatibility_flags','usage_model','workers_dev','preview_urls','minify','build','rules','migrations','keep_vars','upload_source_maps','no_bundle','find_additional_modules','base_dir','tsconfig','define','alias','jsx_factory','jsx_fragment','dev','send_metrics','legacy_env','node_compat']);
const varType=v=>typeof v==='string'?'plain_text':'json';
const isObject=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
// Declared (local) values of non-managed bindings compared with the live
// version. Anything that differs, is missing remotely, or cannot be determined
// remotely is drift. The PRODUCTION_MANAGED_VARS and the
// ENVIRONMENT_MANAGED_BINDINGS are exempt here: they are handled by the
// production-managed policy and the environment-managed type check. Undeclared
// extra remote bindings are reported by the 'bindings removed locally' check.
function declaredConfigDrift(config,prod){
 const drift=[],exempt=n=>!!PRODUCTION_MANAGED_VARS[n]||!!ENVIRONMENT_MANAGED_BINDINGS[n];
 const undetermined=(what,name)=>drift.push(what+' '+name+': production state cannot be determined (treated as a mismatch)');
 // Non-managed vars: value AND type (plain_text vs json vs secret_text).
 if(isObject(config.vars))for(const [name,want] of Object.entries(config.vars)){
  if(exempt(name))continue;
  const p=prod.get(name);if(!p)continue;// reported as missing in production
  if(typeof p.type!=='string'){undetermined('var',name);continue;}
  if(p.type!==varType(want)){drift.push('var '+name+' type local='+varType(want)+' production='+p.type);continue;}
  const have=p.type==='plain_text'?p.text:p.json;
  if(have===undefined){undetermined('var',name);continue;}
  if(!same(have,want))drift.push(VALUE_VERIFIED_VARS.includes(name)?'security var '+name+' local='+JSON.stringify(want)+' production='+JSON.stringify(have)+' (a code-only release cannot change it)':'var '+name+' value differs from production (values not shown; a code-only release cannot change it)');
 }
 // A script_name equal to this worker's own name is the same-script default.
 const own=n=>n===config.name?undefined:n;
 if(isObject(config.durable_objects)&&Array.isArray(config.durable_objects.bindings))for(const d of config.durable_objects.bindings){
  const name=d?.name;if(typeof name!=='string'||!name)continue;
  if(typeof d.class_name!=='string'||!d.class_name){drift.push('durable object binding '+name+' declares no class_name');continue;}
  const p=prod.get(name);if(!p||p.type!=='durable_object_namespace')continue;// missing or wrong type reported elsewhere
  if(typeof p.class_name!=='string'||!p.class_name){undetermined('durable object binding',name);continue;}
  if(p.class_name!==d.class_name)drift.push('durable object binding '+name+' class_name local='+d.class_name+' production='+p.class_name);
  if(own(d.script_name??undefined)!==own(p.script_name??undefined))drift.push('durable object binding '+name+' script_name local='+(d.script_name??'(none)')+' production='+(p.script_name??'(none)'));
 }
 if(Array.isArray(config.services))for(const sv of config.services){
  const name=sv?.binding;if(typeof name!=='string'||!name)continue;
  if(typeof sv.service!=='string'||!sv.service){drift.push('service binding '+name+' declares no target service');continue;}
  const p=prod.get(name);if(!p||p.type!=='service')continue;
  if(typeof p.service!=='string'||!p.service){undetermined('service binding',name);continue;}
  // An undeclared environment is Cloudflare's 'production'; an undeclared entrypoint is the default one.
  const env=x=>x??'production',entry=x=>x??null;
  if(p.service!==sv.service)drift.push('service binding '+name+' service local='+sv.service+' production='+p.service);
  if(env(sv.environment)!==env(p.environment))drift.push('service binding '+name+' environment local='+env(sv.environment)+' production='+env(p.environment));
  if(entry(sv.entrypoint)!==entry(p.entrypoint))drift.push('service binding '+name+' entrypoint local='+(sv.entrypoint??'(default)')+' production='+(p.entrypoint??'(default)'));
 }
 return drift;
}
// Declared bindings as {name,type,section}, plus config sections this guarded
// release cannot reason about.
export function localBindings(config){
 const found=[],unsupported=new Set();
 if(!config||typeof config!=='object')return {bindings:found,unsupported:[]};
 const add=(name,type,section)=>{if(typeof name==='string'&&name)found.push({name,type,section});};
 for(const key of Object.keys(config)){
  if(NON_BINDING_KEYS.has(key))continue;
  const value=config[key];
  if(UNAPPLIED_SETTINGS.includes(key)){unsupported.add(key+' (not applied by a code-only release)');continue;}
  if(ARRAY_BINDING_SECTIONS[key]){
   if(!Array.isArray(value)){unsupported.add(key);continue;}
   const [field,type]=ARRAY_BINDING_SECTIONS[key];for(const x of value)add(x?.[field],type,key);
  }else if(OBJECT_BINDING_SECTIONS[key]){
   if(!value||typeof value!=='object'||Array.isArray(value)){unsupported.add(key);continue;}
   add(value.binding,OBJECT_BINDING_SECTIONS[key],key);
  }else if(key==='vars'){
   if(!value||typeof value!=='object'||Array.isArray(value)){unsupported.add(key);continue;}
   for(const [name,v] of Object.entries(value))add(name,varType(v),'vars');
  }else if(key==='durable_objects'){
   if(!value||typeof value!=='object'||Array.isArray(value)){unsupported.add(key);continue;}
   for(const sub of Object.keys(value))if(sub!=='bindings')unsupported.add(key+'.'+sub);
   for(const x of Array.isArray(value.bindings)?value.bindings:[])add(x?.name,'durable_object_namespace','durable_objects.bindings');
  }else if(key==='queues'){
   if(!value||typeof value!=='object'||Array.isArray(value)){unsupported.add(key);continue;}
   // Consumers declare no binding and are not applied by a code-only release.
   for(const sub of Object.keys(value))if(sub!=='producers')unsupported.add(key+'.'+sub+(sub==='consumers'?' (not applied by a code-only release)':''));
   for(const x of Array.isArray(value.producers)?value.producers:[])add(x?.binding,'queue','queues.producers');
  }else unsupported.add(key);
 }
 return {bindings:found,unsupported:[...unsupported].sort()};
}
export function localBindingNames(config){return localBindings(config).bindings.map(b=>b.name);}
// Semantics for fields omitted from wrangler.jsonc (production is the reference):
//  - compatibility_date omitted: wrangler has no stable default, so it is drift
//    whenever production has one.
//  - compatibility_flags omitted: wrangler's default is an empty list, so it is
//    compared as [] and is drift when production has flags.
//  - usage_model omitted: not compared. The field is deprecated and the platform
//    default is not a value this script can justify inventing; it is compared
//    only when wrangler.jsonc declares it.
export function configDrift(config,before,{productionMigrationTag}={}){
 const runtime=before?.resources?.script_runtime||{},drift=[];
 if(!config)return drift;
 if(!isObject(before?.resources?.script_runtime))drift.push('production runtime settings cannot be determined');
 const local=localBindings(config);
 for(const key of local.unsupported)drift.push('unsupported config section: '+key);
 if(config.compatibility_date!==runtime.compatibility_date)drift.push('compatibility_date local='+(config.compatibility_date??'(omitted)')+' production='+runtime.compatibility_date);
 const flags=x=>[...(Array.isArray(x)?x:[])].sort();
 if(!same(flags(config.compatibility_flags),flags(runtime.compatibility_flags)))drift.push('compatibility_flags local='+(config.compatibility_flags===undefined?'(omitted: none)':flags(config.compatibility_flags).join(','))+' production='+flags(runtime.compatibility_flags).join(','));
 if(config.usage_model!==undefined&&config.usage_model!==runtime.usage_model)drift.push('usage_model local='+config.usage_model+' production='+runtime.usage_model);
 const prod=new Map(bindings(before).map(b=>[b.name,b])),names=new Set(local.bindings.map(b=>b.name));
 const missing=[...names].filter(n=>!prod.has(n));
 if(missing.length)drift.push('bindings missing in production: '+missing.sort().join(','));
 const mismatched=[];
 for(const b of local.bindings){
  const p=prod.get(b.name);if(!p)continue;
  if(typeof p.type!=='string'){mismatched.push(b.name+' production type cannot be determined');continue;}
  const allowed=ENVIRONMENT_MANAGED_BINDINGS[b.name]||[b.type];
  if(!allowed.includes(p.type))mismatched.push(b.name+' local='+allowed.join('|')+' production='+p.type);
 }
 // Production-managed vars must hold an allowed type in production (plain_text unless the
 // policy lists `types`) whether or not declared locally.
 for(const name of Object.keys(PRODUCTION_MANAGED_VARS)){
  const p=prod.get(name);if(!p||names.has(name))continue;
  const types=PRODUCTION_MANAGED_VARS[name].types||['plain_text'];
  if(!types.includes(p.type))mismatched.push(name+' local=(production-managed) '+types.join('|')+' production='+p.type);
 }
 if(mismatched.length)drift.push('binding type mismatch: '+mismatched.sort().join('; '));
 const vars=isObject(config.vars)?config.vars:{};
 drift.push(...declaredConfigDrift(config,prod));
 // Values of production-managed vars are never printed.
 for(const [name,policy] of Object.entries(PRODUCTION_MANAGED_VARS)){
  const p=prod.get(name);
  if(p?.type==='plain_text'&&policy.values&&!policy.values.includes(p.text))drift.push('production-managed var '+name+' has a value outside the allowed set (value not shown)');
  if(!(name in vars))continue;
  const want=vars[name];
  if(want===policy.placeholder)continue;
  if(p?.type==='plain_text'&&want===p.text)continue;
  drift.push('production-managed var '+name+' declares a non-placeholder local value; a code-only release never applies it (change it in the production environment through a reviewed change)');
 }
 const removed=bindings(before).filter(b=>!names.has(b.name)&&!ENVIRONMENT_MANAGED_BINDINGS[b.name]&&!PRODUCTION_MANAGED_VARS[b.name]&&!SECRET_BINDING_TYPES.has(b.type)).map(b=>b.name);
 if(removed.length)drift.push('bindings removed locally: '+removed.sort().join(','));
 const tag=(config.migrations||[]).at(-1)?.tag;
 if(tag&&typeof productionMigrationTag==='string'&&productionMigrationTag!==tag)drift.push('durable_object_migration local='+tag+' production='+(productionMigrationTag||'none'));
 return drift;
}
// Production gate: the live Durable Object migration tag (read through the
// injected reader, an API call) must EXACTLY equal the last local migrations[].tag.
// A missing local or live tag, a reader error or any difference aborts. Fail closed.
export async function verifyMigrationTag({localConfig,readMigrationTag}){
 const migrations=localConfig?.migrations,local=Array.isArray(migrations)?migrations.at(-1)?.tag:undefined;
 if(typeof local!=='string'||!local)throw Error('Local wrangler.jsonc declares no Durable Object migration tag; the production migration tag cannot be verified. No production changes made.');
 if(typeof readMigrationTag!=='function')throw Error('Live Durable Object migration tag reader required; the production migration tag cannot be verified. No production changes made.');
 let live;
 try{live=await readMigrationTag();}catch(e){throw Error('Cannot read the live Durable Object migration tag ('+describe(e)+'). No production changes made.',{cause:e});}
 if(typeof live!=='string'||!live)throw Error('Live Durable Object migration tag is missing. No production changes made.');
 if(live!==local)throw Error('Live Durable Object migration tag differs from wrangler.jsonc (local='+local+' live='+live+'); apply the migration through a reviewed wrangler deploy first. No production changes made.');
 return live;
}
// Readiness verdict for one probe of /health and /release/readiness.
// A disabled service is reported with its own body so maintenance is not
// mistaken for a plain outage; it is never ready. The candidate's advertised
// catalog must match its profile and providers (scripts/lib/catalog-check.mjs).
// The same probe checks a rolled-back version (rollbackProbe), which is judged
// by its own contract: an earlier version may not report a catalog at all.
export function probeVerdict({health:a={},readiness:b={},readyOk,expectedProfile,requireSecContact=false}){
 const maintenance=!readyOk&&b.status==='maintenance'&&b.code==='SERVICE_DISABLED';
 const catalog=readyOk&&b.version===VERSION?catalogProblems(a,b,expectedProfile,{requireSecContact}):[];
 return {maintenance,...(catalog.length?{catalog_problems:catalog}:{}),release_ready:!!readyOk&&b.ok===true&&b.version===a.version&&b.source_commit===a.source_commit&&b.schema_sha256===a.schema_sha256&&b.tool_count===a.tools?.length&&catalog.length===0};
}
export async function runRelease({api,probe,bytes,commit,exclusiveWriter=false,wait=sleep,now=Date.now,report=()=>{},rollbackProbe,localConfig,readMigrationTag,activationSettleMs=60000}){
 if(!exclusiveWriter)throw Error('Exclusive deployment writer required: Cloudflare activation has no compare-and-swap API');
 if(!isObject(localConfig))throw Error('Local wrangler.jsonc configuration required to verify declared configuration against production. No production changes made.');
 if(typeof commit!=='string'||!FULL_SHA.test(commit))throw Error('Release commit must be a full lowercase 40-character SHA. No production changes made.');
 const get=async(path)=>api('GET',path);
 const deployment=async()=>{const r=await get('/deployments');if(!r.deployments?.[0])throw Error('No active deployment');return r.deployments[0];};
 const history=(await get('/deployments')).deployments||[];
 if(!history[0])throw Error('No active deployment');
 const previous=history[0],old=active(previous);
 const latest=(await get('/versions?per_page=1')).items?.[0]?.id;
 if(latest!==old){
  // A verified rollback leaves the failed upload as newest. Permit another
  // guarded release only when the deployment history proves that exact
  // version was activated by this release mechanism and then rolled back.
  const rolledBack=history.length>=3&&previous.annotations?.['workers/message']==='Rollback failed Search MCP release'&&history[1]?.annotations?.['workers/message']==='Activate verified Search MCP release'&&active(history[1])===latest&&active(history[2])===old;
  if(!rolledBack)throw Error('Unactivated or concurrent version exists; reconcile before deploying');
  const failed=await get('/versions/'+latest);
  const failedCommit=failed.annotations?.['workers/commit_sha'];
  if(failed.annotations?.['workers/message']!=='Guarded Search MCP cloud release'||typeof failedCommit!=='string'||failedCommit.length!==40||!/^[a-f0-9]{40}$/.test(failedCommit))throw Error('Latest inactive version is not a recognized guarded release');
  report({event:'verified_previous_rollback',active_version:old,failed_version:latest});
 }
 const before=await get('/versions/'+old);
 const all=bindings(before);
 if(!all.some(b=>b.name==='RELEASE_COMMIT'))throw Error('Expected RELEASE_COMMIT binding missing');
 // Kill switch first: deliberate maintenance and an unverifiable state are
 // classified before drift so neither is hidden behind a generic drift message.
 assertKillSwitchReleasable(all.find(b=>b.name===KILL_SWITCH_VAR),localConfig);
 const drift=configDrift(localConfig,before);
 if(drift.length)throw Error('wrangler.jsonc differs from production and cannot be applied by a guarded release ('+drift.join('; ')+'); apply the configuration change through a reviewed wrangler deploy first. No production changes made.');
 // No upload may happen ahead of this gate.
 report({event:'migration_tag_verified',tag:await verifyMigrationTag({localConfig,readMigrationTag})});
 const metadata={main_module:'worker.mjs',compatibility_date:before.resources.script_runtime.compatibility_date,compatibility_flags:before.resources.script_runtime.compatibility_flags,usage_model:before.resources.script_runtime.usage_model,bindings:all.map(b=>b.name==='RELEASE_COMMIT'?{name:b.name,type:'plain_text',text:commit}:{name:b.name,type:'inherit'}),annotations:{'workers/tag':'v'+VERSION,'workers/message':'Guarded Search MCP cloud release','workers/commit_sha':commit}};
 const form=new FormData();form.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));form.append('worker.mjs',new Blob([bytes],{type:'application/javascript+module'}),'worker.mjs');
 const uploaded=await api('POST','/versions?bindings_inherit=strict',form);
 if(!uploaded?.id)throw Error('Missing uploaded version id');
 const next=uploaded.id,after=await get('/versions/'+next);
 bindingParity(before,after,commit);
 if(active(await deployment())!==old||(await get('/versions?per_page=1')).items?.[0]?.id!==next)throw Error('Concurrent production change; uploaded version left inactive');
 const body=id=>({strategy:'percentage',code_update_strategy:{mode:'deferred',max_delay:DO_UPDATE_DELAY_SECONDS},versions:[{version_id:id,percentage:100}],annotations:{'workers/message':id===next?'Activate verified Search MCP release':'Rollback failed Search MCP release'}});
 const activeWithRetry=async()=>{let last;for(let i=0;i<3;i++){try{return active(await deployment());}catch(e){last=e;if(i<2)await wait(1000*(i+1));}}throw last;};
 // Read the live version; never throws, so the caller can always decide to act.
 const observe=async()=>{try{return {id:await activeWithRetry()};}catch(e){return {error:e};}};
 let activationAttempted=false,activationConfirmed=false;
 try{
  activationAttempted=true;
  try{await api('POST','/deployments',body(next));}catch(e){
   // An interrupted POST may still have activated the candidate, possibly later. Reconcile before writing again.
   let seen;for(let i=0;i<4;i++){seen=await observe();if(seen.id&&seen.id!==old)break;if(i<3)await wait(5000);}
   if(seen.id!==next)throw Error('Activation POST failed ('+describe(e)+'); activation outcome not confirmed (observed '+(seen.id||'unknown: '+describe(seen.error))+')');
  }
  if((await activeWithRetry())!==next)throw Error('Version not active');
  activationConfirmed=true;
  const probeDeadline=now()+RELEASE_PROBE_WINDOW_MS;
  for(let i=0;i<RELEASE_PROBE_ATTEMPTS&&(i===0||now()<probeDeadline);i++){
   try{
    const r=await probe();
    const checks={version:r?.version===VERSION,commit:r?.source_commit===commit,schema:r?.schema_sha256===SCHEMA_HASH,tools:Array.isArray(r?.tools)&&same([...r.tools].sort(),[...TOOL_NAMES].sort()),readiness:r?.release_ready===true,authorization:r?.anonymous_blocked===true};
    report({event:'release_probe',attempt:i+1,checks,statuses:r?.statuses,...(r?.maintenance===true?{maintenance:true}:{})});
    if(Object.values(checks).every(Boolean)&&active(await deployment())===next)return {version:VERSION,source_commit:commit,version_id:next,previous_version_id:old,bindings_preserved:all.length,health_verified:true};
   }catch(error){report({event:'release_probe_error',attempt:i+1,kind:error?.name||'Error'});}
   if(i<RELEASE_PROBE_ATTEMPTS-1&&now()<probeDeadline)await wait(Math.min(RELEASE_PROBE_INTERVAL_MS,probeDeadline-now()));
  }
  throw Error('Release health, schema, authorization or readiness verification failed');
 }catch(error){
  if(!activationAttempted)throw error;
  const fail=(detail,live)=>Error(error.message+'; '+detail+'; live version='+(live||'unknown'),{cause:error});
  let seen=await observe();
  if(seen.id&&seen.id!==old&&seen.id!==next)throw fail('concurrent activation detected; no rollback attempted',seen.id);
  // Roll back whenever the candidate is, or may become, live: it is observed
  // active, the state is unreadable, or an unconfirmed activation POST may
  // still apply later. This is best-effort fencing, not a lock: Cloudflare has
  // no compare-and-swap, so an out-of-band writer can still activate between
  // our observation and our POST (which would then overwrite it), and the
  // settle window below cannot rule out an activation applied after it ends.
  // CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER only attests that none exists.
  const mustFence=seen.id===next||!!seen.error||!activationConfirmed;
  if(!mustFence)throw error;
  let restored=false,posted=false,last=seen.error;
  for(let i=0;i<4&&!restored;i++){
   try{
    if(seen.id&&seen.id!==old&&seen.id!==next)throw fail('concurrent activation detected during rollback',seen.id);
    if(seen.id!==old||!posted){await api('POST','/deployments',body(old));posted=true;report({event:'rollback_posted',attempt:i+1,target:old,observed:seen.id||null});}
    seen=await observe();if(seen.error)last=seen.error;
    restored=seen.id===old;
   }catch(e){if(e.cause===error)throw e;last=e;seen=await observe();}
   if(!restored&&i<3)await wait(2000*(i+1));
  }
  if(!restored)throw fail('rollback FAILED after '+(posted?'posting':'attempting')+' restore of '+old+'; '+describe(last||Error('restore not confirmed'))+'; manual intervention required',seen.id);
  // Re-fence a late activation with a bounded retry. A failed POST or an
  // uncertain observation afterwards is retried; a third-party version is never
  // overwritten. Each attempt is reported.
  const fence=async(from,phase)=>{
   let current=from;
   for(let i=0;i<FENCE_ATTEMPTS;i++){
    if(current.id&&current.id!==old&&current.id!==next)throw fail('concurrent activation detected during '+phase+'; no further fence attempted',current.id);
    let postFailed=false;
    try{await api('POST','/deployments',body(old));}catch(e){postFailed=true;last=e;}
    current=await observe();if(current.error)last=current.error;
    report({event:'fence_attempt',phase,attempt:i+1,target:old,outcome:current.id===old?'confirmed':postFailed?'post_failed':'unconfirmed',observed:current.id||null});
    if(current.id===old)return current;
    if(i<FENCE_ATTEMPTS-1)await wait(2000*(i+1));
   }
   throw fail('late activation of '+next+' could not be fenced after '+FENCE_ATTEMPTS+' attempts; '+describe(last||Error('restore not confirmed'))+'; manual intervention required',current.id);
  };
  // A late-applied activation could flip production back to the candidate.
  // Watch for a settle window and re-fence if it appears. Only needed when the
  // activation POST outcome was never confirmed.
  const settleChecks=activationConfirmed?0:Math.ceil(activationSettleMs/5000);
  for(let i=0;i<settleChecks;i++){
   await wait(5000);
   seen=await observe();if(seen.error)last=seen.error;
   if(seen.id===next){report({event:'late_activation_fenced',target:old});await fence(seen,'settle window');}
   else if(seen.id&&seen.id!==old)throw fail('concurrent activation detected after rollback',seen.id);
  }
  let probeFailure;
  if(rollbackProbe){
   const oldCommit=all.find(b=>b.name==='RELEASE_COMMIT')?.text,stop=now()+RELEASE_PROBE_WINDOW_MS;
   let healthy=false,lastProbeError;
   // A failing rollbackProbe is retried (propagation) but its error is kept and
   // never bypasses the final observe/fence below.
   try{
    for(let i=0;i<RELEASE_PROBE_ATTEMPTS&&(i===0||now()<stop);i++){
     try{const r=await rollbackProbe();if(r?.source_commit===oldCommit&&r.release_ready===true&&r.anonymous_blocked===true&&(await activeWithRetry())===old){healthy=true;break;}}catch(e){lastProbeError=e;}
     if(i<RELEASE_PROBE_ATTEMPTS-1&&now()<stop)await wait(Math.min(RELEASE_PROBE_INTERVAL_MS,stop-now()));
    }
    if(!healthy)probeFailure=Error('rolled back to '+old+' but prior readiness is unverified'+(lastProbeError?' (last rollbackProbe error: '+describe(lastProbeError)+')':''),{cause:lastProbeError??error});
   }catch(e){probeFailure=Error('rollbackProbe aborted unexpectedly ('+describe(e)+')',{cause:e});}
  }
  // "rolled back" is only reported when the final observation confirmed it.
  // An unreadable state here (even after a confirmed activation) needs a human.
  // This runs even when the rollback probe failed, so a failing probe can never
  // leave a late activation un-fenced; its error is combined, not replaced.
  let finalFailure,live;
  try{
   let finalSeen=await observe();
   if(finalSeen.error)last=finalSeen.error;
   if(finalSeen.id===next){report({event:'late_activation_fenced',target:old});finalSeen=await fence(finalSeen,'final confirmation');}
   else if(finalSeen.id&&finalSeen.id!==old)throw fail('concurrent activation detected after rollback',finalSeen.id);
   live=finalSeen.id;
   if(finalSeen.id!==old)throw fail('rollback to '+old+' could not be confirmed ('+describe(last||Error('state unreadable'))+'); manual intervention required',finalSeen.id);
  }catch(e){finalFailure=e;}
  if(probeFailure&&finalFailure){
   const combined=Error(error.message+'; '+describe(probeFailure)+'; final observe/fence also failed: '+describe(finalFailure),{cause:error});
   combined.errors=[error,probeFailure,finalFailure];throw combined;
  }
  if(finalFailure)throw finalFailure;
  if(probeFailure){
   const failure=Error(error.message+'; '+describe(probeFailure)+'; live version='+(live||'unknown'),{cause:error});
   failure.errors=[error,probeFailure];throw failure;
  }
  throw Error(error.message+'; rolled back to '+old,{cause:error});
 }
}
// Reads the live Durable Object migration tag from the account script list. Any
// transport/API failure throws; a missing worker row or tag resolves to undefined
// so verifyMigrationTag rejects it. `fetchImpl` is injectable for tests.
export function migrationTagReader({account,token,worker,fetchImpl=fetch}){
 return async()=>{
  const r=await fetchImpl('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts',{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(45000)});
  const j=await r.json();
  if(!r.ok||!j?.success||!Array.isArray(j.result))throw Error('Cloudflare script list failed: HTTP '+r.status);
  return j.result.find(x=>x?.id===worker)?.migration_tag;
 };
}
// Message plus the cause chain / combined errors, so no failure is hidden.
export function formatError(e,depth=0){
 if(!(e instanceof Error)||depth>5)return String(e);
 const parts=[e.message];
 if(Array.isArray(e.errors))parts.push('errors: ['+e.errors.map(x=>formatError(x,depth+1)).join(' | ')+']');
 else if(e.cause!==undefined)parts.push('caused by: '+formatError(e.cause,depth+1));
 return parts.join('; ');
}
export function buildChildEnv(env=process.env){
 const out={};
 for(const k of ['PATH','HOME','TMPDIR','TEMP','TMP','SystemRoot','USERPROFILE','LANG','LC_ALL'])if(typeof env[k]==='string')out[k]=env[k];
 return out;
}
export async function main(){
 const env=process.env,token=env.CLOUDFLARE_API_TOKEN,account=env.CLOUDFLARE_ACCOUNT_ID,worker=env.CLOUDFLARE_WORKER_NAME,origin=env.CLOUDFLARE_ORIGIN,readiness=env.MCP_RELEASE_READINESS_TOKEN,expectedProfile=env.EXPECTED_TOOL_PROFILE||undefined,requireSecContact=env.REQUIRE_SEC_CONTACT==='1';
 if(env.CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER!=='1')throw Error('Exclusive writer policy not confirmed; no production changes made.');
 if(!token||!account||!worker||!origin||!readiness)throw Error('Missing release credential or target configuration. No production changes made.');
 if(!/^[a-f0-9]{32}$/i.test(account)||!/^[a-z0-9-]+$/.test(worker)||!/^https:\/\/[a-z0-9.-]+$/.test(origin))throw Error('Invalid release target');
 const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
 if(env.GITHUB_SHA&&env.GITHUB_SHA!==commit)throw Error('Checkout commit mismatch');
 await mkdir('.release',{recursive:true});
 await writeFile('.release/wrangler.production.jsonc',JSON.stringify({vars:{RELEASE_COMMIT:commit}}));
 execFileSync(process.execPath,['scripts/build-release.mjs'],{stdio:'inherit',env:buildChildEnv(env)});
 const bytes=await readFile('.release/worker.mjs'),manifest=JSON.parse(await readFile('.release/manifest.local.json','utf8'));
 if(manifest.source_commit!==commit||manifest.bundle_sha256!==hash(bytes))throw Error('Bundle manifest mismatch');
 const api=async(method,path,body)=>{
  const form=body instanceof FormData;const r=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts/'+worker+path,{method,headers:{Authorization:'Bearer '+token,...(body&&!form?{'Content-Type':'application/json'}:{})},...(body?{body:form?body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(45000)});
  const j=await r.json();if(!r.ok||!j.success)throw Error('Cloudflare '+method+' failed: HTTP '+r.status);return j.result;
 };
 const probe=async()=>{
  const opts={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)};
  const [h,anon,ready,denied,scoped]=await Promise.all([fetch(origin+'/health',opts),fetch(origin+'/mcp/readiness',opts),fetch(origin+'/release/readiness',{...opts,headers:{Authorization:'Bearer '+readiness}}),fetch(origin+'/release/readiness',opts),fetch(origin+'/mcp/schema',{...opts,headers:{Authorization:'Bearer '+readiness}})]);
  const statuses={health:h.status,readiness:ready.status,anonymous_mcp:anon.status,anonymous_release:denied.status,scoped_schema:scoped.status};
  const a=h.ok?await h.json().catch(()=>({})): {},b=ready.ok||ready.status===503?await ready.json().catch(()=>({})): {};
  return {...a,statuses,...probeVerdict({health:a,readiness:b,readyOk:ready.ok,expectedProfile,requireSecContact}),anonymous_blocked:[anon,denied,scoped].every(x=>[401,403].includes(x.status))};
 };
 // Match the trusted production binding before sending the scoped readiness bearer.
 const current=await api('GET','/deployments');
 const previous=await api('GET','/versions/'+active(current.deployments[0]));
 if(bindings(previous).find(b=>b.name==='PUBLIC_ORIGIN')?.text!==origin)throw Error('Configured origin differs from production binding; no readiness credential sent');
 const localConfig=JSON.parse(stripJsonc(await readFile('wrangler.jsonc','utf8')));
 const readMigrationTag=migrationTagReader({account,token,worker});
 try{assertKillSwitchReleasable(bindings(previous).find(b=>b.name===KILL_SWITCH_VAR),localConfig);}
 catch(e){
  if(env.RELEASE_PREFLIGHT_ONLY==='1'&&e instanceof MaintenanceModeError)console.log(JSON.stringify({preflight:true,kill_switch:'engaged',maintenance:true,intentional:true,release_ready:false,no_production_changes:true}));
  throw e;
 }
 const drift=configDrift(localConfig,previous);
 if(drift.length)throw Error('wrangler.jsonc differs from production and cannot be applied by a guarded release ('+drift.join('; ')+'); apply the configuration change through a reviewed wrangler deploy first. No production changes made.');
 const migrationTag=await verifyMigrationTag({localConfig,readMigrationTag});
 // Validate the existing scoped endpoint before making a new version.
 const pre=await fetch(origin+'/release/readiness',{headers:{Authorization:'Bearer '+readiness},redirect:'error',signal:AbortSignal.timeout(10000)});
 if(!pre.ok){
  const body=pre.status===503?await pre.json().catch(()=>({})):{};
  if(body.status==='maintenance'&&body.code==='SERVICE_DISABLED')throw Error('Kill switch state is contradictory: the production binding reports '+KILL_SWITCH_VAR+'="0" but the readiness endpoint reports maintenance. No production changes made.');
  throw Error('Release readiness credential invalid or unavailable; no production changes made');
 }
 if(env.RELEASE_PREFLIGHT_ONLY==='1'){console.log(JSON.stringify({preflight:true,active_version:active(current.deployments[0]),credential_scope:'release_readiness',config_drift:drift,migration_tag_verified:migrationTag,no_production_changes:true}));return;}
 const result=await runRelease({api,probe,rollbackProbe:probe,bytes,commit,localConfig,readMigrationTag,exclusiveWriter:env.CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER==='1',report:event=>console.log(JSON.stringify(event))});
 console.log(JSON.stringify(result,null,2));
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){try{await main();}catch(e){const code=exitCodeFor(e);console.error((code===EXIT_MAINTENANCE?'Release NOT performed (deliberate maintenance mode, not a readiness pass): ':'Release failed: ')+formatError(e));process.exitCode=code;}}
