import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {mergeEvidence} from '../src/providers/aggregate.js';
import {evaluateSuite,assertThresholds} from './lib/relevance-benchmark.mjs';

const args=process.argv.slice(2),value=flag=>{const i=args.indexOf(flag);return i<0?undefined:args[i+1];};
const dataset=value('--dataset')||fileURLToPath(new URL('../tests/fixtures/relevance-judgments.json',import.meta.url));
const datasetText=await readFile(dataset,'utf8'),suite=JSON.parse(datasetText);
const report=await evaluateSuite(suite,q=>q.ranking||mergeEvidence(q.groups,suite.k||10,100,1500));
report.dataset_sha256=createHash('sha256').update(datasetText).digest('hex');
if(value('--baseline')){
 const baseline=JSON.parse(await readFile(value('--baseline'),'utf8'));
 if(baseline.dataset_sha256!==report.dataset_sha256||baseline.dataset!==report.dataset||baseline.k!==report.k||JSON.stringify(baseline.queries.map(q=>q.id).sort())!==JSON.stringify(report.queries.map(q=>q.id).sort()))throw new Error('Baseline must use the same immutable dataset hash, k and query IDs');
 report.delta=Object.fromEntries(Object.keys(report.metrics).map(key=>[key,report.metrics[key]-baseline.metrics[key]]));
}
if(args.includes('--check'))assertThresholds(report,suite.thresholds);
const output=JSON.stringify(report,null,2)+'\n';
if(value('--output'))await writeFile(value('--output'),output);
process.stdout.write(output);
