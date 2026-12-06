// Paired comparisons for offline benchmarks: the same queries scored twice
// (two systems, or a baseline and the current code). Deterministic: the
// bootstrap uses a seeded generator, so a report never changes between runs.
import {createHash} from 'node:crypto';

export const BOOTSTRAP_RESAMPLES=2000;
// A regression is a mean drop larger than this, or any drop whose 95% interval
// lies entirely below zero (a consistent drop across queries).
export const DEFAULT_TOLERANCE=0.01;

// mulberry32, seeded from a label so each comparison has its own stream.
export function seededRandom(label){
 let a=createHash('sha256').update(String(label)).digest().readUInt32LE(0);
 return ()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296;};
}
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;

// Mean of paired differences and its 95% percentile bootstrap interval.
export function pairedBootstrap(differences,{resamples=BOOTSTRAP_RESAMPLES,label='paired'}={}){
 if(!Array.isArray(differences)||!differences.length||differences.some(d=>!Number.isFinite(d)))throw new Error('Paired bootstrap needs finite differences');
 const n=differences.length,random=seededRandom(label),means=new Float64Array(resamples);
 for(let r=0;r<resamples;r++){let s=0;for(let i=0;i<n;i++)s+=differences[Math.floor(random()*n)];means[r]=s/n;}
 means.sort();
 const at=q=>means[Math.min(resamples-1,Math.max(0,Math.floor(q*resamples)))];
 return {mean:mean(differences),ci95:[at(0.025),at(0.975)],n};
}

// scores: {id: value}. Both maps must cover exactly the same IDs. The result
// describes current - reference (positive means current scored higher).
export function pairedDifference(current,reference,{label}={}){
 const ids=Object.keys(reference).sort();
 const missing=ids.filter(id=>!Object.hasOwn(current,id)),extra=Object.keys(current).filter(id=>!Object.hasOwn(reference,id));
 if(missing.length||extra.length)throw new Error('Paired comparison needs the same queries: missing '+missing.slice(0,3).join(',')+' extra '+extra.slice(0,3).join(','));
 const result=pairedBootstrap(ids.map(id=>current[id]-reference[id]),{label});
 return {...result,reference_mean:mean(ids.map(id=>reference[id])),current_mean:mean(ids.map(id=>current[id]))};
}

// For a metric where lower is better (an error rate), a rise is the regression.
export function isRegression(comparison,{higherIsBetter=true,tolerance=DEFAULT_TOLERANCE}={}){
 const worse=higherIsBetter?comparison.mean:-comparison.mean;
 const bestCase=higherIsBetter?comparison.ci95[1]:-comparison.ci95[0];
 return worse< -tolerance-1e-12||(worse<0&&bestCase<0);
}

// Compare a report's per-query scores with a baseline report of the same benchmark.
// metrics: [{name, higherIsBetter}]; report.per_query[group][metric] = {id: value}.
export function compareWithBaseline(report,baseline,metrics,{tolerance=DEFAULT_TOLERANCE}={}){
 if(baseline.benchmark!==report.benchmark||baseline.split!==report.split)throw new Error('Baseline is for '+baseline.benchmark+'/'+baseline.split+', report is '+report.benchmark+'/'+report.split);
 if(baseline.sample_sha256!==report.sample_sha256)throw new Error('Benchmark sample changed ('+report.sample_sha256+' vs baseline '+baseline.sample_sha256+'); rebuild the baseline deliberately with --write-baseline');
 const rows=[];
 for(const group of Object.keys(baseline.per_query).sort()){
  if(!report.per_query[group])throw new Error('Report has no group '+group);
  for(const {name,higherIsBetter=true} of metrics){
   const prior=baseline.per_query[group][name],now=report.per_query[group][name];
   if(!prior||!now)throw new Error('Missing per-query metric '+group+'/'+name);
   const c=pairedDifference(now,prior,{label:report.benchmark+':'+group+':'+name+':baseline'});
   rows.push({group,metric:name,higher_is_better:higherIsBetter,baseline:c.reference_mean,current:c.current_mean,change:c.mean,ci95:c.ci95,n:c.n,regression:isRegression(c,{higherIsBetter,tolerance})});
  }
 }
 return {tolerance,rows,regressions:rows.filter(r=>r.regression)};
}

export const round=(x,digits=4)=>Number.isFinite(x)?Math.round(x*10**digits)/10**digits:x;
export function formatComparison(rows){
 return rows.map(r=>(r.regression?'REGRESSION ':'ok ')+r.group+' '+r.metric+': '+round(r.baseline)+' -> '+round(r.current)+' (change '+round(r.change)+', 95% CI '+round(r.ci95[0])+'..'+round(r.ci95[1])+(r.higher_is_better?'':', lower is better')+')').join('\n');
}
