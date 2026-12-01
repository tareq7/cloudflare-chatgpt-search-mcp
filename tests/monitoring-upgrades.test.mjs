import test from 'node:test';
import assert from 'node:assert/strict';
import {qualityAlerts,providerHealthSignals} from '../src/core/quality-alerts.js';
import {monitorProduction} from '../scripts/monitor-production.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const row=(extra={})=>({provider:'jina',category:'general',language:'fr',successes:20,errors:0,empty:0,latency_samples:20,latency_ms:10000,...extra});
test('quality regression compares matching dimensions and requires enough samples',()=>{
 const baseline=[row(),row({language:'en',errors:50})];
 const current=[row({errors:10,successes:10,empty:8,latency_ms:100000})];
 const r=qualityAlerts(current,baseline);
 assert.equal(r.status,'degraded');assert.ok(r.alerts.some(x=>x.code==='ERROR_RATE_REGRESSION'));
 assert.ok(r.alerts.some(x=>x.code==='EMPTY_RATE_REGRESSION'));
 assert.ok(r.alerts.some(x=>x.code==='LATENCY_REGRESSION'));
 assert.equal(qualityAlerts([row({successes:2,errors:1})],baseline).status,'insufficient_data');
 assert.equal(qualityAlerts([row()],[row({language:'ar'})]).status,'insufficient_data');
 assert.equal(JSON.stringify(r).includes('query'),false);
});
test('provider health distinguishes no observations, stale evidence, active outage and recovery',()=>{
 const now=100000000;
 const r=providerHealthSignals({
  jina:{configured:true,last_observed:{last_attempt:now-1000,last_http_success:now-1000,last_status:200},circuit:null},
  stale:{configured:true,last_observed:{last_attempt:1,last_http_success:1,last_status:200}},
  idle:{configured:true,last_observed:null},
  failed:{configured:true,last_observed:{last_attempt:now-1000,last_status:503},circuit:{blocked_until:now+1000}},
  off:{configured:false}
 },now);
 assert.equal(r.find(x=>x.provider==='jina').status,'observed_healthy');
 assert.equal(r.find(x=>x.provider==='stale').status,'stale');
 assert.equal(r.find(x=>x.provider==='idle').status,'unobserved');
 assert.equal(r.find(x=>x.provider==='failed').status,'degraded');
 assert.equal(r.find(x=>x.provider==='off').status,'not_configured');
});
const origin='https://tareq-search-mcp.najetareqz.workers.dev',token='a'.repeat(64);
function request({badPrivilege=false,missingMonitoring=false,alerts=[]}={}){
 return async(url,opts={})=>{
  assert.equal(new URL(url).origin,origin);assert.equal(opts.redirect,'error');
  const p=new URL(url).pathname;
  if(p==='/health'){assert.equal(opts.headers?.Authorization,undefined);return Response.json({ok:true,version:VERSION,source_commit:'b'.repeat(40),schema_sha256:SCHEMA_HASH,tools:TOOL_NAMES});}
  if(p==='/release/readiness'&&opts.headers?.Authorization)return Response.json({ok:true,version:VERSION,source_commit:'b'.repeat(40),schema_sha256:SCHEMA_HASH,tool_count:TOOL_NAMES.length,...(!missingMonitoring?{monitoring:{schema:1,provider_probes:0,generated_at:new Date().toISOString(),providers:[],quality:{status:alerts.length?'degraded':'insufficient_data',alerts}}}:{})});
  return new Response(null,{status:badPrivilege?200:401});
 };
}
test('monitor checks private numeric diagnostics without calling any provider',async()=>{
 const r=await monitorProduction({origin,token,request:request()});
 assert.equal(r.ok,true);assert.equal(r.provider_probes,0);assert.equal(r.quality.status,'insufficient_data');
});
test('monitor fails closed on missing diagnostics, privilege leakage and regression',async()=>{
 for(const flags of [{badPrivilege:true},{missingMonitoring:true}])await assert.rejects(monitorProduction({origin,token,request:request(flags)}));
 const r=await monitorProduction({origin,token,request:request({alerts:[{severity:'error',code:'ERROR_RATE_REGRESSION',provider:'jina'}]})});
 assert.equal(r.ok,false);assert.equal(r.alerts[0].code,'ERROR_RATE_REGRESSION');
 let called=false;await assert.rejects(monitorProduction({origin:'https://evil.example',token,request:()=>{called=true;}}));assert.equal(called,false);
});

