// Deterministic telemetry replay. Feeds recorded or synthetic tool events
// through the SAME pure functions the coordinator uses (search quality,
// outcome classification, extraction outcomes, latency histogram) with a
// frozen clock and recorded elapsed times. Performs no network requests.
// Everything produced here is labelled traffic "synthetic"; it is a software
// regression measurement, never production telemetry or a relevance judgment.
import {createHash} from 'node:crypto';
import {QUALITY_FIELDS,directQuality,aggregateQuality,qualityRates,blankQuality} from '../../src/core/search-quality.js';
import {classifyOutcome,extractionOutcomes,latencyBucket,histogramSummary,bucketLabels,LATENCY_BUCKETS,LATENCY_BOUNDS_MS,OUTCOME_CLASSES} from '../../src/core/telemetry.js';

// Licenses whose terms allow committing fixture content to this repository.
export const FIXTURE_LICENSES=Object.freeze(['CC0-1.0','CC-BY-4.0','CC-BY-SA-4.0','MIT','Apache-2.0']);
const ORIGINS=Object.freeze(['synthetic_fixture','public_licensed']);
const fail=m=>{throw new Error('Invalid replay fixture: '+m);};
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
export const stableJson=v=>JSON.stringify(canonical(v));
export const sha256=text=>createHash('sha256').update(text).digest('hex');

export function validateFixture(f){
 if(!f||typeof f!=='object'||Array.isArray(f))fail('object required');
 if(f.schema!==1)fail('schema must be 1');
 if(typeof f.name!=='string'||!f.name.trim())fail('name required');
 if(!FIXTURE_LICENSES.includes(f.license))fail('license must be one of '+FIXTURE_LICENSES.join(', '));
 if(!ORIGINS.includes(f.origin))fail('origin must be synthetic_fixture or public_licensed');
 if(f.origin==='public_licensed'&&(typeof f.source!=='string'||!f.source.trim()||typeof f.attribution!=='string'||!f.attribution.trim()))fail('public_licensed fixtures need source and attribution');
 const clock=Date.parse(f.clock);if(typeof f.clock!=='string'||!Number.isFinite(clock))fail('clock must be an ISO timestamp');
 if(!Array.isArray(f.events)||!f.events.length||f.events.length>10000)fail('1..10000 events required');
 for(const [i,e] of f.events.entries()){
  if(!e||typeof e!=='object'||typeof e.tool!=='string')fail('event '+i+' needs a tool');
  if(!Number.isFinite(e.elapsed_ms)||e.elapsed_ms<0)fail('event '+i+' needs a non-negative recorded elapsed_ms');
  const kinds=['value','error','groups'].filter(k=>e[k]!==undefined);
  if(kinds.length!==1&&!(kinds.length===2&&kinds.includes('value')&&kinds.includes('groups')))fail('event '+i+' must record exactly one of value or error (groups may accompany value)');
  if(e.error!==undefined&&(typeof e.error!=='object'||e.error===null))fail('event '+i+' error must be an object');
  if(e.groups!==undefined&&!Array.isArray(e.groups))fail('event '+i+' groups must be an array');
 }
 return clock;
}

export function replay(fixture){
 const now=validateFixture(fixture),quality=new Map(),tools=new Map(),extraction=new Map();
 const addQuality=rows=>{for(const r of rows){const key=[r.provider,r.category,r.language].join('\u0000');if(!quality.has(key))quality.set(key,{provider:r.provider,category:r.category,language:r.language,...blankQuality()});const t=quality.get(key);for(const k of QUALITY_FIELDS)t[k]+=r[k];}};
 for(const e of fixture.events){
  const args=e.args||{},error=e.error,value=e.value;
  // Mirrors coordinator.execute: direct quality rows, plus aggregate rows
  // reported by the multi-provider path before merge.
  if(e.tool!=='search_quality_report')addQuality(directQuality(e.tool,args,value,error,e.elapsed_ms,now));
  if(Array.isArray(e.groups))addQuality(aggregateQuality(e.tool,args,e.groups,e.group_errors||[],now));
  const outcome=classifyOutcome(value,error);
  if(!tools.has(e.tool))tools.set(e.tool,{tool:e.tool,calls:0,total_ms:0,outcomes:Object.fromEntries(OUTCOME_CLASSES.map(o=>[o,0])),buckets:new Array(LATENCY_BUCKETS).fill(0)});
  const t=tools.get(e.tool);t.calls++;t.total_ms+=Math.min(180000,Math.round(e.elapsed_ms));t.outcomes[outcome]++;t.buckets[latencyBucket(e.elapsed_ms)]++;
  for(const r of extractionOutcomes(e.tool,value,error)){const key=r.tool+'\u0000'+r.outcome;const x=extraction.get(key)||{tool:r.tool,outcome:r.outcome,pages:0,truncated:0};x.pages+=r.pages;x.truncated+=r.truncated;extraction.set(key,x);}
 }
 const sort=(a,b)=>a<b?-1:a>b?1:0;
 const report={schema:1,traffic:'synthetic',fixture:fixture.name,fixture_license:fixture.license,fixture_origin:fixture.origin,clock:new Date(now).toISOString(),events:fixture.events.length,latency_bounds_ms:[...LATENCY_BOUNDS_MS],
  tools:[...tools.values()].sort((a,b)=>sort(a.tool,b.tool)).map(t=>({tool:t.tool,calls:t.calls,outcomes:t.outcomes,latency_histogram:Object.fromEntries(bucketLabels().map((l,i)=>[l,t.buckets[i]])),latency:histogramSummary(t.buckets),mean_latency_ms:Math.round(t.total_ms/t.calls)})),
  extraction:[...extraction.values()].sort((a,b)=>sort(a.tool+a.outcome,b.tool+b.outcome)),
  quality:[...quality.values()].sort((a,b)=>sort([a.provider,a.category,a.language].join(),[b.provider,b.category,b.language].join())).map(qualityRates),
  notes:['Synthetic replay: deterministic regression of telemetry computation only. Not production traffic, not live provider behaviour and not a relevance judgment.']};
 return report;
}
// Raw fixture strings must never leak into replay output (privacy invariant).
export function assertNoRawEvidence(report,fixture){
 const out=stableJson(report),leaks=[];
 const visit=(x,key)=>{if(typeof x==='string'){if(['url','title','content','query','raw_content','snippet'].includes(key)&&x.length>=8&&out.includes(x))leaks.push(key);}else if(Array.isArray(x))x.forEach(v=>visit(v,key));else if(x&&typeof x==='object')for(const [k,v] of Object.entries(x))visit(v,k);};
 visit(fixture.events,'events');
 if(leaks.length)throw new Error('Replay output contains raw fixture evidence: '+[...new Set(leaks)].join(', '));
}
