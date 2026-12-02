// Score supplied rankings against an independently judged pool. No network.
//   node scripts/benchmarks/judged-pool.mjs --pool pool.json [--rankings rankings.json] [--split fresh] [--require-human] [--output out.json]
// Rankings come from the pool's "rankings" map or a separate JSON object
// {query_id:[url,...]}. Missing rankings fail; they are never treated as empty.
import {parseArgs} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {evaluatePool,SPLITS} from '../lib/judgments.mjs';
const {values}=parseArgs({args:process.argv.slice(2),options:{pool:{type:'string'},rankings:{type:'string'},split:{type:'string',multiple:true},output:{type:'string'},'require-human':{type:'boolean',default:false}},strict:true,allowPositionals:false});
if(!values.pool?.trim())throw new Error('--pool is required');
for(const name of ['rankings','output'])if(values[name]!==undefined&&!values[name].trim())throw new Error('--'+name+' requires a non-empty operand');
const splits=values.split??SPLITS;for(const s of splits)if(!SPLITS.includes(s))throw new Error('--split must be one of '+SPLITS.join(', '));
globalThis.fetch=()=>{throw new Error('Judged pool scoring must not perform network requests');};
const poolText=await readFile(values.pool,'utf8'),pool=JSON.parse(poolText);
if(values['require-human']&&pool.judgment_origin!=='independent_human')throw new Error('--require-human: pool judgment_origin is '+pool.judgment_origin+', not independent_human');
const rankings=values.rankings?JSON.parse(await readFile(values.rankings,'utf8')):pool.rankings;
if(!rankings||typeof rankings!=='object')throw new Error('Rankings required (pool.rankings or --rankings)');
const report=await evaluatePool(pool,q=>{if(!Array.isArray(rankings[q.id]))throw new Error('Missing ranking for query '+q.id);return rankings[q.id];},{splits});
report.pool_sha256=createHash('sha256').update(poolText).digest('hex');
const output=JSON.stringify(report,null,2)+'\n';
if(values.output)await writeFile(values.output,output);
process.stdout.write(output);
