import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {scoreRanking,summarize} from '../lib/relevance-benchmark.mjs';
import {assertFreshDisjoint} from '../lib/judgments.mjs';
const argv=process.argv.slice(2),reserved=[];
for(let i=argv.indexOf('--reserved');i>=0;i=argv.indexOf('--reserved')){if(!argv[i+1])throw new Error('--reserved requires a sample path');reserved.push(argv[i+1]);argv.splice(i,2);}
const [input,output,baseline]=argv;
if(!input||!output)throw new Error('Usage: miracl-ranking.mjs sample.json report.json [baseline.json] [--reserved dev.json --reserved holdout.json]');
const data=JSON.parse(readFileSync(input,'utf8'));
const fresh=data.split==='fresh';
const languages=fresh?data.languages:['en','ar','fr'],perLanguage=fresh?data.per_language:70;
if(!Array.isArray(languages)||!languages.length||!Number.isInteger(perLanguage)||perLanguage<1)throw new Error('Invalid split metadata');
if(data.queries.length!==languages.length*perLanguage)throw new Error('Expected exactly '+languages.length*perLanguage+' queries');
// A fresh split is only usable when proven disjoint from every reserved sample.
// Checked before the ranker is loaded so a contaminated split never runs.
let reservedSampleSha256;
if(fresh){
  assertFreshDisjoint(data,reserved.map(path=>JSON.parse(readFileSync(path,'utf8'))));
  // The reserved files must be the exact pinned development and holdout samples, not just any two disjoint files.
  const pinned=['miracl-baseline.json','miracl-holdout-baseline.json'].map(name=>JSON.parse(readFileSync(new URL(name,import.meta.url),'utf8')).sample_sha256);
  reservedSampleSha256=reserved.map(path=>createHash('sha256').update(readFileSync(path)).digest('hex')).sort();
  if(!pinned.every(h=>reservedSampleSha256.includes(h)))throw new Error('--reserved must include both pinned samples: development '+pinned[0]+' and holdout '+pinned[1]);
}
else if(reserved.length)throw new Error('--reserved applies only to fresh split samples');
const {mergeEvidence}=await import('../../src/providers/aggregate.js');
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
for(const l of languages)if(rows.filter(r=>r.language===l).length!==perLanguage)throw new Error('Language quota failed');
const report={dataset:data.dataset,dataset_revision:data.dataset_revision,original_revision:data.original_revision,sample_sha256:createHash('sha256').update(readFileSync(input)).digest('hex'),query_count:rows.length,split:fresh?'fresh':undefined,reserved_samples_checked:fresh?reserved.length:0,reserved_sample_sha256:fresh?reservedSampleSha256:undefined,low_sample_warning:fresh&&perLanguage<50?'Fewer than 50 queries per language; per-language differences are not statistically reliable.':undefined,audit:data.audit,eligible:data.eligible,method:data.sample_method,limitations:data.limitations,metrics:{original:summarize(rows.map(r=>r.original)),lexical:summarize(rows.map(r=>r.lexical))},by_language:Object.fromEntries(languages.map(l=>[l,{original:summarize(rows.filter(r=>r.language===l).map(r=>r.original)),lexical:summarize(rows.filter(r=>r.language===l).map(r=>r.lexical))}]))};
if(baseline){const b=JSON.parse(readFileSync(baseline,'utf8'));if(b.sample_sha256!==report.sample_sha256)throw new Error('Benchmark sample changed');for(const l of languages)for(const metric of ['ndcg_at_k','mrr_at_k','precision_at_k']){const prior=b.by_language?.[l]?.lexical?.[metric];if(!Number.isFinite(prior)||!Number.isFinite(report.by_language[l].lexical[metric]))throw Error('Missing or invalid baseline metric: '+l+' '+metric);if(report.by_language[l].lexical[metric]+1e-10<prior)throw new Error('Per-language regression: '+l+' '+metric);}}
writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
