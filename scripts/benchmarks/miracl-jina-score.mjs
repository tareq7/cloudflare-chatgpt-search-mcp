import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {scoreRanking,summarize} from '../lib/relevance-benchmark.mjs';
const [samplePath,ranksPath,reportPath]=process.argv.slice(2);
if(!samplePath||!ranksPath||!reportPath)throw new Error('Usage: miracl-jina-score.mjs sample.json rankings.json report.json');
const bytes=readFileSync(samplePath),sample=JSON.parse(bytes),ranks=JSON.parse(readFileSync(ranksPath,'utf8')),report=JSON.parse(readFileSync(reportPath,'utf8'));
if(report.model!=='jina-reranker-v3.5'||report.sample_sha256!==createHash('sha256').update(bytes).digest('hex')||sample.queries.length!==210||ranks.length!==210||report.query_count!==210||report.passages!==3360)throw new Error('Recorded benchmark identity mismatch');
const ids=new Set(),rows=[];
for(const [i,q] of sample.queries.entries()){
 const r=ranks[i];
 if(ids.has(q.id)||r.i!==i||r.id!==q.id||r.lang!==q.language||q.documents.length!==16||!Array.isArray(r.rank)||r.rank.length!==16||new Set(r.rank).size!==16||r.rank.some(n=>!Number.isInteger(n)||n<0||n>=16)||!Number.isFinite(r.ms)||r.ms<0)throw new Error('Invalid recorded ranking '+i);
 ids.add(q.id);
 rows.push({language:q.language,ms:r.ms,metrics:scoreRanking(r.rank.map(n=>String(n)),Object.fromEntries(q.documents.map((d,j)=>[String(j),d.grade])),10)});
}
const check=(observed,expected)=>{for(const [k,v] of Object.entries(observed))if(!Number.isFinite(expected?.[k])||Math.abs(v-expected[k])>1e-12)throw new Error('Recorded metric mismatch: '+k);};
const latency=rs=>{const times=rs.map(r=>r.ms).sort((a,b)=>a-b);return {median_ms:times[Math.ceil(times.length*.5)-1],p95_ms:times[Math.ceil(times.length*.95)-1]};};
check(summarize(rows.map(r=>r.metrics)),report.metrics);
check(latency(rows),report.latency);
for(const l of ['ar','en','fr']){
 const group=rows.filter(r=>r.language===l);
 if(group.length!==70||report.by_language[l]?.queries!==70)throw new Error('Language count mismatch');
 check(summarize(group.map(r=>r.metrics)),report.by_language[l]);
 check(latency(group),report.by_language[l]);
}
console.log('Verified recorded Jina benchmark: 210 query rankings, 3360 candidates, all metrics and latency quantiles.');
