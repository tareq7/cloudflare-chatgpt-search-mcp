// The ranking ablation script (scripts/benchmarks/ranking-ablation.mjs): its
// re-implementation of the merge order must match mergeEvidence, its switches
// must do what they say, and its split guards and decision rule are fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mergeEvidence} from '../src/providers/aggregate.js';
import {seededRandom} from '../scripts/lib/paired-stats.mjs';
import {DEFAULT_LEXICAL,BASE_CONFIG,CURRENT_CONFIG,lexicalScoreVariant,mergeOrder,mergeEntries,toItems,parityCases,assertParity,rerankCombine,probes,
 assertDevSamples,assertConfirmSamples,selectCandidate,SELECTION,measureCpu,offlineEvaluate} from '../scripts/benchmarks/ranking-ablation.mjs';

const suite=JSON.parse(readFileSync(new URL('./fixtures/relevance-judgments.json',import.meta.url),'utf8'));
const pinOf=name=>JSON.parse(readFileSync(new URL('../scripts/benchmarks/'+name,import.meta.url),'utf8')).sample_sha256;

// BEIR-shaped queries (16 candidates) mixing exact, plural, hyphenated, Arabic with
// diacritics, URL-only and zero-overlap matches. Deterministic.
function generatedSample(n=20){
 const random=seededRandom('ranking-ablation-test');
 const pick=list=>list[Math.floor(random()*list.length)];
 const vocab=['storage','storages','latency','durable-objects','durable objects','kubernetes','sqlite','api','docs','documentation','\u0627\u0644\u0645\u0643\u062a\u0628\u0629','\u0627\u0644\u0652\u0645\u064e\u0643\u0652\u062a\u064e\u0628\u064e\u0629','\u0623\u0631\u0642','\u0627\u0631\u0642','r\u00e9seau','r\u00e9seaux','measured','milliseconds'];
 const filler=['unrelated','other','cloud','pricing','overview','weather','recipe'];
 const datasets=['scifact','nfcorpus','fiqa'];
 return {benchmark:'beir-fixed-candidates',split:'dev',per_dataset:80,queries:Array.from({length:n},(_,q)=>{
  const words=Array.from({length:1+Math.floor(random()*5)},()=>pick(vocab));
  return {id:'gen:'+q,dataset:datasets[q%3],query:words.join(' '),documents:Array.from({length:16},(_,i)=>{
   const kind=Math.floor(random()*6),some=()=>words.filter(()=>random()<0.6).join(' ');
   const title=kind===0?words.join(' '):kind===1?some():kind===5?'':pick(filler)+' '+i;
   const text=kind===2?some()+' '+pick(filler):kind===3?pick(filler)+' text '+i:kind===4?'nothing here '+i:some()+' '+pick(filler)+' '+some();
   const id=kind===4?words.slice(0,2).join('-').replace(/\s+/g,'-')+'-'+i:'doc-'+q+'-'+i;
   return {id,title,text,grade:i===q%16||kind===0?1:0};
  })};
 })};
}
const items=toItems(generatedSample(),'beir');

test('the re-implemented merge order matches mergeEvidence on the synthetic suite and generated BEIR-shaped queries',()=>{
 assert.equal(CURRENT_CONFIG.k,60);
 const cases=parityCases(items);
 assert.ok(cases.length>=items.length+suite.queries.length);
 assert.equal(assertParity(cases),cases.length);
 for(const q of suite.queries)assert.deepEqual(mergeOrder(q.groups,CURRENT_CONFIG,{limit:suite.k,maxPerDomain:3,maxChars:1000}),mergeEvidence(q.groups,suite.k,3,1000).map(r=>r.url));
 // Negative control: a different configuration is caught.
 assert.throws(()=>assertParity(parityCases(items),{...BASE_CONFIG,b:0}),/Parity failure/);
});

test('lexicalScoreVariant with the defaults matches the lexical_relevance mergeEvidence reports',()=>{
 for(const it of items){
  const real=mergeEvidence(it.groups,16,16,1500),entries=mergeEntries(it.groups);
  for(const r of real){
   const row=it.rows.find(x=>x.url===r.url);
   assert.ok(Math.abs(lexicalScoreVariant({title:row.title,content:row.content,url:r.url},it.query)-r.lexical_relevance)<=5e-4,it.id+' '+r.url);
   assert.ok(Math.abs(entries.get(r.url).L-r.lexical_relevance)<=5e-4);
  }
 }
});

