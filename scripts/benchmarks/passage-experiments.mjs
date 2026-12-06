// Dev-split experiments for passage selection settings (docs/passage-selection.md,
// sections 4 and 6). Each configuration is scored with the SciFact passage
// benchmark, compared per pair with the legacy setting (claims as clusters),
// checked against the dev baseline under the benchmarks.md regression rule,
// and timed against a reference copy of passages.js. Never run on the holdout.
//   node passage-experiments.mjs dev-sample.json out.json --reference <passages.js>
//     [--baseline scripts/benchmarks/passages-baseline.json] [--configs legacy,K1,K1+K3] [--relative-to K4] [--runs 300]
// --relative-to also compares every target with that configuration (procedure step 4).
// Without --configs it runs the recorded PROCEDURE.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {evaluatePassages,claimOf,passageMetricsFor,PASSAGE_METRICS,QUOTE_PROBES} from './passages.mjs';
import {measureSelectionCpu,cpuPage,cpuScenarios,loadSelection,RUNS} from './passage-cpu.mjs';
import {pairedDifference,compareWithBaseline,round} from '../lib/paired-stats.mjs';
import {LEGACY_SELECTION} from '../../src/research/passages.js';

// Candidate settings; a configuration name joins them with '+', e.g. 'K1+K3'.
export const CANDIDATES=Object.freeze({K1:{terms:'content'},K2:{folding:'plural'},K3:{weighting:'page_idf'},K4:{windows:'sentence'},K5:{fallback:'relaxed'}});
// The decision procedure as run on dev (section 6): every configuration evaluated,
// in order, and the configuration K5 was compared with in step 4.
export const PROCEDURE=Object.freeze({configs:Object.freeze(['legacy','K1','K2','K3','K4','K4+K5']),relative_to:'K4'});
export const TARGETS=Object.freeze({T1:{variant:'long',metric:'hit_at_1',higherIsBetter:true},T2:{variant:'single',metric:'no_passage',higherIsBetter:false},T3:{variant:'single',metric:'hit_at_1',higherIsBetter:true},T4:{variant:'long',metric:'hit_at_3',higherIsBetter:true},T5:{variant:'single',metric:'hit_at_3',higherIsBetter:true}});
export const CPU_LIMIT=1.2,MIN_GAIN=0.01,MIN_FALLBACK_PRECISION=0.5,MIN_LONG_FALLBACK_PAIRS=5;

