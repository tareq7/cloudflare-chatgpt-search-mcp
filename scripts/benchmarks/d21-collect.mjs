// D21 collection orchestration CLI. Offline by construction: no live transport
// is shipped, fetch is guarded, and collect runs only with --mock, which uses
// the synthetic transport. A real collection needs a separately authorized run
// that injects its own transport through scripts/lib/d21-collection.mjs.
//   node scripts/benchmarks/d21-collect.mjs plan --config <provider-config.json> [--manifest m.json] [--holdout] [--output plan.json]
//   node scripts/benchmarks/d21-collect.mjs collect --plan plan.json --mock (--fresh-budget | --prior-usage usage.json) [--manifest m.json] [--holdout] [--output collection.json]
//   node scripts/benchmarks/d21-collect.mjs export --collection collection.json --judgments <replay-or-pool.json> [--k n] [--ranking-provider p] [--license id] [--allow-partial] [--holdout] [--manifest m.json] [--output replay.json]
//   node scripts/benchmarks/d21-collect.mjs report --collection collection.json [--pool pool.json] [--format markdown|json] [--holdout] [--manifest m.json] [--output report.md]
// Holdout is planned, collected, exported and reported only with --holdout.
// collect exits non-zero when the run halts or aborts, after writing the
// collection for audit. A run refused before dispatch (entitlement, or a plan
// that does not fit the remaining budget) writes nothing and exits non-zero.
// Format and rules: docs/benchmarks.md (D21 collection).
import {parseArgs} from 'node:util';
import {readFileSync,realpathSync,statSync,existsSync,linkSync,unlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,dirname,basename,join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {writeFileAtomic} from '../lib/atomic-write.mjs';
import {buildRequestPlan,verifyPlan,collect,exportReplay,createDirectBackend,createRemoteMcpBackend} from '../lib/d21-collection.mjs';
import {buildReport,renderReportMarkdown} from '../lib/d21-report.mjs';
import {createSyntheticTransport,createFakeClock,SYNTHETIC_RECORDED_AT} from '../lib/d21-synthetic-transport.mjs';
// Guard against accidental network use: nothing here may reach a provider.
globalThis.fetch=()=>{throw new Error('D21 collection CLI must not perform network requests');};
// Parse errors are reported without the parser's excerpt of the file.
const readJson=(path,name)=>{const bytes=readFileSync(path);try{return JSON.parse(bytes);}catch{throw new Error(name+' is not valid JSON: '+path);}};
const COMMON={manifest:{type:'string'},output:{type:'string'},holdout:{type:'boolean',default:false}};
const COMMANDS={
 plan:{config:{type:'string'}},
 collect:{plan:{type:'string'},mock:{type:'boolean',default:false},'fresh-budget':{type:'boolean',default:false},'prior-usage':{type:'string'}},
 export:{collection:{type:'string'},judgments:{type:'string'},k:{type:'string'},'ranking-provider':{type:'string'},license:{type:'string'},'allow-partial':{type:'boolean',default:false}},
 report:{collection:{type:'string'},pool:{type:'string'},judgments:{type:'string'},format:{type:'string',default:'markdown'}},
};
const required=(values,name)=>{if(!values[name]?.trim())throw new Error('--'+name+' is required');return values[name];};
// Writes atomically, never over an input file (directly or through an alias).
function emit(text,output,inputs){
 if(output){
  const target=resolve(output);
  const canonical=existsSync(target)?realpathSync(target):join(realpathSync(dirname(target)),basename(target));
  for(const input of inputs){
   const source=realpathSync(input);
   const sameFile=existsSync(target)&&statSync(target).dev===statSync(source).dev&&statSync(target).ino===statSync(source).ino;
   if(canonical===source||sameFile)throw new Error('Output must not overwrite an input file');
  }
  // Publish without replacing an existing output, even during a concurrent run.
  const temp=target+'.'+process.pid+'.stage';
  try{writeFileAtomic(temp,text);linkSync(temp,target);}
  catch(e){if(e.code==='EEXIST')throw new Error('Output already exists (possibly written by a concurrent run); outputs are never replaced: '+output);throw e;}
  finally{if(existsSync(temp))unlinkSync(temp);}
 }
 process.stdout.write(text);
}
const asJson=v=>JSON.stringify(v,null,1)+'\n';

try{
 const command=process.argv[2];
 if(!Object.hasOwn(COMMANDS,command))throw new Error('Usage: d21-collect.mjs plan|collect|export|report [options] (see the header of this file)');
 const {values}=parseArgs({args:process.argv.slice(3),options:{...COMMON,...COMMANDS[command]},strict:true,allowPositionals:false});
 for(const [name,v] of Object.entries(values))if(typeof v==='string'&&!v.trim())throw new Error('--'+name+' requires a non-empty operand');
 const manifestPath=values.manifest??fileURLToPath(new URL('./d21-manifest.json',import.meta.url));
 const manifest=readJson(manifestPath,'Manifest');
 const splits=values.holdout?['dev','holdout']:['dev'];
 if(command==='plan'){
  const config=required(values,'config');
  emit(asJson(buildRequestPlan(manifest,readJson(config,'Provider config'),{splits})),values.output,[manifestPath,config]);
 }else if(command==='collect'){
  const planPath=required(values,'plan'),plan=readJson(planPath,'Plan');
  if(!values.mock)throw new Error('No live transport is shipped: collect runs only with --mock (synthetic transport). A real collection needs a separately authorized run with declared free-plan entitlements and an injected transport.');
  if(values['fresh-budget']===(values['prior-usage']!==undefined))throw new Error('State prior usage against the budgets: exactly one of --fresh-budget or --prior-usage <usage.json>');
  verifyPlan(manifest,plan);
  if(plan.splits.includes('holdout')&&!values.holdout)throw new Error('The plan includes the holdout split; collect it only with --holdout');
  const priorUsage=values['fresh-budget']?{upstream_searches:0,tavily_credits:0,jina_reranks:0,cost_usd:0}:readJson(values['prior-usage'],'Prior usage');
  // Outputs are create-only: refuse an existing output before running, so a
  // finished collection is never lost to a name clash after the fact.
  if(values.output&&existsSync(resolve(values.output)))throw new Error('Output already exists; outputs are never replaced: '+values.output);
  const clock=createFakeClock(),transport=createSyntheticTransport({manifest,clock});
  const backends=Object.fromEntries(plan.providers.map(p=>[p.provider,p.backend==='direct'?createDirectBackend(p.provider,transport):createRemoteMcpBackend(p.provider,transport)]));
  // A mocked run declares the plan's entitlements; a real run must check them live.
  const declared=Object.fromEntries(plan.providers.map(p=>[p.provider,p.entitlement]));
  // The synthetic transport spends nothing, so a mocked run reserves against a
  // private journal of its own; a real run must use the shared one.
  const journalDir=mkdtempSync(join(tmpdir(),'d21-mock-journal-'));
  let collection;
  try{collection=await collect(manifest,plan,{backends,entitlement:p=>({...declared[p]}),priorUsage,clock,origin:'synthetic_fixture',recordedAt:SYNTHETIC_RECORDED_AT,journalPath:join(journalDir,'journal.json')});}
  finally{rmSync(journalDir,{recursive:true,force:true});}
  emit(asJson(collection),values.output,[manifestPath,planPath,...(values['prior-usage']?[values['prior-usage']]:[])]);
  if(collection.status!=='complete'){process.stderr.write('D21 collection '+collection.status+' at request '+collection.halt.seq+': '+collection.halt.reason+'\n');process.exitCode=1;}
 }else if(command==='export'){
  const collectionPath=required(values,'collection'),judgmentsPath=required(values,'judgments');
  const k=values.k===undefined?undefined:Number(values.k);
  if(k!==undefined&&!Number.isInteger(k))throw new Error('--k must be an integer');
  const replay=exportReplay(manifest,readJson(collectionPath,'Collection'),{judgments:readJson(judgmentsPath,'Judgments source'),k,rankingProvider:values['ranking-provider'],license:values.license,allowPartial:values['allow-partial'],holdout:values.holdout});
  emit(asJson(replay),values.output,[manifestPath,collectionPath,judgmentsPath]);
 }else{
  const collectionPath=required(values,'collection');
  if(!['markdown','json'].includes(values.format))throw new Error('--format must be markdown or json');
  const report=await buildReport(manifest,readJson(collectionPath,'Collection'),{pool:values.pool?readJson(values.pool,'Pool'):undefined,judgments:values.judgments?readJson(values.judgments,'Judgments source'):undefined,holdout:values.holdout});
  emit(values.format==='json'?asJson(report):renderReportMarkdown(report),values.output,[manifestPath,collectionPath,...(values.pool?[values.pool]:[]),...(values.judgments?[values.judgments]:[])]);
 }
}catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}
