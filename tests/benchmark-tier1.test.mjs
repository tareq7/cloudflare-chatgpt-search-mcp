// Offline benchmarks: paired statistics, the regression rule, and the three
// evaluators (BEIR ranking, SciFact passages, source choice) on small inputs.
// The source-choice benchmark runs in full here: it needs no download.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {pairedBootstrap,pairedDifference,isRegression,compareWithBaseline,seededRandom,withoutNetwork} from '../scripts/lib/paired-stats.mjs';
import {runSourceChoice,validateFixtures,evaluateSourceChoice,SOURCE_METRICS} from '../scripts/benchmarks/source-choice.mjs';
import {buildPage,selectionScores,leadWindows,quoteProbes,evaluatePassages,PASSAGE_METRICS,claimOf} from '../scripts/benchmarks/passages.mjs';
import {BEIR_METRICS} from '../scripts/benchmarks/beir-ranking.mjs';
import {mkdtempSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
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

test('source choice refuses to check and rewrite the baseline in one run',async()=>{
 await assert.rejects(runSourceChoice({check:true,writeBaseline:true}),/not both/);
});

test('pinned downloads are exclusive, verified and leave nothing behind on a bad digest',()=>{
 const dir=mkdtempSync(join(tmpdir(),'pinned-')),src=join(dir,'source.bin');writeFileSync(src,'dataset bytes');
 const sha=createHash('sha256').update('dataset bytes').digest('hex'),cache=mkdtempSync(join(tmpdir(),'cache-'));
 const run=(name,digest)=>spawnSync('python3',['-c','import sys;sys.path.insert(0,"scripts/benchmarks");from pinned_fetch import fetch_pinned;print(fetch_pinned(sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4],1000))',cache,name,pathToFileURL(src).href,digest],{encoding:'utf8'});
 const ok=run('good.bin',sha);
 if(ok.error?.code==='ENOENT')return;
 assert.equal(ok.status,0,ok.stderr);assert.equal(readFileSync(join(cache,'good.bin'),'utf8'),'dataset bytes');
 const bad=run('bad.bin','0'.repeat(64));
 assert.notEqual(bad.status,0);assert.match(bad.stderr,/Digest mismatch/);
 assert.deepEqual(readdirSync(cache).sort(),['good.bin'],'no partial or unverified file is left');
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
 // Only a sentence the passages contain in full counts.
 assert.deepEqual(selectionScores([s],[{start:0,end:150}]),{hit_at_1:0,hit_at_3:0,coverage_at_3:0,no_passage:0});
 assert.deepEqual(selectionScores([s],[{start:0,end:200}]),{hit_at_1:1,hit_at_3:1,coverage_at_3:1,no_passage:0});
 assert.deepEqual(selectionScores([s],[{start:0,end:149},{start:149,end:300}]),{hit_at_1:0,hit_at_3:1,coverage_at_3:1,no_passage:0});
 assert.deepEqual(selectionScores([s],[]),{hit_at_1:0,hit_at_3:0,coverage_at_3:0,no_passage:1});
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
 const report=await evaluatePassages({benchmark:'scifact-passages',split:'dev',pairs:[pair,other]},{sampleSha256:'s'});
 assert.equal(report.pair_count,2);assert.equal(report.claim_count,2);
 assert.deepEqual(Object.keys(report.per_query),['single','long','quotes']);
 assert.deepEqual(Object.keys(report.per_query.single),PASSAGE_METRICS.map(m=>m.name));
 assert.equal(report.quotes.found_exact.rate,1);assert.equal(report.quotes.false_match_other_document.rate,0);
 assert.equal(report.selection.single.mcp.hit_at_1,1);
 await assert.rejects(evaluatePassages({benchmark:'scifact-passages',split:'test',pairs:[pair]}),/Not a SciFact passage sample/);
});

test('passages: fewer passages is a regression even when hit rates do not move',()=>{
 const base={benchmark:'scifact-passages',split:'dev',sample_sha256:'s',per_query:{single:{no_passage:Object.fromEntries(Array.from({length:40},(_,i)=>[i+':1',0]))}}};
 const worse=structuredClone(base);for(let i=0;i<4;i++)worse.per_query.single.no_passage[i+':1']=1;
 const r=compareWithBaseline(worse,base,PASSAGE_METRICS.filter(m=>m.name==='no_passage'),{clusterOf:claimOf});
 assert.deepEqual(r.regressions.map(x=>x.metric),['no_passage']);
});

test('cluster bootstrap resamples whole claims, so correlated rows do not narrow the interval',()=>{
 // 10 claims, each with 4 identical evidence rows: really 10 observations, not 40.
 const diffs=[],clusters=[];
 for(let c=0;c<10;c++)for(let r=0;r<4;r++){diffs.push(c%2?0.2:-0.1);clusters.push('c'+c);}
 const naive=pairedBootstrap(diffs,{label:'k'}),clustered=pairedBootstrap(diffs,{label:'k',clusters});
 assert.equal(clustered.clusters,10);assert.equal(naive.clusters,40);
 assert.ok(clustered.ci95[1]-clustered.ci95[0]>1.5*(naive.ci95[1]-naive.ci95[0]),JSON.stringify({naive:naive.ci95,clustered:clustered.ci95}));
 assert.throws(()=>pairedBootstrap([1,2],{clusters:['a']}),/One cluster label/);
 assert.equal(claimOf('12:345'),'12');
});

test('offline evaluation cannot reach the network',async()=>{
 await assert.rejects(withoutNetwork(()=>fetch('https://api.tavily.com/search')),/Offline benchmark tried to reach the network/);
 assert.equal(typeof globalThis.fetch,'function');
});

test('overlapping offline evaluations restore the real fetch only when the last one ends',async()=>{
 const real=globalThis.fetch;
 let releaseFirst;const firstGate=new Promise(r=>{releaseFirst=r;});
 // The first call ends before the second: the second must still be blocked.
 const first=withoutNetwork(()=>firstGate);
 const second=withoutNetwork(async()=>{releaseFirst();await first;return fetch('https://api.tavily.com/search');});
 await assert.rejects(second,/Offline benchmark tried to reach the network/);
 assert.equal(globalThis.fetch,real);
 // Nested calls behave the same way.
 await withoutNetwork(async()=>{await withoutNetwork(async()=>{});await assert.rejects(fetch('https://example.org'),/Offline benchmark/);});
 assert.equal(globalThis.fetch,real);
 // A task that throws still restores fetch.
 await assert.rejects(withoutNetwork(async()=>{throw new Error('boom');}),/boom/);
 assert.equal(globalThis.fetch,real);
});

test('BEIR: losses spread over the datasets fail the combined check',()=>{
 const ids=d=>Array.from({length:80},(_,i)=>d+':'+i);
 const per=(v)=>Object.fromEntries(['scifact','nfcorpus','fiqa','all'].map(g=>[g,{ndcg_at_k:Object.fromEntries((g==='all'?['scifact','nfcorpus','fiqa'].flatMap(ids):ids(g)).map(id=>[id,v(id)]))}]));
 const base={benchmark:'beir-fixed-candidates',split:'dev',sample_sha256:'s',per_query:per(()=>0.5)};
 // Two queries per dataset lose 0.3: too few to flag any dataset alone, but six across all
 // 240 queries, with none improving, is a consistent drop.
 const worse={...base,per_query:per(id=>Number(id.split(':')[1])%40===0?0.2:0.5)};
 const r=compareWithBaseline(worse,base,BEIR_METRICS.filter(m=>m.name==='ndcg_at_k'));
 const flagged=Object.fromEntries(r.rows.map(x=>[x.group,x.regression]));
 assert.deepEqual(flagged,{all:true,fiqa:false,nfcorpus:false,scifact:false},JSON.stringify(r.rows.map(x=>[x.group,x.change,x.ci95])));
});

test('BEIR: the evaluator scores BM25 order and the MCP order per dataset',async()=>{
 const docs=q=>Array.from({length:16},(_,i)=>({id:q+'-'+i,title:i===3?'storage latency':'other '+i,text:i===3?'storage latency measured in milliseconds':'unrelated text '+i,grade:i===3?1:0,bm25_rank:i+1}));
 const sample={benchmark:'beir-fixed-candidates',split:'dev',per_dataset:1,queries:['scifact','nfcorpus','fiqa'].map(d=>({id:d+':1',dataset:d,query:'storage latency',documents:docs(d)}))};
 const report=await evaluateBeir(sample,{sampleSha256:'s'});
 assert.equal(report.query_count,3);
 assert.ok(report.metrics.all.mcp.ndcg_at_k>report.metrics.all.bm25.ndcg_at_k,'the matching document moves up');
 assert.deepEqual(Object.keys(report.per_query),['scifact','nfcorpus','fiqa','all']);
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
 for(const piece of ['beir.py','--holdout','beir-ranking.mjs','beir-baseline.json','beir-holdout-baseline.json','scifact_passages.py','--split holdout','passages.mjs','passages-baseline.json','passages-holdout-baseline.json','pyarrow==23.0.1'])assert.ok(workflow.includes(piece),piece);
 assert.doesNotMatch(workflow,/secrets\./,'benchmarks use no secrets or provider keys');
 for(const f of ['beir-baseline.json','beir-holdout-baseline.json','passages-baseline.json','passages-holdout-baseline.json','source-choice-baseline.json'])assert.ok(existsSync(new URL('../scripts/benchmarks/'+f,import.meta.url)),f);
 const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 assert.match(ci,/source-choice\.mjs --check/);
});
