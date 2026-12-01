import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
import {writeFile,appendFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
export async function monitorProduction({origin,token,request=fetch,now=Date.now()}){
 if(origin!=='https://tareq-search-mcp.najetareqz.workers.dev')throw Error('Unexpected production origin; no credential sent');
 if(!/^[a-f0-9]{64}$/.test(token||''))throw Error('Missing or invalid monitoring credential');
 const opts={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)},auth={...opts,headers:{Authorization:'Bearer '+token}};
 const [health,ready,...denials]=await Promise.all([
  request(origin+'/health',opts),request(origin+'/release/readiness',auth),
  request(origin+'/release/readiness',opts),request(origin+'/mcp/readiness',opts),
  request(origin+'/mcp/schema',auth),request(origin+'/mcp/readiness',auth),
  request(origin+'/mcp',{...auth,method:'POST',headers:{...auth.headers,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})})
 ]);
 if(!health.ok||!ready.ok)throw Error('Production health/readiness failed: '+health.status+'/'+ready.status);
 if(!denials.every(r=>r.status===401))throw Error('Monitoring credential privilege boundary failed');
 const h=await health.json(),r=await ready.json();
 if(h.version!==VERSION||r.version!==VERSION||h.schema_sha256!==SCHEMA_HASH||r.schema_sha256!==SCHEMA_HASH||
  JSON.stringify([...(h.tools||[])].sort())!==JSON.stringify([...TOOL_NAMES].sort())||r.tool_count!==TOOL_NAMES.length||
  !/^[a-f0-9]{40}$/.test(h.source_commit||'')||h.source_commit!==r.source_commit||r.ok!==true)throw Error('Production version/schema/commit mismatch');
 const m=r.monitoring,stamp=Date.parse(m?.generated_at||'');
 if(m?.schema!==1||m.provider_probes!==0||!Array.isArray(m.providers)||!Array.isArray(m.quality?.alerts)||!Number.isFinite(stamp)||Math.abs(now-stamp)>600000)throw Error('Missing, stale or invalid private monitoring diagnostics');
 // Only bounded codes and numbers enter reports/annotations; never log a response body or token.
 const clean=x=>String(x||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,80);
 const alerts=m.quality.alerts.slice(0,50).map(a=>({code:clean(a.code),severity:a.severity==='error'?'error':'warning',provider:clean(a.provider),category:clean(a.category),language:clean(a.language),...(Number.isFinite(a.current)?{current:a.current}:{}),...(Number.isFinite(a.baseline)?{baseline:a.baseline}:{})}));
 const providers=m.providers.slice(0,40).map(p=>({provider:clean(p.provider),status:clean(p.status),...(Number.isFinite(p.observation_age_ms)?{observation_age_ms:p.observation_age_ms}:{}),...(Number.isInteger(p.last_http_status)?{last_http_status:p.last_http_status}:{})}));
 for(const p of providers)if(p.status==='degraded')alerts.push({code:'PROVIDER_OBSERVED_FAILURE',severity:'error',provider:p.provider});
 const lastProbe=m.scheduled_probes;
 const scheduled_probes=lastProbe?{status:clean(lastProbe.status),probe_count:Number.isInteger(lastProbe.probe_count)?lastProbe.probe_count:0,...(Number.isFinite(lastProbe.age_ms)?{age_ms:lastProbe.age_ms}:{})}:{status:'not_observed',probe_count:0};
 if(scheduled_probes.status==='degraded')alerts.push({code:'SCHEDULED_PROVIDER_PROBE_FAILED',severity:'error'});
 else if(scheduled_probes.status==='not_observed'||scheduled_probes.age_ms>8*3600000)alerts.push({code:'SCHEDULED_PROVIDER_PROBE_UNOBSERVED_OR_STALE',severity:'warning'});
 return {schema:1,ok:!alerts.some(a=>a.severity==='error'),observed_at:new Date(now).toISOString(),version:r.version,source_commit:r.source_commit,tool_count:r.tool_count,
  provider_probes:0,additional_ai_requests:0,authorization_denials:denials.map(x=>x.status),providers,scheduled_probes,
  quality:{status:clean(m.quality.status),minimum_samples:m.quality.minimum_samples||10},alerts};
}
export async function main(){
 let report;
 try{report=await monitorProduction({origin:process.env.CLOUDFLARE_ORIGIN,token:process.env.MCP_RELEASE_READINESS_TOKEN});}
 catch{report={schema:1,ok:false,alerts:[{severity:'error',code:'PRODUCTION_MONITOR_FAILED'}],provider_probes:0};}
 await writeFile('production-monitor.json',JSON.stringify(report,null,2)+'\n');
 if(process.env.GITHUB_STEP_SUMMARY)await appendFile(process.env.GITHUB_STEP_SUMMARY,'### Search MCP production monitor\n\n'+
  'Status: **'+(report.ok?'passed':'failed')+'**. No provider probes or inference were performed.\n\n'+
  (report.providers||[]).map(p=>'- '+p.provider+': '+p.status).join('\n')+'\n\n'+
  'Passive quality status: '+(report.quality?.status||'unavailable')+'.\n');
 for(const a of report.alerts||[])console.log('::'+a.severity+'::'+a.code+(a.provider?' ('+a.provider+')':''));
 console.log(JSON.stringify(report,null,2));
 if(!report.ok)process.exitCode=1;
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)await main();
