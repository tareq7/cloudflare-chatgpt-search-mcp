import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {mergeEvidence} from '../src/providers/aggregate.js';
import {evaluateSuite,assertThresholds} from './lib/relevance-benchmark.mjs';

const {values}=parseArgs({args:process.argv.slice(2),options:{dataset:{type:'string'},baseline:{type:'string'},output:{type:'string'},check:{type:'boolean',default:false}},strict:true,allowPositionals:false});
for(const name of ['dataset','baseline','output'])if(values[name]!==undefined&&!values[name].trim())throw new Error('--'+name+' requires a non-empty operand');
const dataset=values.dataset??fileURLToPath(new URL('../tests/fixtures/relevance-judgments.json',import.meta.url));
const datasetText=await readFile(dataset,'utf8'),suite=JSON.parse(datasetText);
const datasetHash=createHash('sha256').update(datasetText).digest('hex');
const DEFAULT_DATASET_SHA256='717ef444e596b04bcacc36c81dd5ab9ab1e79e9a739d4a8e283ce93477aa1db7';
if(values.check&&values.dataset===undefined&&datasetHash!==DEFAULT_DATASET_SHA256)throw new Error('Default judgment dataset changed; review judgments and intentionally update the pinned SHA-256');
const report=await evaluateSuite(suite,(q,k)=>q.ranking||mergeEvidence(q.groups,k,3,1000));
report.dataset_sha256=datasetHash;
if(values.baseline){
 const baseline=JSON.parse(await readFile(values.baseline,'utf8'));
 if(baseline.dataset_sha256!==report.dataset_sha256||baseline.dataset!==report.dataset||baseline.k!==report.k||JSON.stringify(baseline.queries.map(q=>q.id).sort())!==JSON.stringify(report.queries.map(q=>q.id).sort()))throw new Error('Baseline must use the same immutable dataset hash, k and query IDs');
 report.delta=Object.fromEntries(Object.keys(report.metrics).map(key=>[key,report.metrics[key]-baseline.metrics[key]]));
 if(values.check)for(const key of ['ndcg_at_k','mrr_at_k','precision_at_k','judged_coverage']){if(!Number.isFinite(baseline.metrics[key])||report.delta[key]<-1e-10)throw new Error('Benchmark regression against baseline: '+key);}
}
if(values.check)assertThresholds(report,suite.thresholds);
const output=JSON.stringify(report,null,2)+'\n';
if(values.output)await writeFile(values.output,output);
process.stdout.write(output);
