// Where does mergeEvidence place the first primary result, compared with the
// order the search returned? Reciprocal rank of the first primary candidate in
// both orders, per language, with a paired bootstrap interval for the change
// (resampling whole entities, since one organisation can have several cases).
// A view for the development split only: it does not run in CI and changes no
// ranking code. Fixture files with a "reserved" field (the holdout) are refused.
//   node scripts/benchmarks/source-choice-real/ranking-view.mjs [fixtures.json]
import {readFileSync} from 'node:fs';
import {pairedDifference,round,withoutNetwork} from '../../lib/paired-stats.mjs';
import {LANGUAGES,validateFixtures,clusterOfFixtures} from '../source-choice.mjs';
import {DEV_PATH} from './build-fixtures.mjs';

// The fixtures hold at most 8 candidates; a limit and per-domain cap of 8 keep
// every candidate, so the view measures ordering rather than truncation.
const LIMIT=8;

const reciprocalRank=labels=>{const i=labels.indexOf('primary');return i<0?0:1/(i+1);};

export async function rankingView(fixtures){
 if(fixtures.reserved)throw new Error('Fixture set '+(fixtures.split||'')+' is reserved; the ranking view runs on the development split only');
 validateFixtures(fixtures);
 const {mergeEvidence,canonicalSource}=await import('../../../src/providers/aggregate.js');
 return withoutNetwork(async()=>{
  const rows=fixtures.cases.map(c=>{
   const labelOf=new Map(c.candidates.map(r=>[canonicalSource(r.url),r.label]));
   const merged=mergeEvidence([{provider:'fixture',query:c.query,results:c.candidates.map(({label,...row})=>row)}],LIMIT,LIMIT);
   // A candidate mergeEvidence drops counts as not placed (reciprocal rank 0 if it was the only primary).
   const mergedLabels=merged.map(e=>[e.url,...(e.alternate_urls||[])].map(u=>labelOf.get(u)).find(Boolean)||'secondary');
   const firstChanged=canonicalSource(c.candidates[0].url)!==merged[0]?.url;
   return {id:c.id,language:c.language,search_order:reciprocalRank(c.candidates.map(r=>r.label)),merge_evidence:reciprocalRank(mergedLabels),dropped:c.candidates.length-merged.length,first_result_changed:firstChanged};
  });
  const groups={};
  for(const g of ['all',...LANGUAGES]){
   const subset=rows.filter(r=>g==='all'||r.language===g);
   if(!subset.length)continue;
   const d=pairedDifference(Object.fromEntries(subset.map(r=>[r.id,r.merge_evidence])),Object.fromEntries(subset.map(r=>[r.id,r.search_order])),{label:'source-choice-real:mrr:'+g,clusterOf:clusterOfFixtures(fixtures)});
   groups[g]={cases:subset.length,entities:d.clusters,mrr_search_order:d.reference_mean,mrr_merge_evidence:d.current_mean,change:d.mean,ci95:d.ci95,cases_with_dropped_candidates:subset.filter(r=>r.dropped).length,cases_with_first_result_changed:subset.filter(r=>r.first_result_changed).length};
  }
  return {split:fixtures.split,groups,rows};
 });
}

if(process.argv[1]?.endsWith('ranking-view.mjs')){
 const view=await rankingView(JSON.parse(readFileSync(process.argv[2]||DEV_PATH,'utf8')));
 for(const [g,m] of Object.entries(view.groups))console.log(g+' ('+m.cases+' cases): MRR of the first primary result '+round(m.mrr_search_order)+' in search order -> '+round(m.mrr_merge_evidence)+' after mergeEvidence (change '+round(m.change)+', 95% CI '+round(m.ci95[0])+'..'+round(m.ci95[1])+'; first result changed in '+m.cases_with_first_result_changed+' of '+m.cases+'; cases with dropped candidates '+m.cases_with_dropped_candidates+')');
}