test('with one provider list, blend ratio 0 is the input order and scaling (a,b) leaves the order unchanged',()=>{
 for(const it of items){
  assert.deepEqual(mergeOrder(it.groups,{...BASE_CONFIG,b:0}),it.input);
  assert.deepEqual(mergeOrder(it.groups,{...BASE_CONFIG,a:0.9,b:1.4}),mergeOrder(it.groups,BASE_CONFIG));
 }
});

test('lexical switches do what they say',()=>{
 const row={title:'',content:'Object storages for durable data',url:'https://example.com/x'};
 assert.ok(lexicalScoreVariant(row,'storage durable')>lexicalScoreVariant(row,'storage durable',{...DEFAULT_LEXICAL,plural:false}));
 assert.equal(lexicalScoreVariant({...row,content:'storages'},'storage',{...DEFAULT_LEXICAL,shortQueryNeutral:false,plural:false}),0);
 const contentOnly={title:'unrelated',content:'durable storage latency',url:'https://example.com/y'};
 assert.ok(lexicalScoreVariant(contentOnly,'durable storage')>0.7);
 assert.equal(lexicalScoreVariant(contentOnly,'durable storage',{...DEFAULT_LEXICAL,fields:['title']}),0);
 assert.equal(lexicalScoreVariant(contentOnly,'latency'),0.5);
 assert.equal(lexicalScoreVariant(contentOnly,'latency',{...DEFAULT_LEXICAL,shortQueryNeutral:false}),0.7*0.65+0.3);
 assert.equal(lexicalScoreVariant({title:'pricing',content:'',url:'https://example.com/z'},'latency',{...DEFAULT_LEXICAL,shortQueryNeutral:false}),0);
});

test('rerankCombine: a 16-row pool returns the recorded order; with 8, unpooled rows keep merge order',()=>{
 const it=items[0],recorded=[5,3,9,0,15,1,2,4,6,7,8,10,11,12,13,14];
 const expected=recorded.map(i=>it.rows[i].url);
 for(const order of [it.rows,[...it.rows].reverse(),mergeOrder(it.groups,CURRENT_CONFIG).map(u=>it.rows.find(r=>r.url===u))])
  assert.deepEqual(rerankCombine(order,it.query,recorded),expected);
 const merged=[...it.rows].reverse(),out=rerankCombine(merged,it.query,recorded,{poolSize:8,pool:'merge'});
 const pool=new Set(merged.slice(0,8).map(r=>r.index));
 assert.deepEqual(out.slice(0,8),recorded.filter(i=>pool.has(i)).map(i=>it.rows[i].url));
 assert.deepEqual(out.slice(8),merged.slice(8).map(r=>r.url));
 assert.throws(()=>rerankCombine(merged,it.query,recorded,{pool:'other'}),/Unknown pool rule/);
});

test('probes: the current blend passes all three; a pure upstream order fails the consensus case',()=>{
 assert.deepEqual(probes(CURRENT_CONFIG),{p1:true,p2:true,p3:true});
 const upstream=probes({...BASE_CONFIG,b:0});
 assert.equal(upstream.p1,false);assert.equal(upstream.p2,false);
});