// An explicit full selection object on top of LEGACY_SELECTION.
export function configuration(name){
 if(name==='legacy')return {name,selection:{...LEGACY_SELECTION}};
 const parts=name.split('+');
 if(!parts.every(p=>Object.hasOwn(CANDIDATES,p))||new Set(parts).size!==parts.length)throw new Error('Unknown configuration '+name);
 return {name,selection:Object.assign({...LEGACY_SELECTION},...parts.map(p=>CANDIDATES[p]))};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const matchesBaseline=(report,baseline)=>['selection','quotes','per_query'].every(k=>same(report[k],baseline[k]));
// Improves by at least MIN_GAIN with the 95% interval wholly on the better side of zero.
const improves=(t,{higherIsBetter})=>higherIsBetter?t.delta>=MIN_GAIN-1e-12&&t.ci95[0]>0:t.delta<=-MIN_GAIN+1e-12&&t.ci95[1]<0;

const targetsAgainst=(report,reference,label)=>Object.fromEntries(Object.entries(TARGETS).map(([k,t])=>{const c=pairedDifference(report.per_query[t.variant][t.metric],reference.per_query[t.variant][t.metric],{label:label+':'+t.variant+':'+t.metric,clusterOf:claimOf});return [k,{...t,mean:c.current_mean,reference_mean:c.reference_mean,delta:c.mean,ci95:c.ci95}];}));

export async function runExperiment({sample,sampleSha256,baseline,legacy,relative,config,modules,page,runs}){
 const report=await evaluatePassages(sample,{sampleSha256,selection:config.selection});
 const differences={};
 for(const variant of ['single','long']){
  differences[variant]={};
  for(const {name} of PASSAGE_METRICS){
   const c=pairedDifference(report.per_query[variant][name],legacy.per_query[variant][name],{label:'passages:experiment:'+config.name+':'+variant+':'+name,clusterOf:claimOf});
   differences[variant][name]={reference_mean:c.reference_mean,current_mean:c.current_mean,delta:c.mean,ci95:c.ci95};
  }
 }
 const targets=Object.fromEntries(Object.entries(TARGETS).map(([k,t])=>{const d=differences[t.variant][t.metric];return [k,{...t,mean:d.current_mean,delta:d.delta,ci95:d.ci95}];}));
 const rows=[];
 for(const group of ['single','long','quotes'])rows.push(...compareWithBaseline({...report,per_query:{[group]:report.per_query[group]}},{...baseline,per_query:{[group]:baseline.per_query[group]}},passageMetricsFor(group),{clusterOf:claimOf}).rows);
 const regressions=rows.filter(r=>r.regression).map(r=>r.group+' '+r.metric);
 const quotesExact=Object.entries(QUOTE_PROBES).every(([probe,shouldMatch])=>report.quotes[(shouldMatch?'found_':'false_match_')+probe].rate===(shouldMatch?1:0));
 const cpu=measureSelectionCpu({modules:[modules.reference,{...modules.current,selection:config.selection}],scenarios:cpuScenarios(page),runs});
 const cpuSummary=Object.fromEntries(Object.entries(cpu.scenarios).map(([s,v])=>[s,{reference_median_ms:v.modules.reference.median_ms,current_median_ms:v.modules.current.median_ms,current_p90_ms:v.modules.current.p90_ms,ratio:v.ratio_of_medians.current}]));
 const fallback=report.diagnostics;
 const usesFallback=config.selection.fallback!=='none';
 const g5=!usesFallback||(fallback.single.fallback_pairs>0&&fallback.single.fallback_hit_at_3>=MIN_FALLBACK_PRECISION&&(fallback.long.fallback_pairs<MIN_LONG_FALLBACK_PAIRS||fallback.long.fallback_hit_at_3>=MIN_FALLBACK_PRECISION));
 const guardrails={G1:!regressions.length,G2:quotesExact,G3:Object.values(cpuSummary).every(s=>s.ratio<=CPU_LIMIT),G4:'npm test, run by hand (section 6)',G5:usesFallback?g5:'n/a'};
 const vsRelative=relative?{name:relative.name,targets:targetsAgainst(report,relative.report,'passages:experiment:'+config.name+':vs:'+relative.name)}:undefined;
 if(vsRelative)vsRelative.improved_targets=Object.entries(vsRelative.targets).filter(([,t])=>improves(t,t)).map(([k])=>k);
 return {name:config.name,selection:config.selection,targets,differences,...(vsRelative?{relative_to:vsRelative}:{}),regressions,quotes:report.quotes,quotes_exact:quotesExact,cpu:cpuSummary,fallback,guardrails,
  eligible_without_g4:guardrails.G1&&guardrails.G2&&guardrails.G3&&g5,improved_targets:Object.entries(targets).filter(([,t])=>improves(t,t)).map(([k])=>k),matches_baseline:matchesBaseline(report,baseline),report};
}

const f=x=>x===null||x===undefined?'n/a':round(x,3).toFixed(3);
const signed=x=>(x>=0?'+':'')+round(x,3).toFixed(3);
export function markdownTable(results){
 const head=['Configuration',...Object.entries(TARGETS).map(([k,t])=>k+' '+t.variant+' '+t.metric),'Regressions (G1)','Quotes exact (G2)','CPU query ms (ratio)','CPU quote ms (ratio)','Fallback precision single / long','Eligible without G4','Improved targets'];
 const lines=['| '+head.join(' | ')+' |','|'+head.map(()=>' --- ').join('|')+'|'];
 for(const r of results){
  const fb=v=>r.fallback[v].fallback_pairs?f(r.fallback[v].fallback_hit_at_3)+' of '+r.fallback[v].fallback_pairs+' ['+f(r.fallback[v].fallback_precision_ci95[0])+', '+f(r.fallback[v].fallback_precision_ci95[1])+']':'none';
  lines.push('| '+[r.name,...Object.values(r.targets).map(t=>f(t.mean)+' ('+signed(t.delta)+' ['+signed(t.ci95[0])+', '+signed(t.ci95[1])+'])'),r.regressions.length?r.regressions.join(', '):'none',r.quotes_exact?'yes':'no',...['query','query_quote'].map(s=>f(r.cpu[s].current_median_ms)+' ('+round(r.cpu[s].ratio,3).toFixed(3)+')'),r.selection.fallback==='none'?'n/a':fb('single')+' / '+fb('long'),r.eligible_without_g4?'yes':'no',r.improved_targets.join(' ')||'none'].join(' | ')+' |');
 }
 return lines.join('\n');
}
export function relativeTable(results){
 const name=results[0].relative_to.name,head=['Configuration',...Object.entries(TARGETS).map(([k,t])=>k+' '+t.variant+' '+t.metric+' vs '+name),'Improved targets vs '+name];
 const lines=['| '+head.join(' | ')+' |','|'+head.map(()=>' --- ').join('|')+'|'];
 for(const r of results)lines.push('| '+[r.name,...Object.values(r.relative_to.targets).map(t=>f(t.mean)+' ('+signed(t.delta)+' ['+signed(t.ci95[0])+', '+signed(t.ci95[1])+'])'),r.relative_to.improved_targets.join(' ')||'none'].join(' | ')+' |');
 return lines.join('\n');
}

if(process.argv[1]?.endsWith('passage-experiments.mjs')){
 const argv=process.argv.slice(2),flag=name=>{const i=argv.indexOf(name);if(i<0)return undefined;const v=argv[i+1];if(!v)throw new Error(name+' requires a value');argv.splice(i,2);return v;};
 const referencePath=flag('--reference'),baselinePath=flag('--baseline')??'scripts/benchmarks/passages-baseline.json',configList=flag('--configs'),configNames=configList?configList.split(','):PROCEDURE.configs,runs=Number(flag('--runs')??RUNS),relativeName=flag('--relative-to')??(configList?undefined:PROCEDURE.relative_to);
 const [input,output]=argv;
 if(!input||!output||!referencePath||!(runs>0))throw new Error('Usage: passage-experiments.mjs dev-sample.json out.json --reference passages.js [--baseline baseline.json] [--configs legacy,K1,...] [--relative-to name] [--runs 300]');
 const bytes=readFileSync(input),sample=JSON.parse(bytes),sampleSha256=createHash('sha256').update(bytes).digest('hex');
 // Experiments use development data only; the holdout is evaluated once, by passages.mjs.
 if(sample?.split!=='dev')throw new Error('Passage experiments run on the dev split only, not '+sample?.split);
 const baseline=JSON.parse(readFileSync(baselinePath,'utf8'));
 const configs=configNames.map(configuration);
 const legacy=await evaluatePassages(sample,{sampleSha256,selection:LEGACY_SELECTION});
 const relative=relativeName?{name:relativeName,report:await evaluatePassages(sample,{sampleSha256,selection:configuration(relativeName).selection})}:undefined;
 const page=cpuPage(sample);
 const modules={reference:{name:'reference',selectPassages:await loadSelection(referencePath,0)},current:{name:'current',selectPassages:await loadSelection('src/research/passages.js',1)}};
 const results=[];
 for(const config of configs){
  const r=await runExperiment({sample,sampleSha256,baseline,legacy,relative,config,modules,page,runs});
  results.push(r);
  console.error('evaluated '+config.name+': eligible without G4 '+r.eligible_without_g4+', improved '+(r.improved_targets.join(' ')||'none'));
 }
 console.log(markdownTable(results));
 if(relative)console.log('\n'+relativeTable(results));
 console.log('\nLegacy equals the baseline '+baselinePath+': '+matchesBaseline(legacy,baseline)+'. Configurations matching it: '+(results.filter(r=>r.matches_baseline).map(r=>r.name).join(', ')||'none')+'.');
 writeFileSync(output,JSON.stringify({schema:1,benchmark:'scifact-passage-selection-experiments',split:sample.split,sample_sha256:sampleSha256,baseline:baselinePath,legacy_equals_baseline:matchesBaseline(legacy,baseline),reference:referencePath,cpu_runs:runs,targets:TARGETS,configurations:results.map(({report,...r})=>r)},null,1)+'\n');
}
