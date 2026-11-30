import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scoreRanking,evaluateSuite,assertThresholds} from '../scripts/lib/relevance-benchmark.mjs';
import {mergeEvidence} from '../src/providers/aggregate.js';
const suite=JSON.parse(readFileSync(new URL('./fixtures/relevance-judgments.json',import.meta.url),'utf8'));
test('graded metrics match hand-calculated gains and reciprocal rank',()=>{
 const x=scoreRanking(['wrong','good','partial'],{good:3,partial:1,wrong:0},3);
 const expected=(7/Math.log2(3)+1/Math.log2(4))/(7+1/Math.log2(3));
 assert.ok(Math.abs(x.ndcg_at_k-expected)<1e-12);
 assert.equal(x.mrr_at_k,.5);assert.equal(x.precision_at_k,2/3);assert.equal(x.judged_coverage,1);
 const perfect=scoreRanking(['good','partial','wrong'],{good:3,partial:1,wrong:0},3);
 assert.equal(perfect.ndcg_at_k,1);assert.equal(perfect.mrr_at_k,1);
});
test('duplicate evidence cannot inflate relevance scores; unjudged and empty output are explicit',()=>{
 const single=scoreRanking(['good','good','unknown'],{good:3,partial:1},3);
 assert.ok(single.ndcg_at_k<1);assert.equal(single.relevant,1);assert.equal(single.judged_coverage,2/3);
 const empty=scoreRanking([],{good:3},3);
 assert.equal(empty.ndcg_at_k,0);assert.equal(empty.mrr_at_k,0);assert.equal(empty.judged_coverage,0);
 assert.throws(()=>scoreRanking(['good'],{good:4},3));
 assert.throws(()=>scoreRanking(['wrong'],{wrong:0},3));
});
test('synthetic Arabic English and French ranking benchmark meets committed acceptance thresholds',async()=>{
 assert.deepEqual([...new Set(suite.queries.map(q=>q.language))].sort(),['ar','en','fr']);
 const report=await evaluateSuite(suite,q=>mergeEvidence(q.groups,suite.k,3,1000));
 assert.equal(report.query_count,6);assertThresholds(report,suite.thresholds);
 assert.equal(report.metrics.judged_coverage,1);
 assert.throws(()=>assertThresholds({...report,metrics:{...report.metrics,ndcg_at_k:0}},suite.thresholds),/Benchmark regression/);
});
test('benchmark rejects duplicate query IDs rather than double counting a favorable result',async()=>{
 await assert.rejects(evaluateSuite({...suite,queries:[suite.queries[0],suite.queries[0]]},q=>q.groups[0].results),/unique IDs/);
});

test('suite k defaults only when undefined and invalid values fail before ranking even with no queries',async()=>{
 const query={id:'k-case',query:'fixture',judgments:{good:3},ranking:['good']};
 const defaults=await evaluateSuite({queries:[query]},(q,k)=>{assert.equal(k,10);return q.ranking;});
 assert.equal(defaults.k,10);assert.equal(defaults.queries[0].precision_at_k,.1);
 const explicit=await evaluateSuite({k:1,queries:[query]},(q,k)=>{assert.equal(k,1);return q.ranking;});
 assert.equal(explicit.k,1);assert.equal(explicit.queries[0].precision_at_k,1);
 for(const k of [0,null,-1,1.5,'3',NaN,Infinity]){
  for(const queries of [[query],[]]){
   let called=false;
   await assert.rejects(evaluateSuite({k,queries},()=>{called=true;return ['good'];}),/k must be a positive integer/);
   assert.equal(called,false,'invalid k cannot invoke ranker');
  }
 }
});
const cli=fileURLToPath(new URL('../scripts/relevance-benchmark.mjs',import.meta.url));
const runCli=args=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
test('CLI rejects missing operands instead of silently using defaults or skipping requested work',()=>{
 for(const option of ['--dataset','--baseline','--output']){
  for(const args of [[option],[option,'--check'],[option,'']]){
   const result=runCli(args);
   assert.notEqual(result.status,0,JSON.stringify(args));
   assert.equal(result.stdout,'','invalid invocation must not emit a success report');
   assert.match(result.stderr,new RegExp(option.slice(2)));
  }
 }
});
test('CLI rejects invalid k and emits the resolved default k consistently',()=>{
 const root=mkdtempSync(join(tmpdir(),'search-benchmark-cli-'));
 try{
  const path=join(root,'suite.json'),query={id:'cli-k',query:'fixture',judgments:{good:3},ranking:['good']};
  for(const k of [0,null,-1,1.5,'3']){
   writeFileSync(path,JSON.stringify({k,queries:[query]}));
   const result=runCli(['--dataset',path]);
   assert.notEqual(result.status,0,JSON.stringify(k));
   assert.equal(result.stdout,'');assert.match(result.stderr,/k must be a positive integer/);
  }
  writeFileSync(path,JSON.stringify({queries:[query]}));
  const result=runCli(['--dataset',path]);
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.k,10);assert.equal(report.queries[0].precision_at_k,.1);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('every ranking entry is validated even beyond k before scoring or report assembly',async()=>{
 for(const invalid of [null,{},0,{url:17},'',{url:'  '}]){
  const ranking=['good',invalid];
  assert.throws(()=>scoreRanking(ranking,{good:3},1),/Ranking entries require non-empty URL strings/);
  await assert.rejects(evaluateSuite({k:1,queries:[{id:'tail',query:'q',judgments:{good:3}}]},()=>ranking),/Ranking entries require non-empty URL strings/);
 }
});
test('check requires a real non-empty threshold map',()=>{
 const report={metrics:{ndcg_at_k:1,mrr_at_k:1}};
 for(const thresholds of [undefined,null,{},[],0,'',false])assert.throws(()=>assertThresholds(report,thresholds),/non-empty explicit thresholds/);
 assert.doesNotThrow(()=>assertThresholds(report,{ndcg_at_k:1}));
});
test('CLI check rejects custom datasets without explicit thresholds and validates tail entries',()=>{
 const root=mkdtempSync(join(tmpdir(),'search-benchmark-check-'));
 try{
  const path=join(root,'suite.json'),query={id:'check',query:'q',judgments:{good:3},ranking:['good']};
  for(const thresholds of [undefined,{}]){
   writeFileSync(path,JSON.stringify({k:1,queries:[query],thresholds}));
   const result=runCli(['--dataset',path,'--check']);assert.notEqual(result.status,0);assert.match(result.stderr,/non-empty explicit thresholds/);
  }
  writeFileSync(path,JSON.stringify({k:1,queries:[{...query,ranking:['good',null]}],thresholds:{ndcg_at_k:1}}));
  const invalid=runCli(['--dataset',path,'--check']);assert.notEqual(invalid.status,0);assert.match(invalid.stderr,/Ranking entries require/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('default judgments have a reviewed SHA256 pin and ideal ranking thresholds',()=>{
 const contents=readFileSync(new URL('./fixtures/relevance-judgments.json',import.meta.url),'utf8');
 const hash=createHash('sha256').update(contents).digest('hex'),code=readFileSync(cli,'utf8');
 assert.ok(code.includes("const DEFAULT_DATASET_SHA256='"+hash+"'"));
 assert.deepEqual(suite.thresholds,{ndcg_at_k:1,mrr_at_k:1});
});
