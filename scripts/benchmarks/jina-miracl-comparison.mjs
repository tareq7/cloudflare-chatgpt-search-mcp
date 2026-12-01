import {readFileSync,writeFileSync,appendFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {scoreRanking,summarize} from '../lib/relevance-benchmark.mjs';

export const MODELS=Object.freeze(['jina-reranker-v2-base-multilingual','jina-reranker-v3.5']);
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const key=r=>r.query_id+'\0'+r.model;
export function validateSample(data){
 if(!data||data.dataset!=='mteb/MIRACLReranking'||!Array.isArray(data.queries)||data.queries.length!==210)throw Error('Expected pinned MIRACL sample with 210 queries');
 const seen=new Set();
 for(const q of data.queries){
  if(!q||typeof q.id!=='string'||seen.has(q.id)||!['ar','en','fr'].includes(q.language)||typeof q.query!=='string'||!q.query.trim()||!Array.isArray(q.documents)||q.documents.length!==16)throw Error('Invalid MIRACL query');
  seen.add(q.id);
  const ids=new Set();
  for(const d of q.documents){
   if(!d||typeof d.id!=='string'||ids.has(d.id)||typeof d.text!=='string'||!d.text.trim()||d.text.length>1500||!Number.isInteger(d.grade)||d.grade<0||d.grade>3)throw Error('Invalid MIRACL candidate');
   ids.add(d.id);
  }
  if(!q.documents.some(d=>d.grade>0))throw Error('Each query needs a relevant candidate');
 }
 for(const language of ['ar','en','fr'])if(data.queries.filter(q=>q.language===language).length!==70)throw Error('Expected 70 queries per language');
 return data;
}
export function requestsFor(data,sample_sha256){
 validateSample(data);
 return data.queries.flatMap(q=>MODELS.map(model=>{
  // Grades, qrels and IDs are deliberately excluded from the model input.
  const args={model,query:q.query,documents:q.documents.map(d=>d.text),top_n:16};
  return {query_id:q.id,language:q.language,model,sample_sha256,request_sha256:hash(args),args};
 }));
}
export function validateResult(record,request){
 if(!record||record.query_id!==request.query_id||record.model!==request.model||record.sample_sha256!==request.sample_sha256||record.request_sha256!==request.request_sha256)throw Error('Benchmark result provenance mismatch');
 if(!Array.isArray(record.results)||record.results.length!==16)throw Error('Expected complete 16-candidate permutation');
 const seen=new Set();
 for(const r of record.results){
  if(!Number.isInteger(r?.index)||r.index<0||r.index>=16||seen.has(r.index)||!Number.isFinite(r.relevance_score))throw Error('Invalid ranking permutation');
  seen.add(r.index);
 }
 if(record.elapsed_ms!==undefined&&(!Number.isFinite(record.elapsed_ms)||record.elapsed_ms<0))throw Error('Invalid request latency');
 return record;
}
export function comparisonReport(data,sample_sha256,records){
 const requests=requestsFor(data,sample_sha256),byKey=new Map(requests.map(r=>[key(r),r])),completed=new Map();
 for(const r of records){
  const request=byKey.get(key(r));if(!request)throw Error('Unknown benchmark operation');
  validateResult(r,request);
  const prior=completed.get(key(r));
  if(prior&&JSON.stringify(prior.results)!==JSON.stringify(r.results))throw Error('Conflicting benchmark operation results');
  completed.set(key(r),r);
 }
 const rows=[];
 for(const q of data.queries){
  const grades=Object.fromEntries(q.documents.map(d=>[d.id,d.grade]));
  for(const model of MODELS){
   const r=completed.get(key({query_id:q.id,model}));if(!r)continue;
   // Returned list order is the model ranking. Scores are not compared between models.
   rows.push({id:q.id,language:q.language,model,...scoreRanking(r.results.map(x=>q.documents[x.index].id),grades,10),...(r.elapsed_ms===undefined?{}:{elapsed_ms:r.elapsed_ms})});
  }
 }
 const summarizeGroup=group=>({operations:group.length,...(group.length?summarize(group):{}),latency_measured:group.filter(r=>r.elapsed_ms!==undefined).length,...(group.every(r=>r.elapsed_ms!==undefined)&&group.length?{mean_latency_ms:group.reduce((n,r)=>n+r.elapsed_ms,0)/group.length}:{})});
 const paired=data.queries.filter(q=>MODELS.every(model=>completed.has(key({query_id:q.id,model}))));
 const pairedMetrics=model=>summarizeGroup(rows.filter(r=>r.model===model&&paired.some(q=>q.id===r.id)));
 const report={
  schema:1,dataset:data.dataset,dataset_revision:data.dataset_revision,original_revision:data.original_revision,sample_sha256,
  query_count:data.queries.length,candidates_per_query:16,k:10,models:MODELS,
  complete:completed.size===420,completed_operations:completed.size,expected_operations:420,paired_queries:paired.length,
  metrics:Object.fromEntries(MODELS.map(model=>[model,summarizeGroup(rows.filter(r=>r.model===model))])),
  paired_metrics:Object.fromEntries(MODELS.map(model=>[model,pairedMetrics(model)])),
  by_language:Object.fromEntries(['ar','en','fr'].map(language=>[language,Object.fromEntries(MODELS.map(model=>[model,summarizeGroup(rows.filter(r=>r.model===model&&r.language===language))]))])),
  missing:requests.filter(r=>!completed.has(key(r))).map(r=>({query_id:r.query_id,model:r.model,request_sha256:r.request_sha256})),
  limitations:[...(data.limitations||[]),'Model scores are not calibrated probabilities or entailment judgments.','Incomplete runs must not be compared using unpaired query subsets.','Latency includes client/network and may depend on provider scheduling.'],
  queries:rows,
 };
 if(paired.length){
  const [a,b]=MODELS.map(pairedMetrics);
  report.paired_delta_v35_minus_v2=Object.fromEntries(['ndcg_at_k','mrr_at_k','precision_at_k'].map(m=>[m,b[m]-a[m]]));
 }
 return report;
}
export async function runComparison({data,sample_sha256,records=[],adapter,onResult=()=>{},concurrency=1}){
 const requests=requestsFor(data,sample_sha256),byKey=new Map(requests.map(r=>[key(r),r]));
 const completed=new Map();
 for(const r of records){const q=byKey.get(key(r));if(!q)throw Error('Unknown checkpoint operation');validateResult(r,q);const prior=completed.get(key(r));if(prior&&JSON.stringify(prior.results)!==JSON.stringify(r.results))throw Error('Conflicting checkpoint operation results');completed.set(key(r),r);}
 const pending=requests.filter(r=>!completed.has(key(r))),errors=[];
 if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8)throw Error('Concurrency must be 1..8');
 let cursor=0;
 await Promise.all(Array.from({length:Math.min(concurrency,pending.length)},async()=>{
  while(cursor<pending.length){
   const request=pending[cursor++],started=Date.now();
   try{
    const response=await adapter(request.args,request);
    if(response.model!==request.model)throw Error('Provider returned a different model');
    const record={query_id:request.query_id,model:request.model,sample_sha256,request_sha256:request.request_sha256,results:response.results,elapsed_ms:Date.now()-started};
    validateResult(record,request);await onResult(record);completed.set(key(record),record);
   }catch(e){errors.push({query_id:request.query_id,model:request.model,error:String(e?.message||'Benchmark operation failed').slice(0,160)});}
  }
 }));
 return {...comparisonReport(data,sample_sha256,[...completed.values()]),errors};
}
const readRecords=path=>path&&existsSync(path)?readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
export async function main(argv=process.argv.slice(2)){
 const [input,output,...flags]=argv;
 if(!input||!output)throw Error('Usage: jina-miracl-comparison.mjs sample.json report.json [--prepare requests.jsonl | --import rankings.jsonl | --live checkpoint.jsonl] [--baseline baseline.json] [--concurrency 1..8]');
 const option=name=>{const i=flags.indexOf(name);return i<0?undefined:flags[i+1];};
 const bytes=readFileSync(input),data=validateSample(JSON.parse(bytes.toString('utf8'))),sample_sha256=hash(bytes.toString('utf8'));
 const baseline=option('--baseline');
 if(baseline&&JSON.parse(readFileSync(baseline,'utf8')).sample_sha256!==sample_sha256)throw Error('Pinned benchmark sample changed');
 const prepare=option('--prepare'),importPath=option('--import'),live=option('--live');
 if([prepare,importPath,live].filter(Boolean).length!==1)throw Error('Choose exactly one execution mode');
 if(prepare){
  const requests=requestsFor(data,sample_sha256);
  writeFileSync(prepare,requests.map(r=>JSON.stringify(r)).join('\n')+'\n',{mode:0o600});
  writeFileSync(output,JSON.stringify({prepared:true,sample_sha256,requests:requests.length,contains_judgment_labels:false},null,2)+'\n');
  return {prepared:true,sample_sha256,requests:requests.length};
 }
 let report;
 if(importPath)report=comparisonReport(data,sample_sha256,readRecords(importPath));
 else{
  const token=process.env.JINA_API_KEY;
  if(!token)throw Error('JINA_API_KEY is required for --live; use --prepare/--import with the production MCP instead');
  const adapter=async args=>{
   const r=await fetch('https://api.jina.ai/v1/rerank',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({...args,return_documents:false}),redirect:'error',signal:AbortSignal.timeout(45000)});
   if(!r.ok)throw Error('Jina rerank HTTP '+r.status);
   const result=await r.json();return {model:result.model||args.model,results:result.results};
  };
  report=await runComparison({data,sample_sha256,records:readRecords(live),adapter,concurrency:Number(option('--concurrency')||1),onResult:r=>appendFileSync(live,JSON.stringify(r)+'\n',{mode:0o600})});
 }
 writeFileSync(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
 console.log(JSON.stringify({complete:report.complete,sample_sha256,completed_operations:report.completed_operations,paired_queries:report.paired_queries,metrics:report.metrics,by_language:report.by_language,errors:report.errors||[]},null,2));
 if(!report.complete)process.exitCode=2;
 return report;
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)await main();
