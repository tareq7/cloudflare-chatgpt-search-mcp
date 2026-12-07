// D03/D07: offline comparison of alternative ranking strategies against the
// current mergeEvidence order, on development pools only.
//   node scripts/benchmarks/strategy-comparison.mjs [--output results.json] [--markdown report.md] [--check]
// --check regenerates both outputs and fails if they differ from the files given.
//   node scripts/benchmarks/strategy-comparison.mjs --confirm <strategy> --output confirmation.json
// --confirm scores the pinned confirmation set once, only for the strategy the
// decision rule chose; consumed holdouts are refused (CONSUMED_SAMPLES).
// Pools, strategies, gates and the decision rule come from the pre-registration
// (d03-d07-preregistration.json). Every ranking runs inside withoutNetwork, holdout
// files are refused, and the run aborts unless the re-implemented production sort
// key still reproduces mergeEvidence on every item. Method and results:
// docs/d03-d07-ranking-investigation.md.
import {readFileSync,existsSync,realpathSync,statSync} from 'node:fs';
import {resolve,dirname,basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {canonicalSource} from '../../src/providers/aggregate.js';
import {scoreRanking} from '../lib/relevance-benchmark.mjs';
import {pairedDifference,isRegression,withoutNetwork,seededRandom,DEFAULT_TOLERANCE} from '../lib/paired-stats.mjs';
import {writeFilesAtomic} from '../lib/atomic-write.mjs';
import {ingestReplay,toAblationItems} from '../lib/replay-ingest.mjs';
import {validateFixtures} from './source-choice.mjs';
import {assertParity,parityCases,beirGroups,miraclGroups} from './ranking-ablation.mjs';
import {strategiesFrom,queryIntents,pureRrf} from './ranking-strategies.mjs';

const ROOT=new URL('../../',import.meta.url);
export const REGISTRATION_PATH='scripts/benchmarks/d03-d07-preregistration.json';
const K=10,METRICS=Object.freeze(['ndcg_at_10','mrr_at_10','recall_at_3']);
// Development samples of the BEIR and MIRACL baselines (docs/ranking-ablation.md).
const BEIR_DEV_SHA='90467bb24eb927288700d41cee7d3efbe60f00885990f6e9046751628826f14d',MIRACL_DEV_SHA='14155ccfac8d7438d24db0a6f79985d3eaf3d7261ef77dd614a7c2ff424cc56a';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

// The only way pool data is read: holdout, fresh and reserved files are refused.
export function loadDevJson(rel){
 if(/holdout|fresh/i.test(rel))throw new Error('Refusing holdout or fresh data: '+rel);
 const path=fileURLToPath(new URL(rel,ROOT));
 loadedInputs.add(realpathSync(path));
 const bytes=readFileSync(path),data=JSON.parse(bytes);
 if(data?.reserved||/holdout|fresh/i.test(String(data?.split||'')))throw new Error('Refusing reserved data: '+rel);
 return {data,sha256:sha256(bytes)};
}
export const loadRegistration=()=>loadDevJson(REGISTRATION_PATH);

const canonical=url=>{try{return canonicalSource(url);}catch{return null;}};
function gradesOf(pairs){
 const g={};
 for(const [url,grade] of pairs){const u=canonical(url);if(u)g[u]=Math.max(g[u]??0,grade);}
 return g;
}

// ---------------------------------------------------------------------------
// Pools. Item: {id, group, cluster, query, groups, grades}.
function sourceChoiceItems(fixtures,gradeOf){
 validateFixtures(fixtures);
 return fixtures.cases.map(c=>({id:c.id,group:c.language,cluster:c.qid??c.id,query:c.query,
  groups:[{provider:'search',query:c.query,results:c.candidates.map(({label,...row})=>row)}],
  grades:gradesOf(c.candidates.map(r=>[r.url,gradeOf[r.label]]))}));
}
// A second, synthetic provider list: the real list with seeded position noise
// (normal, sd in positions) and seeded drops. Same labels as the real pool.
export function simulatedSecondList(results,{seed,id,sd,drop}){
 const random=seededRandom('d03-d07:sim2:'+seed+':'+id),keyed=[];
 for(const [i,r] of results.entries()){
  const dropped=random()<drop,u1=1-random(),u2=random();
  if(!dropped)keyed.push({r,i,key:i+sd*Math.sqrt(-2*Math.log(u1))*Math.cos(2*Math.PI*u2)});
 }
 return keyed.sort((a,b)=>a.key-b.key||a.i-b.i).map(x=>x.r);
}
export function simulatedPool(items,params){
 return items.map(it=>{const real=it.groups[0];return {...it,groups:[real,{provider:'sim',query:real.query,results:simulatedSecondList(real.results,{...params,id:it.id})}]};});
}
function suiteItems(suite){
 return suite.queries.map(q=>({id:q.id,group:q.language,cluster:q.id,query:q.query,groups:q.groups,grades:gradesOf(Object.entries(q.judgments))}));
}
// Judged pool (scripts/lib/judgments.mjs format with rankings_by_provider): dev queries only.
function judgedItems(pool){
 return toAblationItems(pool).filter(it=>it.split==='dev').map(it=>({id:it.id,group:it.group,cluster:it.id,query:it.query,
  groups:Object.entries(it.rankings).map(([provider,urls])=>({provider,query:it.query,results:urls.map(url=>({url,title:'',content:''}))})),
  grades:gradesOf(Object.entries(it.grades))}));
}
// ingestReplay keeps only dev records by default; holdout records are refused.
const d21Items=(manifest,replay)=>judgedItems(ingestReplay(manifest,replay));
// A registered pool of real provider candidate lists with independent judgments
// (G7). The registration pins its SHA-256, so the reviewed file is the attestation;
// validatePool (via toAblationItems) accepts independent_human pools only from
// declared independent human assessors.
export function independentPool(spec){
 const fail=m=>{throw new Error('Independent pool '+spec?.id+': '+m);};
 if(spec?.independent_judgments!==true||spec.real_provider_candidates!==true)fail('must declare independent_judgments and real_provider_candidates true');
 const {data,sha256:hash}=loadDevJson(spec.path);
 if(spec.sha256!==hash)fail('file does not match the registered SHA-256');
 if(!['independent_human','public_qrels'].includes(data?.judgment_origin))fail('judgment_origin must be independent_human or public_qrels');
 const providers=Object.keys(data.rankings_by_provider||{});
 if(!providers.length)fail('rankings_by_provider must hold real provider candidate lists');
 const items=judgedItems(data);
 if(!items.length)fail('no development query with a relevant judged candidate');
 return {id:spec.id,sha256:hash,items,class:spec.class??['real provider candidate lists, '+data.judgment_origin+' judgments'],independent_judgments_verified:true};
}
export function buildPools(registration){
 const spec=Object.fromEntries(registration.pools.map(p=>[p.id,p])),grades=registration.metrics.grades,pools=[];
 const realDev=loadDevJson(spec['source-choice-real-dev'].path);
 const realItems=sourceChoiceItems(realDev.data,grades['source-choice-real-dev']);
 pools.push({id:'source-choice-real-dev',sha256:realDev.sha256,items:realItems,clustered:true});
 const sim=spec['source-choice-real-dev-sim2'];
 for(const seed of sim.seeds)pools.push({id:'source-choice-real-dev-sim2:seed='+seed,family:'source-choice-real-dev-sim2',sha256:realDev.sha256,items:simulatedPool(realItems,{seed,sd:sim.noise_sd_positions,drop:sim.drop_probability}),clustered:true});
 const fixtures=loadDevJson(spec['source-choice-fixtures'].path);
 pools.push({id:'source-choice-fixtures',sha256:fixtures.sha256,items:sourceChoiceItems(fixtures.data,grades['source-choice-fixtures'])});
 const suite=loadDevJson(spec['synthetic-multiprovider-suite'].path);
 pools.push({id:'synthetic-multiprovider-suite',sha256:suite.sha256,items:suiteItems(suite.data)});
 const replay=loadDevJson(spec['d21-replay-synthetic-dev'].path),manifest=loadDevJson('scripts/benchmarks/d21-manifest.json');
 pools.push({id:'d21-replay-synthetic-dev',sha256:replay.sha256,items:d21Items(manifest.data,replay.data)});
 for(const p of pools)p.class=spec[p.family??p.id].class;
 for(const p of registration.pools.filter(p=>p.independent_judgments===true))pools.push(independentPool(p));
 return pools;
}

// ---------------------------------------------------------------------------
// Scoring.
export function scoreOrder(order,grades,k=K){
 const s=scoreRanking(order,grades,k),relevant=Object.keys(grades).filter(u=>grades[u]>0),top=new Set(order.slice(0,3));
 return [s.ndcg_at_k,s.mrr_at_k,relevant.filter(u=>top.has(u)).length/relevant.length];
}
const sameSet=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&new Set(a).size===a.length&&new Set(b).size===b.length&&new Set([...a,...b]).size===a.length;
// {strategyId: {itemId: [ndcg, mrr, recall]}}. Every strategy must return a
// permutation of the baseline's candidates, so only the order differs.
export function evaluatePool(items,strategies){
 return withoutNetwork(async()=>{
  const out=Object.fromEntries(strategies.map(s=>[s.id,{}]));
  for(const it of items){
   let reference;
   for(const s of strategies){
    const order=await s.rank(it);
    reference??=order;
    if(!sameSet(order,reference))throw new Error('Strategy '+s.id+' returned a different candidate set on '+it.id);
    out[s.id][it.id]=scoreOrder(order,it.grades);
   }
  }
  return out;
 });
}
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
function summarizePool(pool,pq,strategies){
 const groups=['all',...[...new Set(pool.items.map(it=>it.group))].sort()],cluster=new Map(pool.items.map(it=>[it.id,it.cluster]));
 const out={};
 for(const s of strategies){
  out[s.id]={};
  for(const g of groups){
   const ids=pool.items.filter(it=>g==='all'||it.group===g).map(it=>it.id);
   out[s.id][g]={};
   for(const [j,m] of METRICS.entries()){
    const col=id=>pq[s.id][id][j],row={mean:mean(ids.map(col))};
    if(s.id!=='baseline'){
     const c=pairedDifference(Object.fromEntries(ids.map(id=>[id,col(id)])),Object.fromEntries(ids.map(id=>[id,pq.baseline[id][j]])),{label:'d03-d07:'+pool.id+':'+g+':'+m+':'+s.id+'-vs-baseline',...(pool.clustered?{clusterOf:id=>cluster.get(id)}:{})});
     row.vs_baseline={mean:c.mean,ci95:c.ci95,clusters:c.clusters,regression:isRegression(c)};
    }
    out[s.id][g][m]=row;
   }
  }
 }
 return {groups,queries:pool.items.length,summary:out};
}

// ---------------------------------------------------------------------------
// BEIR-style gate. The development candidate files are not committed, so a
// strategy is scored there only if it returns the input order on single provider
// lists with benchmark URLs; its result is then the committed input-order result.
// Probe lists for that check: every development list of the real pool with its
// URLs replaced by benchmark URLs (BEIR and MIRACL shapes), lists whose lexical
// overlap rises with position (so any lexical reordering shows), and probe P2.
export function equivalenceItems(realItems=[]){
 const words=['inflation','statistics','health','vaccine','law','standard','study','api','docs','report'];
 const lists=realItems.map(it=>({query:it.query,docs:it.groups[0].results.map(r=>({title:r.title||'',text:r.content||r.snippet||''}))}));
 for(let q=0;q<5;q++){
  const terms=words.slice(q,q+5);
  lists.push({query:terms.join(' '),docs:Array.from({length:16},(_,i)=>({title:i%2?terms.slice(0,Math.floor(i/3)).join(' '):'',text:terms.slice(0,Math.floor(i/3)).join(' ')+' filler '+i}))});
 }
 const out=[];
 for(const [n,{query,docs}] of lists.entries()){
  const documents=docs.map((d,i)=>({id:'eq'+n+'-'+i,title:d.title,text:d.text,grade:0}));
  out.push(beirGroups({dataset:'scifact',query,documents}),miraclGroups({language:['ar','en','fr'][n%3],query,documents}));
 }
 out.push(parityCases().find(c=>c.id==='probe:p2').groups);
 return out.map(groups=>({query:groups[0].query,groups,input:groups[0].results.map(r=>canonicalSource(r.url))}));
}
export async function inputEquivalent(strategy,items){
 return withoutNetwork(async()=>{for(const it of items){const o=await strategy.rank(it);if(o.length!==it.input.length||o.some((u,i)=>u!==it.input[i]))return false;}return true;});
}
const BEIR_METRICS=['ndcg_at_k','mrr_at_k','precision_at_k'];
export function committedInputVsCurrent(){
 const beir=loadDevJson('scripts/benchmarks/beir-baseline.json').data,miracl=loadDevJson('scripts/benchmarks/miracl-baseline.json').data;
 if(beir.split!=='dev'||beir.sample_sha256!==BEIR_DEV_SHA)throw new Error('beir-baseline.json is not the pinned development sample');
 if(miracl.sample_sha256!==MIRACL_DEV_SHA)throw new Error('miracl-baseline.json is not the pinned development sample');
 const rows=[];
 for(const g of ['scifact','nfcorpus','fiqa','all'])for(const m of BEIR_METRICS){
  // Committed as current - input; negated to input - current.
  const c=beir.mcp_vs_bm25[g][m],d={mean:-c.mean,ci95:[-c.ci95[1],-c.ci95[0]]};
  rows.push({benchmark:'BEIR dev',group:g,metric:m,input:beir.metrics[g].bm25[m],current:beir.metrics[g].mcp[m],change:d.mean,ci95:d.ci95,regression:isRegression(d)});
 }
 for(const g of ['ar','en','fr','all'])for(const m of BEIR_METRICS){
  const s=g==='all'?miracl.metrics:miracl.by_language[g],change=s.original[m]-s.lexical[m];
  // No committed interval: only the practical clause of the regression rule applies.
  rows.push({benchmark:'MIRACL dev',group:g,metric:m,input:s.original[m],current:s.lexical[m],change,ci95:null,regression:change< -DEFAULT_TOLERANCE-1e-12});
 }
 return rows;
}

// ---------------------------------------------------------------------------
// Behaviour probes pinned by existing tests (ranking-ablation.mjs P1-P3).
const P1_EXPECTED='https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/';
export async function probeStrategy(strategy,suite){
 const cases=parityCases(),p1=cases.find(c=>c.id==='probe:p1'),p2=cases.find(c=>c.id==='probe:p2');
 return withoutNetwork(async()=>{
  const first=(await strategy.rank({query:p1.groups[0].query,groups:p1.groups}))[0];
  const p2Item={query:p2.groups[0].query,groups:p2.groups},grades=gradesOf(p2.groups[0].results.map(r=>[r.url,r.grade]));
  const p2Pass=scoreOrder(await strategy.rank(p2Item),grades)[0]>scoreOrder(p2.groups[0].results.map(r=>canonicalSource(r.url)),grades)[0];
  let p3=true;
  for(const q of suite.queries){const s=scoreRanking(await strategy.rank({query:q.query,groups:q.groups}),gradesOf(Object.entries(q.judgments)),suite.k);if(s.ndcg_at_k!==1||s.mrr_at_k!==1)p3=false;}
  return {p1:first===canonicalSource(P1_EXPECTED),p2:p2Pass,p3};
 });
}

// ---------------------------------------------------------------------------
// Gates (pre-registered; see the registration for the wording).
const fmt=x=>(x>=0?'+':'−')+Math.abs(x).toFixed(4);
const ciText=c=>fmt(c.mean)+' ('+fmt(c.ci95[0])+'..'+fmt(c.ci95[1])+')';
export function evaluateGates(id,{pools,beirStyle,probes,registration,validation}){
 const primary=pools.find(p=>p.id==='source-choice-real-dev').summary[id];
 const g={};
 const v=primary.all.ndcg_at_10.vs_baseline;
 g.G1={pass:v.mean>=0.02-1e-12&&v.ci95[0]>0,detail:'nDCG@10 '+ciText(v)};
 const sec=['mrr_at_10','recall_at_3'].map(m=>[m,primary.all[m].vs_baseline]);
 g.G2={pass:sec.every(([,c])=>!c.regression),detail:sec.map(([m,c])=>m+' '+ciText(c)+(c.regression?' REGRESSION':'')).join('; ')};
 const langs=['en','ar','fr'].map(l=>[l,primary[l].ndcg_at_10.vs_baseline]);
 g.G3={pass:langs.every(([,c])=>!c.regression),detail:langs.map(([l,c])=>l+' '+ciText(c)+(c.regression?' REGRESSION':'')).join('; ')};
 const b=beirStyle[id];
 g.G4=b.evaluable?{pass:!b.regressions.length,detail:b.regressions.length?'regressions: '+b.regressions.join(', '):'no regression in 24 checks'}:{pass:false,detail:'not evaluable offline: the strategy reorders single provider lists, and the BEIR/MIRACL development candidates are not in the repository'};
 const others=pools.filter(p=>p.id!=='source-choice-real-dev'),bad=[],nonPositive=[];
 for(const p of others){const c=p.summary[id].all.ndcg_at_10.vs_baseline;if(c.regression)bad.push(p.id);if(p.id.includes('sim2')&&!(c.mean>0))nonPositive.push(p.id);}
 g.G5={pass:!bad.length&&!nonPositive.length,detail:[bad.length?'nDCG@10 regression on '+bad.join(', '):'',nonPositive.length?'no gain on '+nonPositive.join(', '):''].filter(Boolean).join('; ')||'consistent'};
 const pr=probes[id];
 g.G6={pass:pr.p1&&pr.p2&&pr.p3,detail:'P1 '+(pr.p1?'ok':'FAIL')+', P2 '+(pr.p2?'ok':'FAIL')+', P3 '+(pr.p3?'ok':'FAIL')};
 const independent=registration.pools.filter(p=>p.independent_judgments===true&&p.real_provider_candidates===true);
 const measured=independent.map(p=>pools.find(r=>r.id===p.id&&r.independent_judgments_verified===true)?.summary?.[id]?.all?.ndcg_at_10?.vs_baseline).filter(Boolean);
 g.G7={pass:measured.some(c=>c.mean>=0.02-1e-12&&c.ci95[0]>0),detail:measured.length?'Verified independent development pool: '+measured.map(ciText).join('; '):'No verified independent real-provider development pool result; proxy-only labels cannot promote.'};
 g.G8={pass:validation.available,detail:validation.detail};
 return g;
}
// ---------------------------------------------------------------------------
// Confirmation data (G8). A sample that already judged a change, or that was
// tuned on, never confirms another one: it is refused by content hash (the
// file's bytes or its declared sample_sha256) and again by the split it declares.
export const CONSUMED_SAMPLES=Object.freeze({
 'b21e6d794bfb25ea096d39dbeba2cd703b64aa7815bdd2ac1abd3bb7de09d082':'BEIR holdout, consulted and scored by the ranking-ablation confirmation (PR #84)',
 '1dd3ca31c32e41da7d5d34d1d21cf79da5fd38381a75b655a503e61fc91d4f90':'MIRACL holdout, seen by the v1.12.3 calibration and scored by the ranking-ablation confirmation (PR #84)',
 '0931a5ebd538e3c145d4bca271af2497e32c5a0ee97e66eaa1f6bd8288694030':'MIRACL fresh split (no unreserved French queries remain), scored by the ranking-ablation confirmation (PR #84)',
 'aa01a34ba73b1c790eb8e108c60c9ab271b3278f783b8d702429847440f33564':'SciFact passage holdout, scored by the passage-selection confirmation (PR #92)'
});
export const DEVELOPMENT_SAMPLES=Object.freeze({
 [BEIR_DEV_SHA]:'BEIR development sample',[MIRACL_DEV_SHA]:'MIRACL development sample',
 'd54b563dade0810737850ea460cffaea92284fb50ff1cb69afa855cbe353f27f':'SciFact passage development sample',
 '28cec2f0c4e4bc393b6892aff9d045aacab201c7eecc37b1b45300f5d0e1fac8':'source-choice real development split'
});
// The only unused confirmation set. It may be scored once, for a strategy that
// passed G1-G7 on development data, and never for tuning; each use is recorded
// in the ledger before scoring.
export const CONFIRMATION_SET=Object.freeze({path:'scripts/benchmarks/source-choice-real-holdout.json',sha256:'e7f0cc5385a2b439dbfc29ded46467dde1816d28e958a4b35d9882d207357c04',benchmark:'source-choice',split:'real-holdout'});
export const CONFIRMATION_LEDGER='scripts/benchmarks/d03-d07-confirmation-ledger.json';
const rootPath=rel=>fileURLToPath(new URL(rel,ROOT));

// Why a sample cannot confirm a change, or null for the pinned confirmation set.
export function confirmationRefusal(bytes,data){
 const hash=sha256(bytes);
 for(const h of [hash,data?.sample_sha256].filter(h=>typeof h==='string')){
  if(Object.hasOwn(CONSUMED_SAMPLES,h))return 'consumed sample '+h+': '+CONSUMED_SAMPLES[h];
  if(Object.hasOwn(DEVELOPMENT_SAMPLES,h))return 'development sample '+h+': '+DEVELOPMENT_SAMPLES[h];
 }
 const split=String(data?.split??''),bench=String(data?.benchmark??data?.dataset??''),method=String(data?.sample_method??data?.method??'');
 if(/^(?:dev|development|real-dev)$/i.test(split))return 'declared split '+split+' is development data';
 if(bench==='beir-fixed-candidates'&&split==='holdout')return 'declared BEIR holdout split, consumed by PR #84';
 if(bench==='scifact-passages'&&split==='holdout')return 'declared SciFact passage holdout split, consumed by PR #92';
 if(/miracl/i.test(bench)&&(split==='holdout'||/holdout/i.test(method)))return 'declared MIRACL holdout split, consumed by PR #84';
 if(/miracl/i.test(bench)&&split==='fresh'&&(data?.languages||[]).includes('fr'))return 'declared MIRACL fresh split with French, whose unreserved pool was consumed by PR #84';
 if(hash!==CONFIRMATION_SET.sha256||bench!==CONFIRMATION_SET.benchmark||split!==CONFIRMATION_SET.split||!data?.reserved)return 'not the pinned confirmation set '+CONFIRMATION_SET.path+' (SHA-256 '+CONFIRMATION_SET.sha256+')';
 return 'Pinned source-choice holdout was partly exposed before the split amendment; no independently attested fresh confirmation set is available';
}
// G8 facts, read from the files: the set passes confirmationRefusal and the
// ledger records no earlier use. A missing or unreadable ledger fails closed.
export function inspectConfirmationSet({path=CONFIRMATION_SET.path,ledgerPath=CONFIRMATION_LEDGER}={}){
 const no=detail=>({available:false,detail});
 let bytes,data,ledger;
 try{const abs=rootPath(path);bytes=readFileSync(abs);data=JSON.parse(bytes);loadedInputs.add(realpathSync(abs));}catch{return no('Confirmation set '+path+' is missing or unreadable.');}
 try{loadedInputs.add(realpathSync(rootPath(ledgerPath)));}catch{}
 const refusal=confirmationRefusal(bytes,data);
 if(refusal)return no('Refused as confirmation: '+refusal+'.');
 try{const abs=rootPath(ledgerPath);ledger=JSON.parse(readFileSync(abs,'utf8'));loadedInputs.add(realpathSync(abs));}catch{return no('Confirmation ledger '+ledgerPath+' is missing or unreadable; use of the set cannot be ruled out.');}
 if(ledger?.schema!==1||!Array.isArray(ledger.uses))return no('Confirmation ledger '+ledgerPath+' is malformed.');
 const hash=sha256(bytes),used=ledger.uses.find(u=>u?.sha256===hash);
 if(used)return no('Confirmation set already scored once (for '+used.strategy+'); it cannot confirm again.');
 return {available:true,sha256:hash,data,ledger,detail:'Unscored confirmation set '+CONFIRMATION_SET.path+' (SHA-256 '+hash.slice(0,12)+'…), single use per the ledger. Some of its cases were seen in the development ranking view before the split amendment (docs/benchmarks.md); no code change followed. Consumed BEIR, MIRACL, MIRACL fresh and SciFact passage holdouts are refused.'};
}
export function validationAvailability(options){
 const {available,detail}=inspectConfirmationSet(options);
 return {available,detail};
}
// Record the single use in the ledger before any score is computed, so a crash
// after this point still counts as a use.
export function claimConfirmationSet(use,options={}){
 const set=inspectConfirmationSet(options);
 if(!set.available)throw new Error('Refusing confirmation: '+set.detail);
 const ledger={...set.ledger,uses:[...set.ledger.uses,{sha256:set.sha256,path:CONFIRMATION_SET.path,...use}]};
 writeFilesAtomic([[rootPath(options.ledgerPath??CONFIRMATION_LEDGER),JSON.stringify(ledger,null,1)+'\n']]);
 return set;
}
// Score the confirmation set once for the strategy the decision rule chose.
export async function runConfirmation(strategyId,{comparison,ledgerPath}={}){
 const r=comparison??await runComparison();
 if(!r.decision?.promotion||r.decision.strategy!==strategyId)throw new Error('Refusing confirmation: '+strategyId+' is not the strategy chosen by the decision rule (G1-G7 on development data and G8)');
 const set=claimConfirmationSet({strategy:strategyId,registration_sha256:r.registration_sha256},{ledgerPath});
 const registration=loadRegistration().data,strategies=strategiesFrom(registration.strategies).filter(s=>s.id==='baseline'||s.id===strategyId);
 const pool={id:'source-choice-real-holdout',items:sourceChoiceItems(set.data,registration.metrics.grades['source-choice-real-dev']),clustered:true};
 const pq=await evaluatePool(pool.items,strategies);
 return {schema:1,study:registration.id,confirmation:{strategy:strategyId,sha256:set.sha256,path:CONFIRMATION_SET.path},...summarizePool(pool,pq,strategies)};
}
const loadedInputs=new Set();
export function validateOutputPaths(paths){
 const inputs=[...loadedInputs];
 const seen=[];
 for(const path of paths.filter(Boolean)){
  const abs=resolve(path),canonical=existsSync(abs)?realpathSync(abs):join(realpathSync(dirname(abs)),basename(abs));
  const target=existsSync(abs)?statSync(abs):null;
  if(target&&!target.isFile())throw new Error('Output must be a regular file');
  for(const input of [...inputs,...seen]){
   const source=existsSync(input)?statSync(input):null;
   if(canonical===input||(target&&source&&target.dev===source.dev&&target.ino===source.ino))throw new Error('Output aliases an input or another output');
  }
  seen.push(canonical);
 }
}

// ---------------------------------------------------------------------------
export async function runComparison(){
 const reg=loadRegistration(),registration=reg.data;
 const strategies=strategiesFrom(registration.strategies);
 if(strategies[0]?.id!=='baseline')throw new Error('The first registered strategy must be the baseline');
 const pools=buildPools(registration);
 // The rerank-pool strategy uses the re-implemented production sort key: prove it still matches mergeEvidence.
 const parity=assertParity(pools.flatMap(p=>p.items.map(it=>{const n=it.groups.reduce((s,g)=>s+g.results.length,0);return {id:p.id+':'+it.id,groups:it.groups,opts:{limit:n,maxPerDomain:n,maxChars:1500}};})));
 const results=[];
 for(const p of pools){
  const pq=await evaluatePool(p.items,strategies);
  // Per-query scores ([nDCG@10, MRR@10, Recall@3] per strategy) for the committed pools; the simulated pools are regenerated from their seeds.
  const perQuery=p.family?undefined:Object.fromEntries(Object.keys(pq.baseline).map(q=>[q,Object.fromEntries(strategies.map(s=>[s.id,pq[s.id][q].map(x=>Math.round(x*1e6)/1e6).join(' ')]))]));
  results.push({id:p.id,class:p.class,sha256:p.sha256,...(p.independent_judgments_verified?{independent_judgments_verified:true}:{}),...summarizePool(p,pq,strategies),per_query:perQuery});
 }
 // How often each strategy changes the pure RRF order, and how many queries the intent rules classify.
 const diagnostics=await withoutNetwork(async()=>Object.fromEntries(await Promise.all(pools.map(async p=>{
  const rrf=new Map(p.items.map(it=>[it.id,pureRrf(it)])),changed={};
  for(const s of strategies){let n=0;for(const it of p.items){const o=await s.rank(it),r=rrf.get(it.id);if(o.some((x,i)=>x!==r[i]))n++;}changed[s.id]=n;}
  const intents={};for(const it of p.items)for(const i of queryIntents(it.query))intents[i]=(intents[i]||0)+1;
  return [p.id,{queries:p.items.length,queries_with_intent:p.items.filter(it=>queryIntents(it.query).length).length,intents,items_differing_from_rrf:changed}];
 }))));
 const committed=committedInputVsCurrent(),beirStyle={},probes={},eqItems=equivalenceItems(pools[0].items);
 const suite=loadDevJson(registration.pools.find(p=>p.id==='synthetic-multiprovider-suite').path).data;
 for(const s of strategies.slice(1)){
  const evaluable=await inputEquivalent(s,eqItems);
  beirStyle[s.id]={evaluable,regressions:evaluable?committed.filter(r=>r.regression).map(r=>r.benchmark+' '+r.group+' '+r.metric):null};
 }
 for(const s of strategies)probes[s.id]=await probeStrategy(s,suite);
 const validation=validationAvailability(),gates={};
 for(const s of strategies.slice(1))gates[s.id]=evaluateGates(s.id,{pools:results,beirStyle,probes,registration,validation});
 const passing=Object.entries(gates).filter(([,g])=>['G1','G2','G3','G4','G5','G6','G7'].every(k=>g[k].pass)).map(([id])=>id);
 const promote=validation.available&&passing.length>0;
 const decision=promote?{promotion:true,strategy:passing.sort((a,b)=>results[0].summary[b].all.ndcg_at_10.vs_baseline.mean-results[0].summary[a].all.ndcg_at_10.vs_baseline.mean)[0]}
  :{promotion:false,blocking:Object.fromEntries(Object.entries(gates).map(([id,g])=>[id,Object.keys(g).filter(k=>!g[k].pass)]))};
 return {schema:1,study:registration.id,command:'npm run benchmark:strategies',registration_sha256:reg.sha256,parity_cases:parity,metrics:METRICS,strategies:strategies.map(({id,family,params})=>({id,family,params})),pools:results,diagnostics,beir_style:{committed_input_vs_current:committed,strategies:beirStyle},probes,gates,decision};
}

// ---------------------------------------------------------------------------
// Markdown.
const f4=x=>x.toFixed(4);
const table=(head,rows)=>['| '+head.join(' | ')+' |','| '+head.map(()=>'---').join(' | ')+' |',...rows.map(r=>'| '+r.join(' | ')+' |')].join('\n');
const NAMES={en:'English',ar:'Arabic',fr:'French',scifact:'SciFact',nfcorpus:'NFCorpus',fiqa:'FiQA',all:'all',ndcg_at_k:'nDCG@10',mrr_at_k:'MRR@10',precision_at_k:'P@10'};
const cell=row=>f4(row.mean)+(row.vs_baseline?' ('+ciText(row.vs_baseline)+(row.vs_baseline.regression?' **reg**':'')+')':'');
export function comparisonMarkdown(r){
 const out=['# D03/D07 strategy comparison (generated)','','Generated by `'+r.command+'` from `'+REGISTRATION_PATH+'` (SHA-256 `'+r.registration_sha256+'`). Do not edit by hand. Every value is offline and development-only; the real pool has mechanical proxy labels, the other pools are synthetic. Parity of the re-implemented production sort key with `mergeEvidence` was checked on '+r.parity_cases+' items.','','Cells: mean, then the change against the baseline with its 95% paired bootstrap interval; **reg** marks a regression under the rule in docs/benchmarks.md.',''];
 for(const p of r.pools){
  const langs=p.groups.filter(g=>g!=='all');
  out.push('## '+p.id,'',p.queries+' queries. Class: '+p.class.join('; ')+'.','');
  out.push(table(['Strategy','nDCG@10','MRR@10','Recall@3',...langs.map(l=>'nDCG@10 '+(NAMES[l]||l))],r.strategies.map(s=>{const x=p.summary[s.id];return [s.id,cell(x.all.ndcg_at_10),cell(x.all.mrr_at_10),cell(x.all.recall_at_3),...langs.map(l=>cell(x[l].ndcg_at_10))];})),'');
 }
 const D=Object.entries(r.diagnostics);
 out.push('## Diagnostics','','Queries whose order differs from pure RRF k=60, per strategy, and queries the intent rules classify.','',table(['Strategy',...D.map(([id])=>id)],r.strategies.map(s=>[s.id,...D.map(([,d])=>d.items_differing_from_rrf[s.id]+'/'+d.queries)])),'');
 out.push(table(['Pool','queries with an intent','intents'],D.map(([id,d])=>[id,d.queries_with_intent+'/'+d.queries,Object.entries(d.intents).sort().map(([k,v])=>k+' '+v).join(', ')||'none'])),'');
 out.push('## BEIR-style development subsets (committed input-order results)','','Input order (BM25 or the MIRACL dataset order) against the current code, from the committed development baselines. A strategy inherits these rows only if it returns the input order on single provider lists.','');
 out.push(table(['Benchmark','Group','Metric','input','current','input − current','regression'],r.beir_style.committed_input_vs_current.map(x=>[x.benchmark,NAMES[x.group]||x.group,NAMES[x.metric],f4(x.input),f4(x.current),x.ci95?ciText({mean:x.change,ci95:x.ci95}):fmt(x.change)+' (no committed interval)',x.regression?'**yes**':'no'])),'');
 out.push(table(['Strategy','returns input order on single lists','BEIR-style regressions'],Object.entries(r.beir_style.strategies).map(([id,b])=>[id,b.evaluable?'yes':'no',b.evaluable?(b.regressions.join(', ')||'none'):'not evaluable'])),'');
 out.push('## Behaviour probes','',table(['Strategy','P1','P2','P3'],Object.entries(r.probes).map(([id,p])=>[id,p.p1?'ok':'FAIL',p.p2?'ok':'FAIL',p.p3?'ok':'FAIL'])),'');
 const G=['G1','G2','G3','G4','G5','G6','G7','G8'];
 out.push('## Gates','',table(['Strategy',...G],Object.entries(r.gates).map(([id,g])=>[id,...G.map(k=>g[k].pass?'pass':'FAIL')])),'');
 for(const [id,g] of Object.entries(r.gates))out.push('- **'+id+'**: '+G.map(k=>k+' '+g[k].detail).join(' · '));
 out.push('','## Decision','',r.decision.promotion?'All gates pass for '+r.decision.strategy+'; see the report for the written proposal.':'No promotion. Failed gates per strategy: '+Object.entries(r.decision.blocking).map(([id,gs])=>id+' ('+gs.join(', ')+')').join('; ')+'.','');
 return out.join('\n');
}

if(process.argv[1]?.endsWith('strategy-comparison.mjs')){
 const {values}=parseArgs({options:{output:{type:'string'},markdown:{type:'string'},check:{type:'boolean',default:false},confirm:{type:'string'}}});
 if(values.confirm){
  // Single use: refused unless the decision rule chose this strategy; the ledger entry is written before scoring.
  if(!values.output||values.markdown||values.check)throw new Error('--confirm needs --output and takes no --markdown or --check');
  const r=await runComparison();
  validateOutputPaths([values.output]);
  const c=await runConfirmation(values.confirm,{comparison:r});
  writeFilesAtomic([[values.output,JSON.stringify(c,null,1)+'\n']]);
  process.exit(0);
 }
 const r=await runComparison(),json=JSON.stringify(r,null,1)+'\n',md=comparisonMarkdown(r);
 if(values.check){
  const drift=[[values.output,json],[values.markdown,md]].filter(([p])=>p).filter(([p,text])=>{try{return readFileSync(p,'utf8')!==text;}catch{return true;}}).map(([p])=>p);
  if(drift.length){console.error('Strategy comparison differs from '+drift.join(', ')+'; rerun without --check to regenerate.');process.exitCode=1;}
 }else{
  validateOutputPaths([values.output,values.markdown]);
  writeFilesAtomic([[values.output,json],[values.markdown,md]].filter(([path])=>path));
 }
 const p=r.pools[0];
 for(const s of r.strategies)console.log(s.id.padEnd(22)+' real-dev nDCG@10 '+f4(p.summary[s.id].all.ndcg_at_10.mean)+(p.summary[s.id].all.ndcg_at_10.vs_baseline?' '+ciText(p.summary[s.id].all.ndcg_at_10.vs_baseline):''));
 console.log(r.decision.promotion?'Decision: promote '+r.decision.strategy:'Decision: no promotion');
}
