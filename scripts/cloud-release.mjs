import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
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
const active=d=>{const vs=d?.versions||[];if(vs.length!==1||vs[0].percentage!==100||!vs[0].version_id)throw Error('Refusing release during a multi-version or missing deployment');return vs[0].version_id;};
const bindings=v=>v.resources.bindings;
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
 while(i<text.length){
  const c=text[i],n=text[i+1];
  if(str){out+=c;if(c==='\\'){out+=n??'';i+=2;continue;}if(c==='"')str=false;i++;continue;}
  if(c==='"'){str=true;out+=c;i++;continue;}
  if(c==='/'&&n==='/'){while(i<text.length&&text[i]!=='\n')i++;continue;}
  if(c==='/'&&n==='*'){const end=text.indexOf('*/',i+2);i=end<0?text.length:end+2;continue;}
  out+=c;i++;
 }
 return out.replace(/,(\s*[}\]])/g,'$1');
}
export function localBindingNames(config){
 return [...(config.kv_namespaces||[]).map(x=>x.binding),...(config.durable_objects?.bindings||[]).map(x=>x.name),...(config.r2_buckets||[]).map(x=>x.binding),...(config.d1_databases||[]).map(x=>x.binding),...(config.services||[]).map(x=>x.binding),...(config.queues?.producers||[]).map(x=>x.binding),...Object.keys(config.vars||{})].filter(Boolean);
}
export function configDrift(config,before,{productionMigrationTag}={}){
 const runtime=before?.resources?.script_runtime||{},drift=[];
 if(!config)return drift;
 if(config.compatibility_date!==undefined&&config.compatibility_date!==runtime.compatibility_date)drift.push('compatibility_date local='+config.compatibility_date+' production='+runtime.compatibility_date);
 if(config.compatibility_flags!==undefined&&!same([...config.compatibility_flags].sort(),[...(runtime.compatibility_flags||[])].sort()))drift.push('compatibility_flags local='+[...config.compatibility_flags].sort().join(',')+' production='+[...(runtime.compatibility_flags||[])].sort().join(','));
 if(config.usage_model!==undefined&&config.usage_model!==runtime.usage_model)drift.push('usage_model local='+config.usage_model+' production='+runtime.usage_model);
 const prod=new Set(bindings(before).map(b=>b.name)),missing=localBindingNames(config).filter(n=>!prod.has(n));
 if(missing.length)drift.push('bindings missing in production: '+missing.sort().join(','));
 const tag=(config.migrations||[]).at(-1)?.tag;
 if(tag&&typeof productionMigrationTag==='string'&&productionMigrationTag!==tag)drift.push('durable_object_migration local='+tag+' production='+(productionMigrationTag||'none'));
 return drift;
}
export async function runRelease({api,probe,bytes,commit,exclusiveWriter=false,wait=sleep,now=Date.now,report=()=>{},rollbackProbe,localConfig,productionMigrationTag,activationSettleMs=60000}){
 if(!exclusiveWriter)throw Error('Exclusive deployment writer required: Cloudflare activation has no compare-and-swap API');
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
 const drift=configDrift(localConfig,before,{productionMigrationTag});
 if(drift.length)throw Error('wrangler.jsonc differs from production and cannot be applied by a guarded release ('+drift.join('; ')+'); apply the configuration change through a reviewed wrangler deploy first. No production changes made.');
 if(localConfig?.migrations?.length&&typeof productionMigrationTag!=='string')report({event:'migration_state_unverified',local_migration_tag:localConfig.migrations.at(-1).tag});
 const metadata={main_module:'worker.mjs',compatibility_date:before.resources.script_runtime.compatibility_date,compatibility_flags:before.resources.script_runtime.compatibility_flags,usage_model:before.resources.script_runtime.usage_model,bindings:all.map(b=>b.name==='RELEASE_COMMIT'?{name:b.name,type:'plain_text',text:commit}:{name:b.name,type:'inherit'}),annotations:{'workers/tag':'v'+VERSION,'workers/message':'Guarded Search MCP cloud release','workers/commit_sha':commit}};
 const form=new FormData();form.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));form.append('worker.mjs',new Blob([bytes],{type:'application/javascript+module'}),'worker.mjs');
 const uploaded=await api('POST','/versions?bindings_inherit=strict',form);
 if(!uploaded?.id)throw Error('Missing uploaded version id');
 const next=uploaded.id,after=await get('/versions/'+next);
 bindingParity(before,after,commit);
 if(active(await deployment())!==old||(await get('/versions?per_page=1')).items?.[0]?.id!==next)throw Error('Concurrent production change; uploaded version left inactive');
 const body=id=>({strategy:'percentage',code_update_strategy:{mode:'deferred',max_delay:DO_UPDATE_DELAY_SECONDS},versions:[{version_id:id,percentage:100}],annotations:{'workers/message':id===next?'Activate verified Search MCP release':'Rollback failed Search MCP release'}});
 const activeWithRetry=async()=>{let last;for(let i=0;i<3;i++){try{return active(await deployment());}catch(e){last=e;if(i<2)await wait(1000*(i+1));}}throw last;};
 const describe=e=>e?.message||String(e);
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
    report({event:'release_probe',attempt:i+1,checks,statuses:r?.statuses});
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
  // still apply later. Re-posting the known-good version is safe for the
  // exclusive writer and fences a late activation.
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
  // A late-applied activation could flip production back to the candidate.
  // Watch for a settle window and re-fence if it appears.
  // Only needed when the activation POST outcome was never confirmed.
  const settleChecks=activationConfirmed?0:Math.ceil(activationSettleMs/5000);
  for(let i=0;i<settleChecks;i++){
   await wait(5000);
   seen=await observe();
   if(seen.id===next){report({event:'late_activation_fenced',target:old});try{await api('POST','/deployments',body(old));}catch(e){last=e;}seen=await observe();if(seen.id!==old)throw fail('late activation of '+next+' could not be fenced; '+describe(last),seen.id);}
   else if(seen.id&&seen.id!==old)throw fail('concurrent activation detected after rollback',seen.id);
  }
  if(rollbackProbe){
   const oldCommit=all.find(b=>b.name==='RELEASE_COMMIT')?.text,stop=now()+RELEASE_PROBE_WINDOW_MS;
   let healthy=false;
   for(let i=0;i<RELEASE_PROBE_ATTEMPTS&&(i===0||now()<stop);i++){
    try{const r=await rollbackProbe();if(r?.source_commit===oldCommit&&r.release_ready===true&&r.anonymous_blocked===true&&(await activeWithRetry())===old){healthy=true;break;}}catch{/* retry transient propagation */}
    if(i<RELEASE_PROBE_ATTEMPTS-1&&now()<stop)await wait(Math.min(RELEASE_PROBE_INTERVAL_MS,stop-now()));
   }
   if(!healthy)throw fail('rolled back to '+old+' but prior readiness is unverified',old);
  }
  throw Error(error.message+'; rolled back to '+old,{cause:error});
 }
}
export async function main(){
 const env=process.env,token=env.CLOUDFLARE_API_TOKEN,account=env.CLOUDFLARE_ACCOUNT_ID,worker=env.CLOUDFLARE_WORKER_NAME,origin=env.CLOUDFLARE_ORIGIN,readiness=env.MCP_RELEASE_READINESS_TOKEN;
 if(env.CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER!=='1')throw Error('Exclusive writer policy not confirmed; no production changes made.');
 if(!token||!account||!worker||!origin||!readiness)throw Error('Missing release credential or target configuration. No production changes made.');
 if(!/^[a-f0-9]{32}$/i.test(account)||!/^[a-z0-9-]+$/.test(worker)||!/^https:\/\/[a-z0-9.-]+$/.test(origin))throw Error('Invalid release target');
 const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
 if(env.GITHUB_SHA&&env.GITHUB_SHA!==commit)throw Error('Checkout commit mismatch');
 await mkdir('.release',{recursive:true});
 await writeFile('.release/wrangler.production.jsonc',JSON.stringify({vars:{RELEASE_COMMIT:commit}}));
 execFileSync(process.execPath,['scripts/build-release.mjs'],{stdio:'inherit'});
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
  const a=h.ok?await h.json().catch(()=>({})): {},b=ready.ok?await ready.json().catch(()=>({})): {};
  return {...a,statuses,release_ready:b.ok===true&&b.version===a.version&&b.source_commit===a.source_commit&&b.schema_sha256===a.schema_sha256&&b.tool_count===a.tools?.length,anonymous_blocked:[anon,denied,scoped].every(x=>[401,403].includes(x.status))};
 };
 // Match the trusted production binding before sending the scoped readiness bearer.
 const current=await api('GET','/deployments');
 const previous=await api('GET','/versions/'+active(current.deployments[0]));
 if(bindings(previous).find(b=>b.name==='PUBLIC_ORIGIN')?.text!==origin)throw Error('Configured origin differs from production binding; no readiness credential sent');
 const localConfig=JSON.parse(stripJsonc(await readFile('wrangler.jsonc','utf8')));
 // Best effort: the account script list reports the applied Durable Object migration tag.
 let productionMigrationTag;
 try{const r=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts',{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(45000)});const j=await r.json();const row=r.ok&&j.success&&Array.isArray(j.result)?j.result.find(x=>x.id===worker):undefined;if(row&&'migration_tag' in row)productionMigrationTag=typeof row.migration_tag==='string'?row.migration_tag:'';}catch{/* reported as unverified */}
 const drift=configDrift(localConfig,previous,{productionMigrationTag});
 if(drift.length)throw Error('wrangler.jsonc differs from production and cannot be applied by a guarded release ('+drift.join('; ')+'); apply the configuration change through a reviewed wrangler deploy first. No production changes made.');
 // Validate the existing scoped endpoint before making a new version.
 const pre=await fetch(origin+'/release/readiness',{headers:{Authorization:'Bearer '+readiness},redirect:'error',signal:AbortSignal.timeout(10000)});
 if(!pre.ok)throw Error('Release readiness credential invalid or unavailable; no production changes made');
 if(env.RELEASE_PREFLIGHT_ONLY==='1'){console.log(JSON.stringify({preflight:true,active_version:active(current.deployments[0]),credential_scope:'release_readiness',config_drift:drift,migration_tag_verified:typeof productionMigrationTag==='string',no_production_changes:true}));return;}
 const result=await runRelease({api,probe,rollbackProbe:probe,bytes,commit,localConfig,productionMigrationTag,exclusiveWriter:env.CLOUDFLARE_EXCLUSIVE_DEPLOYMENT_WRITER==='1',report:event=>console.log(JSON.stringify(event))});
 console.log(JSON.stringify(result,null,2));
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)await main();