test('split guards: ablate takes the pinned development samples only, confirm the pinned holdouts',()=>{
 const devBeir={data:{split:'dev'},sha256:pinOf('beir-baseline.json')},devMiracl={data:{queries:[]},sha256:pinOf('miracl-baseline.json')};
 assert.doesNotThrow(()=>assertDevSamples({beir:devBeir,miracl:devMiracl}));
 assert.throws(()=>assertDevSamples({beir:{data:{split:'holdout'},sha256:pinOf('beir-holdout-baseline.json')},miracl:devMiracl}),/development split/);
 assert.throws(()=>assertDevSamples({beir:{data:{split:'dev'},sha256:'0'.repeat(64)},miracl:devMiracl}),/pinned development/);
 assert.throws(()=>assertDevSamples({beir:devBeir,miracl:{data:{queries:[]},sha256:'0'.repeat(64)}}),/pinned MIRACL development/);
 assert.throws(()=>assertDevSamples({beir:devBeir,miracl:{data:{split:'fresh'},sha256:pinOf('miracl-baseline.json')}}),/pinned MIRACL development/);
 assert.throws(()=>assertConfirmSamples({beir:devBeir,miracl:{data:{},sha256:pinOf('miracl-holdout-baseline.json')}}),/BEIR holdout/);
 const holdBeir={data:{split:'holdout'},sha256:pinOf('beir-holdout-baseline.json')};
 assert.throws(()=>assertConfirmSamples({beir:holdBeir,miracl:devMiracl}),/MIRACL holdout/);
 const doc=i=>({id:'d'+i,text:'t',grade:i?0:1}),q=(id,query)=>({id,language:'fr',query,documents:Array.from({length:16},(_,i)=>doc(i))});
 const fresh={data:{split:'fresh',queries:[q('fr:f1','une question')]}};
 const holdMiracl={data:{queries:[q('fr:h1','autre')]},sha256:pinOf('miracl-holdout-baseline.json')};
 assert.throws(()=>assertConfirmSamples({beir:holdBeir,miracl:holdMiracl,fresh,reserved:[{data:{queries:[q('fr:d1','une question')]},sha256:pinOf('miracl-baseline.json')},holdMiracl]}),/contamination/);
 assert.throws(()=>assertConfirmSamples({beir:holdBeir,miracl:holdMiracl,fresh,reserved:[{data:{queries:[q('fr:d1','sans rapport')]},sha256:'0'.repeat(64)},holdMiracl]}),/both pinned samples/);
 assert.doesNotThrow(()=>assertConfirmSamples({beir:holdBeir,miracl:holdMiracl,fresh,reserved:[{data:{queries:[q('fr:d1','sans rapport')]},sha256:pinOf('miracl-baseline.json')},holdMiracl]}));
});

const candidate=(id,family,params,beir,miracl,{low=0.001,regressions=[],probes={p1:true,p2:true,p3:true}}={})=>({id,family,params:{k:60,a:0.45,b:0.70,tau:1,...params},delta:{beir:{mean:beir,ci95:[low,beir+0.02]},miracl:{mean:miracl,ci95:[-0.01,miracl+0.02]}},regressions,probes});
test('selectCandidate: no change below the minimum gain or without an interval above zero',()=>{
 assert.equal(SELECTION.minGain,0.01);assert.equal(SELECTION.plateau,0.005);
 const small=selectCandidate([candidate('blend:b=0.45','blend',{b:0.45},0.012,0.006),candidate('cap:tau=0.5','cap',{tau:0.5},0.008,0.004)]);
 assert.equal(small.chosen,null);assert.equal(small.justified,false);
 const noInterval=selectCandidate([candidate('cap:tau=0.3','cap',{tau:0.3},0.03,0.02,{low:-0.001})]);
 assert.equal(noInterval.chosen,null);
 const components=selectCandidate([candidate('component:drop-plural','component',{},0.05,0.05)]);
 assert.equal(components.chosen,null,'lexicalScore components are never candidates');
});
test('selectCandidate: plateau, family preference, closeness to the current code, and probes',()=>{
 const r=selectCandidate([
  candidate('prior:k=5,b=0.7','prior',{k:5},0.05,0.05,{probes:{p1:false,p2:true,p3:true}}),
  candidate('prior:k=10,b=0.9','prior',{k:10,b:0.9},0.03,0.02),
  candidate('cap:tau=0.3','cap',{tau:0.3},0.026,0.02),
  candidate('blend:b=0.1125','blend',{b:0.1125},0.025,0.02),
  candidate('blend:b=0.45','blend',{b:0.45},0.022,0.02),
  candidate('blend:b=0.045','blend',{b:0.045},0.01,0.0),
  candidate('cap:tau=0.2','cap',{tau:0.2},0.04,0.03,{regressions:['MIRACL ar precision_at_k']})
 ]);
 assert.equal(r.justified,true);
 // Best eligible J is prior k=10 (0.025); the failing probe and the regression exclude the two higher ones.
 assert.ok(Math.abs(r.best_J-0.025)<1e-12);
 assert.equal(r.chosen,'blend:b=0.45','blend before cap and prior; closest b to 0.70 within the plateau');
 assert.deepEqual(r.ranked_admissible.slice(0,4),['blend:b=0.45','blend:b=0.1125','cap:tau=0.3','prior:k=10,b=0.9']);
 assert.ok(!r.ranked_admissible.includes('prior:k=5,b=0.7'));assert.ok(!r.ranked_admissible.includes('cap:tau=0.2'));
 const caps=selectCandidate([candidate('cap:tau=0.25','cap',{tau:0.25},0.03,0.02),candidate('cap:tau=0.3','cap',{tau:0.3},0.029,0.02),candidate('prior:k=45,b=0.7','prior',{k:45},0.03,0.02)]);
 assert.equal(caps.chosen,'cap:tau=0.3','largest tau within the plateau');
});

