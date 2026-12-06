// Offline benchmarks: paired statistics, the regression rule, and the three
// evaluators (BEIR ranking, SciFact passages, source choice) on small inputs.
// The source-choice benchmark runs in full here: it needs no download.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {pairedBootstrap,pairedDifference,isRegression,compareWithBaseline,seededRandom} from '../scripts/lib/paired-stats.mjs';
import {runSourceChoice,validateFixtures,evaluateSourceChoice,SOURCE_METRICS} from '../scripts/benchmarks/source-choice.mjs';
import {buildPage,selectionScores,leadWindows,quoteProbes,evaluatePassages} from '../scripts/benchmarks/passages.mjs';
import {evaluateBeir} from '../scripts/benchmarks/beir-ranking.mjs';
import {quoteNorm} from '../src/core/quote-normalization.js';

test('paired bootstrap is deterministic and brackets the mean',()=>{
 const diffs=[0.1,-0.05,0.2,0,0.15,-0.1,0.05,0.3];
 const a=pairedBootstrap(diffs,{label:'x'}),b=pairedBootstrap(diffs,{label:'x'});
 assert.deepEqual(a,b);
 assert.ok(a.ci95[0]<=a.mean&&a.mean<=a.ci95[1]);
 assert.deepEqual(pairedBootstrap([0,0,0],{label:'y'}).ci95,[0,0]);
 assert.notEqual(seededRandom('a')(),seededRandom('b')());
 assert.throws(()=>pairedBootstrap([]),/finite differences/);
 assert.throws(()=>pairedBootstrap([1,NaN]),/finite differences/);
});

test('regression rule: large drops, or small drops consistent across queries; never noise or improvements',()=>{
 const ids=Array.from({length:100},(_,i)=>'q'+i);
 const base=Object.fromEntries(ids.map(id=>[id,0.5]));
 const shift=(f)=>Object.fromEntries(ids.map((id,i)=>[id,0.5+f(i)]));
 // A 0.02 mean drop is beyond the 0.01 tolerance.
 assert.equal(isRegression(pairedDifference(shift(()=>-0.02),base,{label:'a'})),true);
 // One query drops by 0.5 (mean -0.005): within tolerance and not consistent.
 assert.equal(isRegression(pairedDifference(shift(i=>i===0?-0.5:0),base,{label:'b'})),false);
 // Five queries each drop a little and none improves: consistent, so a regression.
 assert.equal(isRegression(pairedDifference(shift(i=>i<5?-0.1:0),base,{label:'c'})),true);
 // Balanced noise is not a regression, and an improvement never is.
 assert.equal(isRegression(pairedDifference(shift(i=>i%2?0.1:-0.1),base,{label:'d'})),false);
 assert.equal(isRegression(pairedDifference(shift(()=>0.2),base,{label:'e'})),false);
 // Lower-is-better metrics: a rise is the regression.
 assert.equal(isRegression(pairedDifference(shift(()=>0.05),base,{label:'f'}),{higherIsBetter:false}),true);
 assert.equal(isRegression(pairedDifference(shift(()=>-0.05),base,{label:'g'}),{higherIsBetter:false}),false);
 assert.throws(()=>pairedDifference({q0:1},{q0:1,q1:1}),/same queries/);
});

test('baseline comparison refuses a different sample, benchmark or split',()=>{
 const report={benchmark:'b',split:'dev',sample_sha256:'s',per_query:{g:{m:{q:1}}}};
 assert.equal(compareWithBaseline(report,report,[{name:'m'}]).regressions.length,0);
 assert.throws(()=>compareWithBaseline(report,{...report,sample_sha256:'other'},[{name:'m'}]),/sample changed/);
 assert.throws(()=>compareWithBaseline(report,{...report,split:'holdout'},[{name:'m'}]),/Baseline is for/);
 assert.throws(()=>compareWithBaseline({...report,per_query:{}},report,[{name:'m'}]),/no group g/);
 assert.equal(compareWithBaseline({...report,per_query:{g:{m:{q:0}}}},report,[{name:'m'}]).regressions.length,1);
});