test('SQLite monitoring reports and cached reranks use the real coordinator path',{timeout:60000},async()=>{
 const {build}=await import('esbuild');
 const {Miniflare,convertV4MiniflareOptions}=await import('miniflare');
 const {mkdtemp,rm,readFile}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=await mkdtemp(join(tmpdir(),'search-monitor-'));let mf,calls=0;
 try{
  const fixture="import {SearchCoordinator as Base} from './src/coordinator.js'; export class SearchCoordinator extends Base {seed(rows,now){this.recordQuality(rows,now);return true;}} export default {async fetch(req,env){const {method,args=[]}=await req.json();if(!['execute','seed','monitoringReport'].includes(method))return new Response(null,{status:403});return Response.json(await env.SEARCH_COORDINATOR.getByName('monitor-test')[method](...args));}};";
  await build({stdin:{contents:fixture,resolveDir:process.cwd(),sourcefile:'monitor-fixture.js'},bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'monitor-test',JINA_API_KEY:'fixture-key',JINA_RERANK_MODEL:'jina-reranker-v3.5'},outboundService:async req=>{
   assert.equal(new URL(req.url).origin,'https://api.jina.ai');calls++;await new Promise(r=>setTimeout(r,25));
   const body=await req.json();return Response.json({results:body.documents.map((_,index)=>({index,relevance_score:1-index/10}))});
  }}));
  const call=async(method,args=[])=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method,args})});assert.equal(r.status,200);return r.json();};
  const args={query:'fixture intent',documents:['relevant passage','other passage'],model:'jina-reranker-v3.5',top_n:2};
  const pair=await Promise.all([call('execute',['jina_rerank',args]),call('execute',['jina_rerank',args])]);
  assert.ok(pair.every(x=>x.ok));assert.equal(calls,1);assert.ok(pair.some(x=>x.value.cache.status==='coalesced'));
  assert.equal((await call('execute',['jina_rerank',args])).value.cache.status,'hit');assert.equal(calls,1);
  await call('execute',['jina_rerank',{...args,documents:['changed relevant passage','other passage']}]);assert.equal(calls,2);
  await call('execute',['jina_rerank',{...args,model:'jina-reranker-v2-base-multilingual'}]);assert.equal(calls,3);
  await call('execute',['jina_rerank',{...args,fresh:true}]);assert.equal(calls,4);
  const now=Date.now(),base={provider:'jina',category:'general',language:'fr',samples:20,successes:20,errors:0,skipped:0,partial:0,empty:0,latency_samples:20,latency_ms:10000,returned:20,valid_urls:20,distinct_urls:20,duplicates:0,official_domain_urls:0,dated_urls:0,recent_urls:0,comparable_urls:0,exclusive_urls:0};
  await call('seed',[[base],now-4*86400000]);await call('seed',[[{...base,successes:10,errors:10,empty:8,latency_ms:100000}],now]);
  const report=await call('monitoringReport',[now]);
  assert.equal(report.provider_probes,0);assert.equal(report.additional_ai_requests,0);assert.equal(calls,4,'report never performs probes');
  assert.ok(report.quality.alerts.some(a=>a.code==='ERROR_RATE_REGRESSION'));assert.equal(report.status,'degraded');
  assert.equal(JSON.stringify(report).includes('fixture-key'),false);assert.equal(JSON.stringify(report).includes('fixture intent'),false);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
