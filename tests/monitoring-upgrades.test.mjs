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
