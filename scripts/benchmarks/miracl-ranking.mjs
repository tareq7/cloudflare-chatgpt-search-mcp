import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {mergeEvidence} from '../../src/providers/aggregate.js';
import {scoreRanking,summarize} from '../lib/relevance-benchmark.mjs';
const [input,output,baseline]=process.argv.slice(2);
if(!input||!output)throw new Error('Usage: miracl-ranking.mjs sample.json report.json [baseline.json]');
const data=JSON.parse(readFileSync(input,'utf8'));
if(data.queries.length!==210)throw new Error('Expected exactly 210 queries');
const ids=new Set(),rows=[];
for(const q of data.queries){
 if(ids.has(q.id)||q.documents.length!==16)throw new Error('Invalid benchmark row');
 ids.add(q.id);
 // Synthetic internal identifiers used ONLY for evaluation, not source citations.
 const entries=q.documents.map((d,i)=>({url:'https://benchmark.example.org/'+q.language+'/'+encodeURIComponent(d.id),title:'',content:d.text,grade:d.grade,original:i}));
 const grades=Object.fromEntries(entries.map(d=>[d.url,d.grade]));
 const lexical=mergeEvidence([{provider:'miracl',query:q.query,results:entries}],16,16,1500).map(r=>r.url);
 const original=entries.map(d=>d.url);
 rows.push({id:q.id,language:q.language,original:scoreRanking(original,grades,10),lexical:scoreRanking(lexical,grades,10)});
}
for(const l of ['en','ar','fr'])if(rows.filter(r=>r.language===l).length!==70)throw new Error('Language quota failed');
const report={dataset:data.dataset,dataset_revision:data.dataset_revision,original_revision:data.original_revision,sample_sha256:createHash('sha256').update(readFileSync(input)).digest('hex'),query_count:rows.length,eligible:data.eligible,method:data.sample_method,limitations:data.limitations,metrics:{original:summarize(rows.map(r=>r.original)),lexical:summarize(rows.map(r=>r.lexical))},by_language:Object.fromEntries(['en','ar','fr'].map(l=>[l,{original:summarize(rows.filter(r=>r.language===l).map(r=>r.original)),lexical:summarize(rows.filter(r=>r.language===l).map(r=>r.lexical))}]))};
if(baseline){const b=JSON.parse(readFileSync(baseline,'utf8'));if(b.sample_sha256!==report.sample_sha256)throw new Error('Benchmark sample changed');for(const l of ['en','ar','fr'])for(const metric of ['ndcg_at_k','mrr_at_k','precision_at_k']){const prior=b.by_language?.[l]?.lexical?.[metric];if(!Number.isFinite(prior)||!Number.isFinite(report.by_language[l].lexical[metric]))throw Error('Missing or invalid baseline metric: '+l+' '+metric);if(report.by_language[l].lexical[metric]+1e-10<prior)throw new Error('Per-language regression: '+l+' '+metric);}}
writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
