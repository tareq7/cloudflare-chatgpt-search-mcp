// Scores the MCP's merge-and-rank step (mergeEvidence) on fixed BEIR candidates
// from scripts/benchmarks/beir.py, against the BM25 order it starts from.
//   node beir-ranking.mjs sample.json report.json [--baseline baseline.json | --write-baseline baseline.json]
// --baseline fails on a regression (src: scripts/lib/paired-stats.mjs); the
// baseline is only rewritten on purpose, with --write-baseline.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {scoreRanking,summarize} from '../lib/relevance-benchmark.mjs';
import {pairedDifference,compareWithBaseline,formatComparison,round,withoutNetwork} from '../lib/paired-stats.mjs';

export const BEIR_DATASETS=Object.freeze(['scifact','nfcorpus','fiqa']);
export const BEIR_METRICS=Object.freeze([{name:'ndcg_at_k'},{name:'mrr_at_k'},{name:'precision_at_k'}]);
const K=10,CANDIDATES=16;

export async function evaluateBeir(sample,{sampleSha256}={}){
 const {mergeEvidence}=await import('../../src/providers/aggregate.js');
 return withoutNetwork(()=>score(sample,sampleSha256,mergeEvidence));
}
function score(sample,sampleSha256,mergeEvidence){
 if(sample?.benchmark!=='beir-fixed-candidates'||!['dev','holdout'].includes(sample.split))throw new Error('Not a BEIR fixed-candidate sample');
 const ids=new Set(),rows=[];
 for(const q of sample.queries){
  if(ids.has(q.id)||!BEIR_DATASETS.includes(q.dataset)||!Array.isArray(q.documents)||q.documents.length!==CANDIDATES)throw new Error('Invalid benchmark row '+q.id);
  ids.add(q.id);
  // Synthetic evaluation URLs, never source citations.
  const entries=q.documents.map(d=>({url:'https://benchmark.example.org/beir/'+q.dataset+'/'+encodeURIComponent(d.id),title:d.title||'',content:d.text,grade:d.grade}));
  const grades=Object.fromEntries(entries.map(d=>[d.url,d.grade]));
  const bm25=entries.map(d=>d.url);
  const mcp=mergeEvidence([{provider:'beir',query:q.query,results:entries}],CANDIDATES,CANDIDATES,1500).map(r=>r.url);
  rows.push({id:q.id,dataset:q.dataset,bm25:scoreRanking(bm25,grades,K),mcp:scoreRanking(mcp,grades,K)});
 }
 for(const d of BEIR_DATASETS)if(rows.filter(r=>r.dataset===d).length!==sample.per_dataset)throw new Error('Dataset quota failed: '+d);
 const groups=[...BEIR_DATASETS,'all'],inGroup=g=>rows.filter(r=>g==='all'||r.dataset===g);
 const metrics={},mcpVsBm25={},perQuery={};
 for(const g of groups){
  const subset=inGroup(g);
  metrics[g]={bm25:summarize(subset.map(r=>r.bm25)),mcp:summarize(subset.map(r=>r.mcp))};
  mcpVsBm25[g]={};
  for(const {name} of BEIR_METRICS){
   const c=pairedDifference(Object.fromEntries(subset.map(r=>[r.id,r.mcp[name]])),Object.fromEntries(subset.map(r=>[r.id,r.bm25[name]])),{label:'beir:'+g+':'+name+':mcp-vs-bm25'});
   mcpVsBm25[g][name]={mean:c.mean,ci95:c.ci95};
  }
  // 'all' is checked too: small losses spread over the datasets can add up.
  perQuery[g]=Object.fromEntries(BEIR_METRICS.map(({name})=>[name,Object.fromEntries(subset.map(r=>[r.id,r.mcp[name]]))]));
 }
 return {schema:1,benchmark:'beir-fixed-candidates',split:sample.split,sample_sha256:sampleSha256,k:K,candidates:CANDIDATES,query_count:rows.length,method:sample.sample_method,limitations:sample.limitations,datasets:sample.datasets,metrics,mcp_vs_bm25:mcpVsBm25,per_query:perQuery};
}

if(process.argv[1]?.endsWith('beir-ranking.mjs')){
 const argv=process.argv.slice(2),flag=name=>{const i=argv.indexOf(name);if(i<0)return undefined;const v=argv[i+1];if(!v)throw new Error(name+' requires a path');argv.splice(i,2);return v;};
 const baselinePath=flag('--baseline'),writePath=flag('--write-baseline');
 const [input,output]=argv;
 if(!input||!output||(baselinePath&&writePath))throw new Error('Usage: beir-ranking.mjs sample.json report.json [--baseline baseline.json | --write-baseline baseline.json]');
 const bytes=readFileSync(input);
 const report=await evaluateBeir(JSON.parse(bytes),{sampleSha256:createHash('sha256').update(bytes).digest('hex')});
 for(const g of Object.keys(report.metrics))console.log(g+': nDCG@10 BM25 '+round(report.metrics[g].bm25.ndcg_at_k)+' -> MCP '+round(report.metrics[g].mcp.ndcg_at_k)+' (MCP - BM25 95% CI '+report.mcp_vs_bm25[g].ndcg_at_k.ci95.map(x=>round(x)).join('..')+')');
 writeFileSync(output,JSON.stringify(report,null,1)+'\n');
 if(writePath){writeFileSync(writePath,JSON.stringify(report,null,1)+'\n');console.log('Wrote baseline '+writePath);}
 if(baselinePath){
  const result=compareWithBaseline(report,JSON.parse(readFileSync(baselinePath,'utf8')),BEIR_METRICS);
  console.log(formatComparison(result.rows));
  if(result.regressions.length){console.error('BEIR ranking regression: '+result.regressions.map(r=>r.group+' '+r.metric).join(', '));process.exitCode=1;}
 }
}
