import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeEvidence} from '../src/providers/aggregate.js';
const rank=(query,results)=>mergeEvidence([{provider:'fixture',query,results}],20,20);
test('French accent and plural variants preserve meaningful query relevance',()=>{
 const rows=rank('protection écrans réparations',[
  {url:'https://a.example/irrelevant',title:'Protection dessins decorations',content:''},
  {url:'https://b.example/matching',title:'Protection ecran reparation',content:''},
 ]);
 assert.equal(rows[0].url,'https://b.example/matching');
 assert.ok(rows[0].lexical_relevance>=0.6);
});
test('French function words do not dilute ranking while negation and numbers remain evidence',()=>{
 const rows=rank('Quelles sont les limites de réparations sans garantie 1',[
  {url:'https://a.example/relevant',title:'Limite de reparation sans garantie 1'},
  {url:'https://b.example/opposite',title:'Limite de reparation avec garantie 2'},
 ]);
 assert.equal(rows[0].url,'https://a.example/relevant');
 assert.ok(rows[0].lexical_relevance>rows[1].lexical_relevance);
});
test('government and known publisher domains receive attributable relevance-aware preference',()=>{
 const rows=rank('impôt entreprise remboursement',[
  {url:'https://blog.example/tax',title:'Impôt entreprise remboursement'},
  {url:'https://www.impots.gouv.fr/tax',title:'Impôt entreprise remboursement'},
  {url:'https://unrelated.gov/weather',title:'Weather forecast'},
 ]);
 assert.equal(rows[0].url,'https://www.impots.gouv.fr/tax');
 assert.equal(rows[0].source_kind,'government_domain');
 assert.equal(rows[0].source_authority.basis,'government_domain_pattern');
 assert.equal(rows[0].source_authority.truth_verified,false);
 assert.ok(rows.findIndex(r=>r.url==='https://unrelated.gov/weather')>1);
});
test('official titles, documentation paths and deceptive suffixes do not establish publisher authority',()=>{
 for(const url of ['https://untrusted.example/docs/api','https://gouv.fr.untrusted.example/api','https://docs.untrusted.example/manual']){
  const r=rank('official documentation API',[{url,title:'Official documentation API'}])[0];
  assert.equal(r.source_authority.primary_source_candidate,false);
  assert.equal(r.source_authority.basis,'unverified_publisher');
 }
});
test('known product documentation is a publisher candidate, not proof of every claim',()=>{
 const r=rank('Cloudflare Workers CPU',[{url:'https://developers.cloudflare.com/workers/platform/limits',title:'Cloudflare Workers CPU'}])[0];
 assert.equal(r.source_authority.basis,'known_publisher_domain');
 assert.equal(r.source_authority.publisher_domain,'cloudflare.com');
 assert.equal(r.source_authority.truth_verified,false);
});

import {validateSample,requestsFor,validateResult,comparisonReport,runComparison,MODELS} from '../scripts/benchmarks/jina-miracl-comparison.mjs';
const sample=()=>({dataset:'mteb/MIRACLReranking',dataset_revision:'fixture',original_revision:'fixture',queries:['ar','en','fr'].flatMap(language=>Array.from({length:70},(_,q)=>({id:language+':'+q,language,query:'question '+q,documents:Array.from({length:16},(_,i)=>({id:String(i),text:'Candidate passage '+i,grade:i===15?1:0}))})))});
const response=request=>({query_id:request.query_id,model:request.model,sample_sha256:request.sample_sha256,request_sha256:request.request_sha256,results:Array.from({length:16},(_,i)=>({index:15-i,relevance_score:(16-i)/16})),elapsed_ms:5});
test('210-query comparison excludes grades and qrels from every model payload',()=>{
 const requests=requestsFor(sample(),'fixture-hash');
 assert.equal(requests.length,420);
 assert.deepEqual(new Set(requests.map(x=>x.model)),new Set(MODELS));
 for(const request of requests){
  assert.deepEqual(Object.keys(request.args),['model','query','documents','top_n']);
  assert.equal(request.args.documents.length,16);
  assert.ok(request.args.documents.every(d=>typeof d==='string'));
 }
});
test('benchmark requires exact language quotas, candidate judgments and complete permutations',()=>{
 const data=sample();data.queries[0].language='en';assert.throws(()=>validateSample(data),/70 queries/);
 const request=requestsFor(sample(),'hash')[0],valid=response(request);
 assert.equal(validateResult(valid,request),valid);
 for(const record of [{...valid,request_sha256:'different'},{...valid,model:'unknown'},{...valid,results:valid.results.slice(1)},{...valid,results:valid.results.map(()=>valid.results[0])}])assert.throws(()=>validateResult(record,request));
});
test('paired report abstains from complete comparisons until both models cover all queries',()=>{
 const data=sample(),requests=requestsFor(data,'hash');
 const partial=comparisonReport(data,'hash',[response(requests[0])]);
 assert.equal(partial.complete,false);assert.equal(partial.paired_queries,0);assert.equal(partial.missing.length,419);
 const report=comparisonReport(data,'hash',requests.map(response));
 assert.equal(report.complete,true);assert.equal(report.paired_queries,210);
 for(const language of ['ar','en','fr'])for(const model of MODELS){
  assert.equal(report.by_language[language][model].operations,70);
  assert.equal(report.by_language[language][model].ndcg_at_k,1);
  assert.equal(report.by_language[language][model].mrr_at_k,1);
 }
 assert.equal(report.paired_delta_v35_minus_v2.ndcg_at_k,0);
});
test('live adapter path resumes only validated completed operations and records real dispatch counts',async()=>{
 const data=sample(),requests=requestsFor(data,'hash'),records=requests.slice(0,2).map(response);let calls=0,saved=0;
 const report=await runComparison({data,sample_sha256:'hash',records,concurrency:3,adapter:async args=>{calls++;return {model:args.model,results:response(requests[0]).results};},onResult:()=>{saved++;}});
 assert.equal(calls,418);assert.equal(saved,418);assert.equal(report.complete,true);
});

test('resume rejects conflicting saved rankings before issuing model requests',async()=>{
 const data=sample(),request=requestsFor(data,'hash')[0],first=response(request);
 const conflicting={...first,results:[...first.results].reverse()};
 await assert.rejects(runComparison({data,sample_sha256:'hash',records:[first,conflicting],adapter:()=>assert.fail('No model calls allowed for conflicting checkpoint')}),/Conflicting checkpoint/);
});

test('single-term relevance outranks unrelated government domain candidates',()=>{
 const rows=rank('café',[
  {url:'https://unrelated.gov/income-tax',title:'Income tax'},
  {url:'https://cafe.example/menu',title:'Café espresso'},
 ]);
 assert.equal(rows[0].url,'https://cafe.example/menu');
 assert.equal(rows[0].lexical_relevance,1);
 assert.equal(rows[1].lexical_relevance,0);
});

test('exact accented tokens outrank weaker folded and plural-only matches',()=>{
 const rows=rank('côté écran',[
  {url:'https://folded.example/a',title:'cote ecrans'},
  {url:'https://exact.example/b',title:'côté écran'},
 ]);
 assert.equal(rows[0].url,'https://exact.example/b');
 assert.equal(rows[0].lexical_relevance,1);
 assert.ok(rows[1].lexical_relevance>0&&rows[1].lexical_relevance<1);
});