test('measureCpu returns finite per-call times (no timing thresholds)',()=>{
 const r=measureCpu(generatedSample(4),{warmup:1,rounds:2,perRound:1});
 assert.equal(r.cases.length,6);
 for(const c of r.cases){for(const k of ['first_call_ms','median_ms','p95_ms','max_ms'])assert.ok(Number.isFinite(c[k])&&c[k]>=0,c.case+' '+k);assert.ok(c.returned>0);}
 assert.equal(r.cases[2].candidates,64);
});

test('an evaluation that tries to reach the network fails and fetch is restored',async()=>{
 const original=globalThis.fetch;
 await assert.rejects(offlineEvaluate(items.slice(0,1),[{id:'leak',rank:async it=>{await fetch('https://provider.example.com/search');return it.input;}}]),/tried to reach the network/);
 assert.equal(globalThis.fetch,original);
 const ok=await offlineEvaluate(items.slice(0,2),[{id:'input',rank:it=>it.input}]);
 assert.deepEqual(Object.keys(ok.input),items.slice(0,2).map(it=>it.id));
});

// The confirmation gate decided whether the tested change was kept. These cases
// pin which losses block a change and which only trigger review.
test('confirmGate: which holdout and fresh results block a change',async()=>{
 const {confirmGate}=await import('../scripts/benchmarks/ranking-ablation.mjs');
 const {isRegression}=await import('../scripts/lib/paired-stats.mjs');
 const cell=(mean,ci95)=>({mean,ci95,regression:isRegression({mean,ci95})});
 const flat=()=>cell(0,[0,0]);
 const groups=g=>Object.fromEntries(g.map(x=>[x,{ndcg_at_k:flat(),mrr_at_k:flat(),precision_at_k:flat()}]));
 const make=()=>({beir:{current:{vs:{base:groups(['scifact','nfcorpus','fiqa','all'])}}},miracl:{current:{vs:{base:groups(['ar','en','fr','all'])}}},fresh:{current:{vs:{base:groups(['ar','en','fr','all'])}}}});
 // No regression anywhere: confirmed.
 assert.deepEqual(confirmGate(make(),true),{verdict:'confirmed',failures:[],review_triggers:[]});
 // A holdout drop above 0.01 with an interval crossing zero blocks (practical clause): the actual result.
 let s=make();s.miracl.current.vs.base.fr.ndcg_at_k=cell(-0.016,[-0.0644,0.0279]);
 assert.deepEqual(confirmGate(s,true),{verdict:'not confirmed',failures:['MIRACL holdout fr'],review_triggers:[]});
 // A smaller drop with an interval wholly below zero blocks (statistical clause).
 s=make();s.beir.current.vs.base.nfcorpus.ndcg_at_k=cell(-0.005,[-0.009,-0.001]);
 assert.deepEqual(confirmGate(s,true).failures,['BEIR holdout nfcorpus']);
 // A small drop whose interval crosses zero does not block.
 s=make();s.beir.current.vs.base.fiqa.ndcg_at_k=cell(-0.005,[-0.02,0.01]);
 assert.equal(confirmGate(s,true).verdict,'confirmed');
 // Fresh split: only the combined interval wholly below zero blocks.
 s=make();s.fresh.current.vs.base.all.ndcg_at_k=cell(-0.004,[-0.008,-0.0005]);
 assert.deepEqual(confirmGate(s,true).failures,['MIRACL fresh all']);
 s=make();s.fresh.current.vs.base.ar.ndcg_at_k=cell(-0.025,[-0.084,0.028]);
 assert.deepEqual(confirmGate(s,true),{verdict:'confirmed',failures:[],review_triggers:['fresh ar ndcg_at_k']});
 // MRR or precision regressions are review triggers only.
 s=make();s.miracl.current.vs.base.fr.mrr_at_k=cell(-0.03,[-0.08,0.02]);
 assert.deepEqual(confirmGate(s,true),{verdict:'confirmed',failures:[],review_triggers:['miracl fr mrr_at_k']});
 // Unchanged ranking code: nothing to confirm, whatever the numbers.
 s=make();s.miracl.current.vs.base.fr.ndcg_at_k=cell(-0.016,[-0.0644,0.0279]);
 assert.equal(confirmGate(s,false).verdict,'no change under test');
});