test('source choice: the committed fixtures pass against the committed baseline',async()=>{
 const {report,comparison}=await runSourceChoice({check:true});
 assert.equal(report.case_count,60);
 assert.deepEqual(Object.fromEntries(['en','ar','fr'].map(l=>[l,report.metrics[l].cases])),{en:30,ar:15,fr:15});
 assert.deepEqual(comparison.regressions,[],JSON.stringify(comparison.regressions));
 // What the benchmark shows today (update deliberately with --write-baseline).
 assert.ok(report.metrics.all.mcp.primary_at_1>report.metrics.all.search_order.primary_at_1);
 assert.equal(report.metrics.all.mcp.copy_at_1,0);
 // Some cases start with the primary source, so search order is a real comparator.
 assert.ok(report.metrics.all.search_order.primary_at_1>0.2&&report.metrics.all.search_order.primary_at_1<0.5);
});

test('source choice: a worse selection is reported as a regression',async()=>{
 const fixtures=JSON.parse(readFileSync(new URL('../scripts/benchmarks/source-choice-fixtures.json',import.meta.url),'utf8'));
 const base=await evaluateSourceChoice(fixtures,{fixturesSha256:'s'});
 // The same report with every English primary-first case turned into a miss.
 const worse=structuredClone(base);
 for(const id of Object.keys(worse.per_query.en.primary_at_1))worse.per_query.en.primary_at_1[id]=0;
 const result=compareWithBaseline(worse,base,SOURCE_METRICS);
 assert.deepEqual(result.regressions.map(r=>r.group+' '+r.metric),['en primary_at_1']);
});

test('source-choice fixtures are validated',()=>{
 const ok={benchmark:'source-choice',cases:[{id:'a',language:'en',query:'q',candidates:[{url:'https://a.example/',title:'',content:'',label:'primary'},{url:'https://b.example/',title:'',content:'',label:'copy'}]}]};
 assert.doesNotThrow(()=>validateFixtures(ok));
 const broken=patch=>{const f=structuredClone(ok);patch(f.cases[0]);return f;};
 assert.throws(()=>validateFixtures(broken(c=>{c.candidates[0].label='official';})),/unknown label/);
 assert.throws(()=>validateFixtures(broken(c=>{c.candidates[0].label='secondary';})),/no primary/);
 assert.throws(()=>validateFixtures(broken(c=>{c.candidates[1].url=c.candidates[0].url;})),/duplicate URL/);
 assert.throws(()=>validateFixtures(broken(c=>{c.language='de';})),/Invalid case/);
 assert.throws(()=>validateFixtures({...ok,cases:[ok.cases[0],ok.cases[0]]}),/Duplicate/);
});

const pair={id:'1:10',claim:'Vitamin D lowers fracture risk in older adults',labels:['SUPPORT'],gold_position:1,
 gold:{doc_id:'10',title:'Vitamin D and fractures',sentences:['Background on bone health.','Vitamin D supplements lowered fracture risk by 20% in adults over 65.','Funding was public.'],rationale:[1]},
 distractors:[1,2,3,4,5].map(i=>({doc_id:'d'+i,title:'Other study '+i,sentences:['Unrelated finding number '+i+' about cardiology.','Another sentence about heart rhythm.']}))};

test('passages: pages keep exact sentence offsets, and scores count half-covered sentences',()=>{
 for(const variant of ['single','long']){
  const page=buildPage(pair,variant);
  assert.equal(page.rationale.length,1);
  assert.equal(page.content.slice(page.rationale[0].start,page.rationale[0].end),pair.gold.sentences[1]);
  assert.equal(page.docIds.length,variant==='single'?1:6);
 }
 const s={start:100,end:200};
 assert.deepEqual(selectionScores([s],[{start:0,end:150}]),{hit_at_1:1,hit_at_3:1,coverage_at_3:1});
 assert.deepEqual(selectionScores([s],[{start:0,end:149},{start:150,end:300}]),{hit_at_1:0,hit_at_3:1,coverage_at_3:1});
 assert.deepEqual(selectionScores([s],[]),{hit_at_1:0,hit_at_3:0,coverage_at_3:0});
 assert.deepEqual(leadWindows('x'.repeat(1000)),[{start:0,end:900},{start:600,end:1000}]);
});

