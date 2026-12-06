// CPU cost of the search merge step on fixed BEIR candidates (scripts/lib/merge-workload.mjs).
//   node scripts/benchmarks/merge-cpu.mjs --beir dev.json [--src dir] [--workerd] [--output report.json] [--before before.json] [--markdown report.md]
// Node: CPU time per call with process.cpuUsage (50 warm-up calls, 60 rounds of 20).
// workerd (Miniflare, the production runtime): wall time per call timed from outside the
// Worker, whose clocks do not advance during a request: (T(20 calls) - T(0 calls)) / 20
// per round, 30 rounds after 50 warm-up calls. Offline: the Worker has no outbound network.
// --src measures another checkout's src directory, e.g. the code before a change.
// --before adds that earlier report's medians to the Markdown table.
import {readFileSync,writeFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {cpus,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {buildCases,runCase,checkCase} from '../lib/merge-workload.mjs';

const quantile=(sorted,p)=>sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*p)-1)];
const summary=per=>{const s=[...per].sort((a,b)=>a-b);return {median_ms:Number(quantile(s,0.5).toFixed(3)),p95_ms:Number(quantile(s,0.95).toFixed(3))};};
const describe=c=>({label:c.label,function:c.fn,candidates:c.candidates,text:c.text});

export async function measureNode(api,cases,{warmup=50,rounds=60,perRound=20}={}){
 const cpuMs=d=>(d.user+d.system)/1000,out=[];
 for(const c of cases){
  await checkCase(api,c);
  for(let i=0;i<warmup;i++)await runCase(api,c);
  const per=[];
  for(let r=0;r<rounds;r++){const t=process.cpuUsage();for(let i=0;i<perRound;i++)await runCase(api,c);per.push(cpuMs(process.cpuUsage(t))/perRound);}
  out.push({...describe(c),...summary(per)});
 }
 return {runtime:'node',version:process.version,cpu:cpus()[0]?.model||'unknown',method:'process.cpuUsage, '+warmup+' warm-up calls, '+rounds+' rounds of '+perRound,cases:out};
}

export async function measureWorkerd(src,sample,{warmup=50,rounds=30,perRound=20}={}){
 const [{build},{Miniflare,convertV4MiniflareOptions}]=await Promise.all([import('esbuild'),import('miniflare')]);
 const root=await mkdtemp(join(tmpdir(),'merge-cpu-'));let mf;
 try{
  const entry='import * as api from '+JSON.stringify(join(src,'providers/aggregate.js'))+';import {buildCases,runCase,checkCase} from '+JSON.stringify(new URL('../lib/merge-workload.mjs',import.meta.url).pathname)+';'+
   'let cases;export default {async fetch(request){const {op,sample,index,calls}=await request.json();'+
   'if(op==="load"){cases=buildCases(sample);for(const c of cases)await checkCase(api,c);return Response.json(cases.map(c=>c.label));}'+
   'for(let i=0;i<calls;i++)await runCase(api,cases[index]);return Response.json({ok:true});}};';
  await build({stdin:{contents:entry,resolveDir:process.cwd(),loader:'js'},bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:readFileSync(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],outboundService:()=>new Response('offline benchmark',{status:503})}));
  const call=async body=>{const r=await mf.dispatchFetch('https://bench.example/',{method:'POST',body:JSON.stringify(body)});if(!r.ok)throw new Error('workerd: '+r.status+' '+await r.text());return r.json();};
  const labels=await call({op:'load',sample:{queries:sample.queries.slice(0,4)}}),out=[];
  const cases=buildCases(sample);
  for(let index=0;index<labels.length;index++){
   await call({op:'run',index,calls:warmup});
   const per=[];
   for(let r=0;r<rounds;r++){
    const t0=performance.now();await call({op:'run',index,calls:perRound});
    const t1=performance.now();await call({op:'run',index,calls:0});
    per.push(((t1-t0)-(performance.now()-t1))/perRound);
   }
   out.push({...describe(cases[index]),...summary(per)});
  }
  const version=JSON.parse(readFileSync(new URL('../../node_modules/miniflare/package.json',import.meta.url),'utf8')).version;
  return {runtime:'workerd',version:'miniflare '+version,method:'wall time per call from outside the Worker, '+warmup+' warm-up calls, '+rounds+' rounds of (T('+perRound+' calls) - T(0 calls)) / '+perRound,cases:out};
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
}

export function markdown(report,before){
 const lines=[];
 for(const run of report.runs){
  const prior=before?.runs.find(r=>r.runtime===run.runtime);
  lines.push('**'+run.runtime+'** ('+run.version+(run.cpu?', '+run.cpu:'')+'; '+run.method+'), ms per call:','');
  lines.push(prior?'| Case | median before | median after | p95 before | p95 after |':'| Case | median | p95 |',prior?'| --- | --- | --- | --- | --- |':'| --- | --- | --- |');
  for(const c of run.cases){
   const b=prior?.cases.find(x=>x.label===c.label);
   lines.push(prior?'| '+c.label+' | '+(b?.median_ms??'')+' | '+c.median_ms+' | '+(b?.p95_ms??'')+' | '+c.p95_ms+' |':'| '+c.label+' | '+c.median_ms+' | '+c.p95_ms+' |');
  }
  lines.push('');
 }
 return lines.join('\n');
}

if(process.argv[1]?.endsWith('merge-cpu.mjs')){
 const {values}=parseArgs({options:{beir:{type:'string'},src:{type:'string'},workerd:{type:'boolean'},output:{type:'string'},before:{type:'string'},markdown:{type:'string'}}});
 if(!values.beir)throw new Error('Usage: merge-cpu.mjs --beir dev.json [--src dir] [--workerd] [--output report.json] [--before before.json] [--markdown report.md]');
 const sample=JSON.parse(readFileSync(values.beir,'utf8'));
 if(sample.benchmark!=='beir-fixed-candidates'||sample.split!=='dev')throw new Error('merge-cpu uses the BEIR development sample');
 const src=resolve(values.src||new URL('../../src',import.meta.url).pathname);
 const api=await import(pathToFileURL(join(src,'providers/aggregate.js')).href);
 const original=globalThis.fetch;globalThis.fetch=async input=>{throw new Error('Offline benchmark tried to reach the network: '+String(input?.url||input).slice(0,120));};
 const runs=[];
 try{runs.push(await measureNode(api,buildCases(sample)));}finally{globalThis.fetch=original;}
 if(values.workerd)runs.push(await measureWorkerd(src,sample));
 const report={schema:1,benchmark:'merge-cpu',src,runs};
 const md=markdown(report,values.before?JSON.parse(readFileSync(values.before,'utf8')):null);
 console.log(md);
 if(values.output)writeFileSync(values.output,JSON.stringify(report,null,1)+'\n');
 if(values.markdown)writeFileSync(values.markdown,md);
}