test('passages: quote probes keep or change the text exactly as intended',()=>{
 const other={...pair,id:'2:20',gold:{...pair.gold,doc_id:'20',sentences:['A sentence that appears elsewhere only.'],rationale:[0]}};
 const page=buildPage(pair,'long'),probes=quoteProbes(pair,page,[other]);
 const sentence=pair.gold.sentences[1];
 for(const k of ['exact','case_and_spacing','typographic']){assert.equal(quoteNorm(probes[k]),quoteNorm(sentence),k);}
 assert.notEqual(probes.typographic,sentence);assert.notEqual(probes.case_and_spacing,sentence);
 assert.equal(probes.other_document,'A sentence that appears elsewhere only.');
 assert.equal(probes.altered_number,'Vitamin D supplements lowered fracture risk by 30% in adults over 65.');
});

test('passages: the evaluator runs verify_passages offline and reports every group',async()=>{
 const other={...pair,id:'2:20',claim:'Statins reduce stroke',gold:{doc_id:'20',title:'Statins',sentences:['Statins reduced stroke by 15% in the trial.','No other effect was seen.'],rationale:[0]}};
 const original=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('must not reach the network');};
 try{
  const report=await evaluatePassages({benchmark:'scifact-passages',split:'dev',pairs:[pair,other]},{sampleSha256:'s'});
  assert.equal(report.pair_count,2);
  assert.deepEqual(Object.keys(report.per_query),['single','long','quotes']);
  assert.equal(report.quotes.found_exact.rate,1);assert.equal(report.quotes.false_match_other_document.rate,0);
  assert.equal(report.selection.single.mcp.hit_at_1,1);
 }finally{globalThis.fetch=original;}
});

test('BEIR: the evaluator scores BM25 order and the MCP order per dataset',async()=>{
 const docs=q=>Array.from({length:16},(_,i)=>({id:q+'-'+i,title:i===3?'storage latency':'other '+i,text:i===3?'storage latency measured in milliseconds':'unrelated text '+i,grade:i===3?1:0,bm25_rank:i+1}));
 const sample={benchmark:'beir-fixed-candidates',split:'dev',per_dataset:1,queries:['scifact','nfcorpus','fiqa'].map(d=>({id:d+':1',dataset:d,query:'storage latency',documents:docs(d)}))};
 const report=await evaluateBeir(sample,{sampleSha256:'s'});
 assert.equal(report.query_count,3);
 assert.ok(report.metrics.all.mcp.ndcg_at_k>report.metrics.all.bm25.ndcg_at_k,'the matching document moves up');
 assert.deepEqual(Object.keys(report.per_query),['scifact','nfcorpus','fiqa']);
 await assert.rejects(evaluateBeir({...sample,per_dataset:2},{}),/quota/);
 await assert.rejects(evaluateBeir({...sample,queries:[{...sample.queries[0],documents:docs('x').slice(1)}]},{}),/Invalid benchmark row/);
});

test('BM25 used for fixed candidates is deterministic, skips stop words and honours exclusions',()=>{
 const py=spawnSync('python3',['-c',`
import json,sys
sys.path.insert(0,'scripts/benchmarks')
from bm25 import BM25,tokenize
docs=[('b','storage latency storage'),('a','storage latency storage'),('c','latency only'),('d','nothing here')]
idx=BM25(docs,['the storage latency'])
print(json.dumps({'top':idx.top('the storage latency',3),'excluded':idx.top('storage latency',3,exclude={'a'}),'tokens':tokenize('The Storage, of LATENCY_x')}))
`],{encoding:'utf8'});
 if(py.error?.code==='ENOENT')return;
 assert.equal(py.status,0,py.stderr);
 const out=JSON.parse(py.stdout);
 assert.deepEqual(out.top.map(x=>x[0]),['a','b','c'],'ties break by document id');
 assert.deepEqual(out.excluded.map(x=>x[0]),['b','c']);
 assert.deepEqual(out.tokens,['storage','latency','x']);
});

test('benchmark workflow runs the samplers and checks every committed baseline',()=>{
 const workflow=readFileSync(new URL('../.github/workflows/benchmarks.yml',import.meta.url),'utf8');
 for(const piece of ['beir.py','--holdout','beir-ranking.mjs','beir-baseline.json','beir-holdout-baseline.json','scifact_passages.py','passages.mjs','passages-baseline.json'])assert.ok(workflow.includes(piece),piece);
 for(const f of ['beir-baseline.json','beir-holdout-baseline.json','passages-baseline.json','source-choice-baseline.json'])assert.ok(existsSync(new URL('../scripts/benchmarks/'+f,import.meta.url)),f);
 const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 assert.match(ci,/source-choice\.mjs --check/);
});
