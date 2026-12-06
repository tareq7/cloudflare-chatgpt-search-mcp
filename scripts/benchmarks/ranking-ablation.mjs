// Controlled ablation of the merge-and-rank step (mergeEvidence in
// src/providers/aggregate.js) on the fixed BEIR and MIRACL candidates.
//   node ranking-ablation.mjs ablate --beir dev.json --miracl dev.json --jina-rankings rankings.json --jina-report report.json
//        --base-beir beir-baseline@base.json --base-miracl miracl-baseline@base.json --output out.json [--markdown out.md]
//   node ranking-ablation.mjs confirm --beir holdout.json --miracl holdout.json --miracl-fresh fresh.json
//        --reserved miracl-dev.json --reserved miracl-holdout.json --base-beir ... --base-miracl ... --output out.json [--markdown out.md]
//   node ranking-ablation.mjs cpu --beir dev.json --label before|after --output cpu.json [--markdown cpu.md]
// `ablate` accepts only the pinned development samples; `confirm` only the pinned
// holdouts and a fresh split proven disjoint from both. All scoring runs inside
// withoutNetwork, so no provider is ever called. The merge order is re-implemented
// here with switches. Each run first proves that the re-implementation reproduces
// mergeEvidence (CURRENT_CONFIG) on every scored query and the pre-change baselines
// (BASE_CONFIG) exactly, and aborts otherwise. Method and results: docs/ranking-ablation.md.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {cpus} from 'node:os';
import {mergeEvidence,reconciledCandidates,canonicalSource,blockedEvidence} from '../../src/providers/aggregate.js';
import {rankForVerification} from '../../src/research/source-priority.js';
import {scoreRanking} from '../lib/relevance-benchmark.mjs';
import {pairedDifference,isRegression,withoutNetwork} from '../lib/paired-stats.mjs';
import {assertFreshDisjoint} from '../lib/judgments.mjs';

// ---------------------------------------------------------------------------
// lexicalScore with switches: a copy of STOP, normalizeText, terms, present and
// lexicalScore in aggregate.js. With DEFAULT_LEXICAL it computes the same value.
const STOP=new Set(['a','an','and','are','as','at','by','for','from','in','is','of','on','or','the','to','with','official','best','what','how','\u0641\u064a','\u0645\u0646','\u0639\u0644\u0649','\u0627\u0644\u0649','\u0639\u0646','\u0648','de','du','des','le','la','les','et']);
const TOKEN=/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu;
const FIELDS=Object.freeze(['title','content','url']);
export const DEFAULT_LEXICAL=Object.freeze({fields:FIELDS,weights:Object.freeze({title:1,content:0.65,url:0.2}),weightShare:0.7,coverageShare:0.3,shortQueryNeutral:true,plural:true,separator:true,substring:true,docsSynonym:true,arabicFold:true,stopWords:true});
const normalize=(s,lex)=>{const t=String(s||'').normalize('NFKC').toLowerCase();return lex.arabicFold?t.replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627'):t;};
const termsOf=(s,lex)=>[...new Set((normalize(s,lex).match(TOKEN)||[]).filter(t=>t.length>=2&&!(lex.stopWords&&STOP.has(t))))];
export const queryTerms=(query,lex=DEFAULT_LEXICAL)=>termsOf(query,lex);
function present(text,tokenSet,t,lex){
 if(tokenSet.has(t))return true;
 if(lex.docsSynonym&&(t==='docs'||t==='documentation'))return tokenSet.has('docs')||tokenSet.has('documentation');
 const alt=t.replace(/[._-]/g,' ');
 if(lex.separator&&alt!==t&&text.includes(alt))return true;
 if(t.length<5)return false;
 return /^[a-z]+$/.test(t)?lex.plural&&(tokenSet.has(t+'s')||t.endsWith('s')&&tokenSet.has(t.slice(0,-1))):lex.substring&&text.includes(t);
}
// A term counts once, in the first enabled field (title, content, url) that has it.
export function lexicalScoreVariant(r,query,lex=DEFAULT_LEXICAL){
 const q=termsOf(query,lex);
 if(lex.shortQueryNeutral&&q.length<2)return 0.5;
 if(!q.length)return 0;
 const fields=FIELDS.filter(f=>lex.fields.includes(f));
 const text=fields.map(f=>normalize(f==='content'?(r.content||r.snippet):r[f],lex)),sets=text.map(t=>new Set(termsOf(t,lex)));
 let weight=0,matched=0;
 for(const t of q)for(let j=0;j<fields.length;j++)if(present(text[j],sets[j],t,lex)){weight+=lex.weights[fields[j]];matched++;break;}
 return Math.min(1,lex.weightShare*weight/q.length+lex.coverageShare*matched/q.length);
}

// ---------------------------------------------------------------------------
// Merge order. Sort key P_k(e)*(a+b*min(1,L/tau)), P_k = sum over provider lists of
// 1/(k+i+1), L = max lexical score over the lists. BASE_CONFIG is the code at
// 48926db and never changes; CURRENT_CONFIG is what src implements.
export const BASE_CONFIG=Object.freeze({k:60,a:0.45,b:0.70,tau:1,lexical:DEFAULT_LEXICAL});
export const CURRENT_CONFIG=BASE_CONFIG;
const byProviderQuery=(a,b)=>a.provider.localeCompare(b.provider)||a.query.localeCompare(b.query);
// url -> {url, ranks (one position per provider list), L}; same row filtering as mergeEvidence.
export function mergeEntries(groups,lex=DEFAULT_LEXICAL,{maxChars=1500}={}){
 const entries=new Map();
 for(const {query,results} of [...groups].sort(byProviderQuery)){
  const seen=new Set();
  for(let i=0;i<(results||[]).length;i++){
   const r=results[i];if(!r||blockedEvidence(r))continue;let url;try{url=canonicalSource(r.url);}catch{continue;}
   const title=String(r.title||'').slice(0,300),content=String(r.content||r.snippet||'').slice(0,maxChars);
   let e=entries.get(url);if(!e){e={url,ranks:[],L:0};entries.set(url,e);}
   e.L=Math.max(e.L,lexicalScoreVariant({title,content,url},query,lex));
   if(!seen.has(e)){e.ranks.push(i);seen.add(e);}
  }
 }
 return entries;
}
export function sortKey(e,config){let P=0;for(const i of e.ranks)P+=1/(config.k+i+1);return P*(config.a+config.b*Math.min(1,e.L/config.tau));}
const RRF60={k:60,a:1,b:0,tau:1};
export function orderEntries(entries,config,comparator='blend'){
 const list=[...entries.values()];
 if(comparator==='lexical'){const p=new Map(list.map(e=>[e,sortKey(e,RRF60)]));return list.sort((x,y)=>y.L-x.L||p.get(y)-p.get(x)||x.url.localeCompare(y.url));}
 const key=new Map(list.map(e=>[e,sortKey(e,config)]));
 return list.sort((x,y)=>key.get(y)-key.get(x)||x.url.localeCompare(y.url));
}
// Ordered URLs after the per-host cap, as mergeEvidence returns them (no date filters).
export function mergeOrder(groups,config,{limit=16,maxPerDomain=16,maxChars=1500,comparator='blend',entries}={}){
 const counts=new Map(),out=[];
 for(const e of orderEntries(entries||mergeEntries(groups,config.lexical,{maxChars}),config,comparator)){
  const host=new URL(e.url).hostname.replace(/^www\./,''),n=counts.get(host)||0;
  if(n>=maxPerDomain)continue;counts.set(host,n+1);out.push(e.url);if(out.length>=limit)break;
 }
 return out;
}

// Sample adapters: the same synthetic URLs and fields as beir-ranking.mjs and miracl-ranking.mjs.
export const beirGroups=q=>[{provider:'beir',query:q.query,results:q.documents.map(d=>({url:'https://benchmark.example.org/beir/'+q.dataset+'/'+encodeURIComponent(d.id),title:d.title||'',content:d.text,grade:d.grade}))}];
export const miraclGroups=q=>[{provider:'miracl',query:q.query,results:q.documents.map((d,i)=>({url:'https://benchmark.example.org/'+q.language+'/'+encodeURIComponent(d.id),title:'',content:d.text,grade:d.grade,original:i}))}];
export function toItems(sample,bench){
 return sample.queries.map(q=>{
  const groups=bench==='beir'?beirGroups(q):miraclGroups(q),rows=groups[0].results;
  return {bench,id:q.id,group:bench==='beir'?q.dataset:q.language,query:q.query,groups,rows:rows.map((r,index)=>({...r,index})),input:rows.map(r=>r.url),grades:Object.fromEntries(rows.map(r=>[r.url,r.grade]))};
 });
}

// The behaviour cases that existing tests pin (copied from them; used as admissibility probes).
const P1_EXACT={url:'https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/',title:'SQLite storage API - Durable Objects',content:'Cloudflare Durable Objects SQLite API documentation'};
const P1_QUERY='Cloudflare Durable Objects SQLite storage API documentation';
const P1_UNRELATED={url:'https://example.com/other',title:'Cloud computing pricing',content:'Cloud computing overview'};
const P1_GROUPS=[{provider:'jina',query:P1_QUERY,results:[{url:'https://community.cloudflare.com/blocked',title:'Just a moment...',content:'Performing security verification. Cloudflare.'},P1_UNRELATED,{url:'https://example.com/error',title:'\u0646\u0639\u062a\u0630\u0631',content:'\u062d\u062f\u062b \u062e\u0637\u0623 \u0623\u062b\u0646\u0627\u0621 \u0645\u0639\u0627\u0644\u062c\u0629 \u0637\u0644\u0628\u0643'},P1_EXACT]},{provider:'tavily',query:P1_QUERY,results:[P1_UNRELATED]}];
const P1_OPTS={limit:10,maxPerDomain:3,maxChars:1000};
const P2_ITEM=(()=>{const q={id:'p2',dataset:'scifact',query:'storage latency',documents:Array.from({length:16},(_,i)=>({id:'p2-'+i,title:i===3?'storage latency':'other '+i,text:i===3?'storage latency measured in milliseconds':'unrelated text '+i,grade:i===3?1:0}))};return toItems({queries:[q]},'beir')[0];})();
const SUITE=JSON.parse(readFileSync(new URL('../../tests/fixtures/relevance-judgments.json',import.meta.url),'utf8'));
const suiteOpts=()=>({limit:SUITE.k,maxPerDomain:3,maxChars:1000});
export function probes(config){
 const p1=mergeOrder(P1_GROUPS,config,P1_OPTS)[0]===P1_EXACT.url;
 const p2=scoreRanking(mergeOrder(P2_ITEM.groups,config),P2_ITEM.grades,10).ndcg_at_k>scoreRanking(P2_ITEM.input,P2_ITEM.grades,10).ndcg_at_k;
 const p3=SUITE.queries.every(q=>{const s=scoreRanking(mergeOrder(q.groups,config,suiteOpts()),q.judgments,SUITE.k);return s.ndcg_at_k===1&&s.mrr_at_k===1;});
 return {p1,p2,p3};
}

// The re-implementation must reproduce mergeEvidence exactly: order on every case,
// and the lexical score to the 3 decimals mergeEvidence reports.
export function parityCases(items=[]){
 return [...items.map(it=>({id:it.id,groups:it.groups})),...SUITE.queries.map(q=>({id:'suite:'+q.id,groups:q.groups,opts:suiteOpts()})),{id:'probe:p1',groups:P1_GROUPS,opts:P1_OPTS},{id:'probe:p2',groups:P2_ITEM.groups}];
}
export function assertParity(cases,config=CURRENT_CONFIG){
 for(const c of cases){
  const o={limit:16,maxPerDomain:16,maxChars:1500,...c.opts};
  const real=mergeEvidence(c.groups,o.limit,o.maxPerDomain,o.maxChars),mine=mergeOrder(c.groups,config,o);
  if(real.length!==mine.length||real.some((r,i)=>r.url!==mine[i]))throw new Error('Parity failure: the re-implemented order differs from mergeEvidence on '+c.id);
  const entries=mergeEntries(c.groups,config.lexical,o);
  for(const r of real)if(!(Math.abs(entries.get(r.url).L-r.lexical_relevance)<=5e-4+1e-12))throw new Error('Parity failure: lexical score differs on '+c.id+' '+r.url);
 }
 return cases.length;
}

// Jina fusion as runSearch applies it (aggregate.js, rerank branch) for one query.
// mergedRows: rows in merge order ({url,title,content,index}); recordedRank: indices
// into the original candidates in the order Jina returned them. The pool is the
// first poolSize rows by the chosen rule; pool rows are ordered by 1/(60+i+1) of
// their position in the recorded ranking restricted to the pool, and unpooled rows
// keep merge order after them (stable sort on a zero score).
export function rerankCombine(mergedRows,query,recordedRank,{poolSize=16,pool:rule='runSearch'}={}){
 const pool=rule==='runSearch'?[...mergedRows].sort((a,b)=>lexicalScoreVariant(b,query)-lexicalScoreVariant(a,query)).slice(0,poolSize)
  :rule==='merge'?mergedRows.slice(0,poolSize):rule==='input'?[...mergedRows].sort((a,b)=>a.index-b.index).slice(0,poolSize):null;
 if(!pool)throw new Error('Unknown pool rule '+rule);
 const members=new Set(pool.map(r=>r.index));
 const score=new Map(recordedRank.filter(i=>members.has(i)).map((index,i)=>[index,1/(60+i+1)]));
 return [...mergedRows].sort((a,b)=>(score.get(b.index)||0)-(score.get(a.index)||0)).map(r=>r.url);
}

// ---------------------------------------------------------------------------
// Experiment layer.
const METRICS=Object.freeze(['ndcg_at_k','mrr_at_k','precision_at_k']);
const K=10,BEIR_DATASETS=['scifact','nfcorpus','fiqa'],MIRACL_LANGUAGES=['ar','en','fr'];
export const GRIDS=Object.freeze({
 blend:Object.freeze([0,0.045,0.1125,0.225,0.3375,0.45,0.5625,0.70,0.90,1.125,1.55,2.25,4.5]),
 cap:Object.freeze([0.1,0.15,0.2,0.25,0.3,0.35,0.4,0.5,0.6,0.7,0.8,0.9]),
 priorK:Object.freeze([0,2,5,10,20,30,45]),
 priorB:Object.freeze([0.225,0.45,0.70,0.90,1.125,1.55,2.25])
});
const lexWith=o=>Object.freeze({...DEFAULT_LEXICAL,...o});
export const COMPONENTS=Object.freeze([
 ['drop-title',lexWith({fields:['content','url']}),'title field off (a term in the title counts in content or URL instead)'],
 ['drop-content',lexWith({fields:['title','url']}),'content field off'],
 ['drop-url',lexWith({fields:['title','content']}),'URL field off'],
 ['drop-coverage-term',lexWith({weightShare:1,coverageShare:0}),'field-weighted term only (0.3 coverage share removed)'],
 ['drop-weight-term',lexWith({weightShare:0,coverageShare:1}),'coverage term only (field weights removed)'],
 ['drop-short-query-neutral',lexWith({shortQueryNeutral:false}),'one-term queries scored normally instead of 0.5'],
 ['drop-plural',lexWith({plural:false}),'no +s/-s folding'],
 ['drop-separator',lexWith({separator:false}),'no ._- separator alternative'],
 ['drop-substring',lexWith({substring:false}),'no substring match for non-ASCII terms'],
 ['drop-docs-synonym',lexWith({docsSynonym:false}),'no docs/documentation synonym'],
 ['drop-arabic-fold',lexWith({arabicFold:false}),'no Arabic diacritic and alef folding'],
 ['drop-stop-words',lexWith({stopWords:false}),'stop words kept as query terms'],
 ['title-only',lexWith({fields:['title']}),'title field only'],
 ['content-only',lexWith({fields:['content']}),'content field only'],
 ['url-only',lexWith({fields:['url']}),'URL field only']
]);
const variant=(id,family,config,extra={})=>({id,family,config,...extra});
export function ablationVariants(){
 return [
  variant('input','reference',null),variant('current','reference',CURRENT_CONFIG),variant('base','reference',BASE_CONFIG),
  variant('rrf-only','signal',{...BASE_CONFIG,b:0}),variant('lexical-only','signal',BASE_CONFIG,{comparator:'lexical'}),
  ...GRIDS.blend.map(b=>variant('blend:b='+b,'blend',{...BASE_CONFIG,b})),
  ...GRIDS.cap.map(tau=>variant('cap:tau='+tau,'cap',{...BASE_CONFIG,tau})),
  ...GRIDS.priorK.flatMap(k=>GRIDS.priorB.map(b=>variant('prior:k='+k+',b='+b,'prior',{...BASE_CONFIG,k,b}))),
  ...COMPONENTS.map(([name,lexical,description])=>variant('component:'+name,'component',{...BASE_CONFIG,lexical},{description}))
 ];
}
const params=c=>c?{k:c.k,a:c.a,b:c.b,tau:c.tau}:null;

// Pre-registered decision rule (docs/ranking-ablation.md). Fixed in code before the run.
export const SELECTION=Object.freeze({
 families:Object.freeze(['blend','cap','prior']),
 minGain:0.01,
 plateau:0.005,
 rule:'Candidates: the blend, cap and prior grids (lexicalScore components are diagnostics only). Admissible: no regression against the current code under the regression rule of docs/benchmarks.md for any group and metric of BEIR dev and MIRACL dev (24 checks), and probes P1 (relevant evidence beats unrelated consensus), P2 (the BEIR evaluator test case improves on input order) and P3 (the synthetic suite stays at nDCG=1, MRR=1) pass. Objective J = mean of the BEIR all and MIRACL all nDCG@10 changes against the current code. Eligible: admissible, J >= 0.01 and the 95% interval of at least one benchmark\'s all nDCG@10 change lies above 0. No eligible candidate: no change is justified. Otherwise, among eligible candidates with J >= best J - 0.005, prefer family blend, then cap, then prior; within a family the parameter closest to the current code (blend: smallest |b - 0.70|; cap: largest tau; prior: largest k, then smallest |b - 0.70|).',
 gate:Object.freeze({rule:'Keep the change unless nDCG@10 regresses against the pre-change code (base) under the regression rule in any BEIR holdout group (scifact, nfcorpus, fiqa, all) or any MIRACL holdout group (ar, en, fr, all), or the whole 95% interval of the fresh split\'s all nDCG@10 change against base lies below 0. Other flagged rows (MRR, P@10, fresh per-language) are review triggers.'})
});
const FAMILY_ORDER=Object.fromEntries(SELECTION.families.map((f,i)=>[f,i]));
function preference(x,y){
 if(x.family!==y.family)return FAMILY_ORDER[x.family]-FAMILY_ORDER[y.family];
 const p=x.params,q=y.params;
 const d=x.family==='blend'?Math.abs(p.b-0.70)-Math.abs(q.b-0.70):x.family==='cap'?q.tau-p.tau:(q.k-p.k)||Math.abs(p.b-0.70)-Math.abs(q.b-0.70);
 return d||x.id.localeCompare(y.id);
}
// candidates: [{id,family,params,delta:{beir:{mean,ci95},miracl:{mean,ci95}},regressions:[...],probes:{p1,p2,p3}}]
export function selectCandidate(candidates){
 const scored=candidates.filter(c=>SELECTION.families.includes(c.family)).map(c=>({...c,J:(c.delta.beir.mean+c.delta.miracl.mean)/2,admissible:!c.regressions.length&&c.probes.p1&&c.probes.p2&&c.probes.p3}));
 const admissible=scored.filter(c=>c.admissible);
 const eligible=admissible.filter(c=>c.J>=SELECTION.minGain-1e-12&&(c.delta.beir.ci95[0]>0||c.delta.miracl.ci95[0]>0));
 const summary=c=>({id:c.id,family:c.family,J:c.J,beir:c.delta.beir.mean,miracl:c.delta.miracl.mean});
 const top=[...scored].sort((x,y)=>y.J-x.J).slice(0,5).map(c=>({...summary(c),admissible:c.admissible,regressions:c.regressions,probes:c.probes}));
 if(!eligible.length)return {chosen:null,justified:false,ranked_admissible:[],best_by_J:top,reasons:[admissible.length?'No admissible candidate gains J >= '+SELECTION.minGain+' with an all-group interval above 0.':'No candidate is admissible.']};
 const best=Math.max(...eligible.map(c=>c.J));
 const plateau=eligible.filter(c=>c.J>=best-SELECTION.plateau-1e-12).sort(preference);
 const rest=eligible.filter(c=>!plateau.includes(c)).sort((x,y)=>y.J-x.J||preference(x,y));
 const chosen=plateau[0];
 return {chosen:chosen.id,justified:true,best_J:best,chosen_J:chosen.J,plateau:plateau.map(summary),ranked_admissible:[...plateau,...rest].map(c=>c.id),best_by_J:top,
  reasons:[eligible.length+' of '+admissible.length+' admissible candidates are eligible; best J '+best.toFixed(4)+'; '+plateau.length+' within '+SELECTION.plateau+' of it; preference order picks '+chosen.id+' (J '+chosen.J.toFixed(4)+').']};
}

// Sample identity and shape checks (the same rules as the evaluators).
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export const loadSample=path=>{const bytes=readFileSync(path);return {path,data:JSON.parse(bytes),sha256:sha256(bytes)};};
const pin=name=>JSON.parse(readFileSync(new URL(name,import.meta.url),'utf8')).sample_sha256;
export function validateBeirSample(sample){
 if(sample?.benchmark!=='beir-fixed-candidates'||!['dev','holdout'].includes(sample.split)||sample.per_dataset!==80)throw new Error('Not a BEIR fixed-candidate sample with 80 queries per dataset');
 const ids=new Set();
 for(const q of sample.queries){if(ids.has(q.id)||!BEIR_DATASETS.includes(q.dataset)||!Array.isArray(q.documents)||q.documents.length!==16)throw new Error('Invalid BEIR row '+q.id);ids.add(q.id);}
 for(const d of BEIR_DATASETS)if(sample.queries.filter(q=>q.dataset===d).length!==80)throw new Error('BEIR dataset quota failed: '+d);
}
export function validateMiraclSample(sample){
 const fresh=sample?.split==='fresh',languages=fresh?sample.languages:['en','ar','fr'],per=fresh?sample.per_language:70;
 if(!Array.isArray(languages)||!languages.length||languages.some(l=>!MIRACL_LANGUAGES.includes(l))||!Number.isInteger(per)||per<1)throw new Error('Invalid MIRACL split metadata');
 if(!Array.isArray(sample.queries)||sample.queries.length!==languages.length*per)throw new Error('Expected exactly '+languages.length*per+' MIRACL queries');
 const ids=new Set();
 for(const q of sample.queries){if(ids.has(q.id)||!languages.includes(q.language)||!Array.isArray(q.documents)||q.documents.length!==16)throw new Error('Invalid MIRACL row '+q.id);ids.add(q.id);}
 for(const l of languages)if(sample.queries.filter(q=>q.language===l).length!==per)throw new Error('MIRACL language quota failed: '+l);
 return {languages,per};
}
// ablate sees development data only.
export function assertDevSamples({beir,miracl}){
 if(beir?.data?.split!=='dev')throw new Error('ablate accepts only the BEIR development split');
 if(beir.sha256!==pin('beir-baseline.json'))throw new Error('BEIR sample is not the pinned development sample');
 if(!miracl?.data||miracl.data.split!==undefined||miracl.sha256!==pin('miracl-baseline.json'))throw new Error('ablate accepts only the pinned MIRACL development sample');
}
// confirm sees the holdouts and a fresh split proven disjoint from both reserved samples.
export function assertConfirmSamples({beir,miracl,fresh,reserved}){
 if(beir?.data?.split!=='holdout'||beir.sha256!==pin('beir-holdout-baseline.json'))throw new Error('confirm requires the pinned BEIR holdout sample');
 if(!miracl?.data||miracl.data.split!==undefined||miracl.sha256!==pin('miracl-holdout-baseline.json'))throw new Error('confirm requires the pinned MIRACL holdout sample');
 assertFreshDisjoint(fresh?.data,(reserved||[]).map(r=>r.data));
 const pins=[pin('miracl-baseline.json'),pin('miracl-holdout-baseline.json')],hashes=(reserved||[]).map(r=>r.sha256);
 if(!pins.every(h=>hashes.includes(h)))throw new Error('--reserved must include both pinned samples: development '+pins[0]+' and holdout '+pins[1]);
}

const groupsOf=items=>[...new Set(items.map(it=>it.group))].concat('all');
const idsByGroup=items=>Object.fromEntries(groupsOf(items).map(g=>[g,items.filter(it=>g==='all'||it.group===g).map(it=>it.id)]));
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
const column=(pq,ids,j)=>Object.fromEntries(ids.map(id=>[id,pq[id][j]]));
function scoreAll(items,rank){const out={};for(const it of items){const s=scoreRanking(rank(it),it.grades,K);out[it.id]=METRICS.map(m=>s[m]);}return out;}
// Per group and metric: mean, and current - reference with a seeded paired bootstrap interval.
function summarizeVariant(bench,id,pq,refs,groups){
 const means={},vs={};
 for(const [g,ids] of Object.entries(groups)){
  means[g]=Object.fromEntries(METRICS.map((m,j)=>[m,mean(ids.map(q=>pq[q][j]))]));
  for(const [ref,rpq] of Object.entries(refs)){
   vs[ref]??={};vs[ref][g]={};
   for(const [j,m] of METRICS.entries()){
    const c=pairedDifference(column(pq,ids,j),column(rpq,ids,j),{label:'ablation:'+bench+':'+g+':'+m+':'+id+':vs-'+ref});
    vs[ref][g][m]={mean:c.mean,ci95:c.ci95,regression:isRegression(c)};
   }
  }
 }
 return {means,vs};
}
const regressionsVs=(s,ref,bench)=>Object.entries(s.vs[ref]).flatMap(([g,ms])=>Object.entries(ms).filter(([,c])=>c.regression).map(([m])=>bench+' '+g+' '+m));

// Within-query AUC: probability that a relevant candidate outscores a non-relevant one (ties 1/2).
function auc(scores,relevant){
 let pairs=0,wins=0;
 for(let i=0;i<scores.length;i++)if(relevant[i])for(let j=0;j<scores.length;j++)if(!relevant[j]){pairs++;wins+=scores[i]>scores[j]?1:scores[i]===scores[j]?0.5:0;}
 return pairs?wins/pairs:null;
}
function kendallTauB(x,y){
 let c=0,d=0,tx=0,ty=0;
 for(let i=0;i<x.length;i++)for(let j=i+1;j<x.length;j++){const a=Math.sign(x[i]-x[j]),b=Math.sign(y[i]-y[j]);if(a&&b){if(a===b)c++;else d++;}else if(a&&!b)ty++;else if(!a&&b)tx++;}
 const den=Math.sqrt((c+d+tx)*(c+d+ty));return den?(c-d)/den:null;
}
const meanDefined=xs=>{const v=xs.filter(x=>x!==null);return v.length?mean(v):null;};
const LENGTH_BUCKETS=[['0-1',n=>n<=1],['2-3',n=>n>=2&&n<=3],['4-6',n=>n>=4&&n<=6],['7+',n=>n>=7]];
const FIRST_RELEVANT_BUCKETS=[['1',n=>n===1],['2-3',n=>n>=2&&n<=3],['4-10',n=>n>=4&&n<=10],['11-16',n=>n>=11]];
function bucketRows(bench,items,buckets,bucketOf,pqs,compare){
 return buckets.map(([name,test])=>{
  const subset=items.filter(it=>test(bucketOf(it))),ids=subset.map(it=>it.id);
  if(!ids.length)return {bucket:name,n:0};
  const row={bucket:name,n:ids.length,ndcg:Object.fromEntries(Object.entries(pqs).map(([v,pq])=>[v,mean(ids.map(id=>pq[id][0]))]))};
  row.changes=compare.map(([v,ref])=>{const c=pairedDifference(column(pqs[v],ids,0),column(pqs[ref],ids,0),{label:'ablation:'+bench+':bucket-'+name+':ndcg_at_k:'+v+':vs-'+ref});return {variant:v,reference:ref,mean:c.mean,ci95:c.ci95};});
  return row;
 });
}
function diagnostics(bench,items,lexEntries){
 const signals={
  'input position':(it)=>it.rows.map(r=>-r.index),
  'lexical score L':(it)=>it.rows.map(r=>lexEntries(it,DEFAULT_LEXICAL).get(r.url).L),
  ...Object.fromEntries(COMPONENTS.filter(([n])=>['title-only','content-only','url-only','drop-coverage-term','drop-weight-term'].includes(n)).map(([n,lex])=>[n==='drop-coverage-term'?'weight term only':n==='drop-weight-term'?'coverage term only':n.replace('-only',' field only'),it=>it.rows.map(r=>lexEntries(it,lex).get(r.url).L)])),
  'content length':(it)=>it.rows.map(r=>String(r.content||'').length)
 };
 const out={};
 for(const g of groupsOf(items)){
  const subset=items.filter(it=>g==='all'||it.group===g);
  const rel=it=>it.rows.map(r=>r.grade>0);
  out[g]={n:subset.length,auc:Object.fromEntries(Object.entries(signals).map(([name,f])=>[name,meanDefined(subset.map(it=>auc(f(it),rel(it))))])),
   mean_relevant_position:mean(subset.map(it=>mean(it.rows.filter(r=>r.grade>0).map(r=>r.index+1)))),
   relevant_per_query:mean(subset.map(it=>it.rows.filter(r=>r.grade>0).length)),
   kendall_tau_input_vs_L:meanDefined(subset.map(it=>kendallTauB(signals['input position'](it),signals['lexical score L'](it)))),
   constant_L_share:mean(subset.map(it=>new Set(signals['lexical score L'](it)).size===1?1:0)),
   query_terms:mean(subset.map(it=>queryTerms(it.query).length))};
 }
 return out;
}
function urlAndDedupe(bench,items,currentOrder){
 let candidates=0,canonicalChanged=0,trailingSlash=0,duplicateUrls=0,queriesWithFamilies=0,rowsMerged=0,relevantHidden=0,reordered=0,nonzeroPriority=0;
 const withDedupe={},without={};
 for(const it of items){
  for(const r of it.rows){candidates++;if(canonicalSource(r.url)!==r.url)canonicalChanged++;if(new URL(r.url).pathname.endsWith('/'))trailingSlash++;}
  duplicateUrls+=it.rows.length-new Set(it.rows.map(r=>canonicalSource(r.url))).size;
  const on=reconciledCandidates(it.groups,{content_dedup:true},16),off=reconciledCandidates(it.groups,{content_dedup:false},16);
  const offUrls=off.results.map(r=>r.url),cur=currentOrder.get(it.id);
  if(offUrls.length!==cur.length||offUrls.some((u,i)=>u!==cur[i]))throw new Error('reconciledCandidates without dedupe differs from the mergeEvidence order on '+it.id);
  if(on.duplicates){queriesWithFamilies++;rowsMerged+=on.duplicates;}
  for(const r of on.results){const members=r.source_urls||[r.url];if(members.some(u=>u!==r.url&&(it.grades[u]||0)>(it.grades[r.url]||0)))relevantHidden++;}
  const s1=scoreRanking(on.results.map(r=>r.url),it.grades,K),s0=scoreRanking(offUrls,it.grades,K);
  withDedupe[it.id]=METRICS.map(m=>s1[m]);without[it.id]=METRICS.map(m=>s0[m]);
  const pr=rankForVerification(off.results,[it.query]);
  if(pr.some((x,i)=>x.index!==i))reordered++;
  nonzeroPriority+=pr.filter(x=>x.score!==0).length;
 }
 const ids=items.map(it=>it.id),c=pairedDifference(column(withDedupe,ids,0),column(without,ids,0),{label:'ablation:'+bench+':dedupe:ndcg_at_k'});
 return {candidates,canonical_changed:canonicalChanged,trailing_slash:trailingSlash,duplicate_urls_within_query:duplicateUrls,dedupe:{queries_with_families:queriesWithFamilies,rows_merged:rowsMerged,families_hiding_a_better_graded_member:relevantHidden,ndcg_without:c.reference_mean,ndcg_with:c.current_mean,change:c.mean,ci95:c.ci95},source_priority:{queries_reordered:reordered,rows_with_nonzero_priority:nonzeroPriority}};
}
export function validateJina(miracl,ranks,report){
 const sample=miracl.data;
 if(report?.model!=='jina-reranker-v3.5'||report.sample_sha256!==miracl.sha256||sample.queries.length!==210||!Array.isArray(ranks)||ranks.length!==210||report.query_count!==210||report.passages!==3360)throw new Error('Recorded Jina benchmark identity mismatch');
 for(const [i,q] of sample.queries.entries()){
  const r=ranks[i];
  if(r?.i!==i||r.id!==q.id||r.lang!==q.language||!Array.isArray(r.rank)||r.rank.length!==16||new Set(r.rank).size!==16||r.rank.some(n=>!Number.isInteger(n)||n<0||n>=16))throw new Error('Invalid recorded Jina ranking '+i);
 }
}

// Offline evaluation: every ranking function runs with fetch disabled.
export function offlineEvaluate(items,variants){
 return withoutNetwork(async()=>{const out={};for(const v of variants){const pq={};for(const it of items){const s=scoreRanking(await v.rank(it),it.grades,it.k??K);pq[it.id]=METRICS.map(m=>s[m]);}out[v.id]=pq;}return out;});
}

function makeLexCache(){
 const cache=new WeakMap();
 return (it,lex)=>{let m=cache.get(lex);if(!m)cache.set(lex,m=new Map());let e=m.get(it.id);if(!e)m.set(it.id,e=mergeEntries(it.groups,lex));return e;};
}
function rankerFor(v,lexEntries){
 if(v.id==='input')return it=>it.input;
 if(v.id==='current')return it=>mergeEvidence(it.groups,16,16,1500).map(r=>r.url);
 return it=>mergeOrder(it.groups,v.config,{comparator:v.comparator,entries:lexEntries(it,v.config.lexical)});
}
function assertBeirBase(items,pq,base,sha){
 if(base?.benchmark!=='beir-fixed-candidates'||base.sample_sha256!==sha)throw new Error('BEIR base report is for a different sample');
 if(Object.keys(base.per_query.all.ndcg_at_k).length!==items.length)throw new Error('BEIR base report has a different query count');
 for(const it of items)for(const [j,m] of METRICS.entries())for(const g of [it.group,'all']){
  const v=base.per_query[g]?.[m]?.[it.id];
  if(!Number.isFinite(v)||Math.abs(v-pq[it.id][j])>1e-12)throw new Error('Base fidelity failure: BASE_CONFIG does not reproduce the pre-change BEIR baseline on '+it.id+' '+m);
 }
}
function assertMiraclBase(items,pq,inputPq,base,sha){
 if(base?.sample_sha256!==sha)throw new Error('MIRACL base report is for a different sample');
 for(const l of MIRACL_LANGUAGES){
  const ids=items.filter(it=>it.group===l).map(it=>it.id);
  for(const [j,m] of METRICS.entries()){
   const lexical=base.by_language?.[l]?.lexical?.[m],original=base.by_language?.[l]?.original?.[m];
   if(!Number.isFinite(lexical)||Math.abs(mean(ids.map(id=>pq[id][j]))-lexical)>1e-12)throw new Error('Base fidelity failure: BASE_CONFIG does not reproduce the pre-change MIRACL baseline for '+l+' '+m);
   if(!Number.isFinite(original)||Math.abs(mean(ids.map(id=>inputPq[id][j]))-original)>1e-12)throw new Error('Base fidelity failure: input order differs from the MIRACL baseline for '+l+' '+m);
  }
 }
}
const sameOrder=(a,b)=>a.length===b.length&&a.every((u,i)=>u===b[i]);

export async function runAblate({beir,miracl,jinaRankings,jinaReport,baseBeir,baseMiracl}){
 assertDevSamples({beir,miracl});
 validateBeirSample(beir.data);validateMiraclSample(miracl.data);validateJina(miracl,jinaRankings,jinaReport);
 return withoutNetwork(async()=>{
  const items={beir:toItems(beir.data,'beir'),miracl:toItems(miracl.data,'miracl')};
  const parity=assertParity(parityCases([...items.beir,...items.miracl]));
  const lexEntries=makeLexCache(),variants=ablationVariants(),groups={beir:idsByGroup(items.beir),miracl:idsByGroup(items.miracl)};
  const pq={beir:{},miracl:{}};
  for(const bench of ['beir','miracl'])for(const v of variants)pq[bench][v.id]=scoreAll(items[bench],rankerFor(v,lexEntries));
  assertBeirBase(items.beir,pq.beir.base,baseBeir,beir.sha256);
  assertMiraclBase(items.miracl,pq.miracl.base,pq.miracl.input,baseMiracl,miracl.sha256);
  for(const bench of ['beir','miracl'])for(const it of items[bench])if(!sameOrder(mergeOrder(it.groups,{...BASE_CONFIG,b:0}),it.input))throw new Error('RRF-only order differs from input order on '+it.id);
  const summaries={beir:{},miracl:{}};
  for(const bench of ['beir','miracl'])for(const v of variants)summaries[bench][v.id]=summarizeVariant(bench,v.id,pq[bench][v.id],{input:pq[bench].input,current:pq[bench].current},groups[bench]);
  const probeResults=Object.fromEntries(variants.filter(v=>v.config).map(v=>[v.id,probes(v.config)]));
  const candidates=variants.filter(v=>SELECTION.families.includes(v.family)).map(v=>({id:v.id,family:v.family,params:params(v.config),
   delta:{beir:summaries.beir[v.id].vs.current.all.ndcg_at_k,miracl:summaries.miracl[v.id].vs.current.all.ndcg_at_k},
   regressions:[...regressionsVs(summaries.beir[v.id],'current','BEIR'),...regressionsVs(summaries.miracl[v.id],'current','MIRACL')],probes:probeResults[v.id]}));
  const selection=selectCandidate(candidates);
  const chosen=selection.chosen?variants.find(v=>v.id===selection.chosen):null;
  // Conditions: query length and the input rank of the first relevant candidate.
  const currentOrder=new Map([...items.beir,...items.miracl].map(it=>[it.id,mergeEvidence(it.groups,16,16,1500).map(r=>r.url)]));
  const conditions={};
  for(const bench of ['beir','miracl']){
   const show={input:pq[bench].input,current:pq[bench].current,...(chosen?{[chosen.id]:pq[bench][chosen.id]}:{})};
   const compare=[['current','input'],...(chosen?[[chosen.id,'current'],[chosen.id,'input']]:[])];
   const firstRelevant=it=>it.rows.findIndex(r=>r.grade>0)+1;
   conditions[bench]={query_terms:bucketRows(bench,items[bench],LENGTH_BUCKETS,it=>queryTerms(it.query).length,show,compare),
    first_relevant_input_rank:bucketRows(bench,items[bench],FIRST_RELEVANT_BUCKETS,firstRelevant,show,compare),
    by_group:Object.fromEntries(Object.keys(groups[bench]).map(g=>[g,LENGTH_BUCKETS.map(([name,test])=>{const ids=items[bench].filter(it=>(g==='all'||it.group===g)&&test(queryTerms(it.query).length)).map(it=>it.id);return {bucket:name,n:ids.length,...(ids.length?{input:mean(ids.map(id=>pq[bench].input[id][0])),current:mean(ids.map(id=>pq[bench].current[id][0]))}:{})};})]))};
  }
  const diag={beir:diagnostics('beir',items.beir,lexEntries),miracl:diagnostics('miracl',items.miracl,lexEntries)};
  const urls={beir:urlAndDedupe('beir',items.beir,currentOrder),miracl:urlAndDedupe('miracl',items.miracl,currentOrder)};
  // Jina: recorded v3.5 rankings for the MIRACL development sample.
  const rankOf=new Map(jinaRankings.map(r=>[r.id,r.rank]));
  const rowsInOrder=(it,urls)=>{const byUrl=new Map(it.rows.map(r=>[r.url,r]));return urls.map(u=>byUrl.get(u));};
  const jinaVariants=[{id:'jina',rank:it=>rankOf.get(it.id).map(n=>it.rows[n].url)}];
  const viaRunSearch={};
  for(const [name,v] of [['input',variants[0]],['current',variants[1]],['base',variants[2]],...(chosen?[[chosen.id,chosen]]:[])]){
   const order=rankerFor(v,lexEntries);let identical=0;
   for(const it of items.miracl){if(sameOrder(rerankCombine(rowsInOrder(it,order(it)),it.query,rankOf.get(it.id)),rankOf.get(it.id).map(n=>it.rows[n].url)))identical++;}
   viaRunSearch[name]={queries:items.miracl.length,identical_to_recorded_order:identical};
   if(identical!==items.miracl.length)throw new Error('Jina via runSearch with 16 candidates differs from the recorded order for merge order '+name);
  }
  const cur=rankerFor(variants[1],lexEntries);
  for(const rule of ['runSearch','merge','input'])jinaVariants.push({id:'jina-pool8:'+rule,rank:it=>rerankCombine(rowsInOrder(it,cur(it)),it.query,rankOf.get(it.id),{poolSize:8,pool:rule})});
  if(chosen){const ch=rankerFor(chosen,lexEntries);jinaVariants.push({id:'jina-pool8:runSearch@'+chosen.id,rank:it=>rerankCombine(rowsInOrder(it,ch(it)),it.query,rankOf.get(it.id),{poolSize:8,pool:'runSearch'})});}
  const jinaPq=await offlineEvaluate(items.miracl,jinaVariants);
  const recorded=jinaReport.metrics;
  for(const [j,m] of METRICS.entries())if(Math.abs(mean(items.miracl.map(it=>jinaPq.jina[it.id][j]))-recorded[m])>1e-12)throw new Error('Recorded Jina metric mismatch: '+m);
  const jina={via_runSearch_16:viaRunSearch,variants:Object.fromEntries(jinaVariants.map(v=>[v.id,summarizeVariant('miracl',v.id,jinaPq[v.id],{input:pq.miracl.input,current:pq.miracl.current},groups.miracl)]))};
  return {schema:1,command:'ablate',node:process.version,
   samples:{beir:{split:beir.data.split,sha256:beir.sha256,queries:items.beir.length},miracl:{split:'dev',sha256:miracl.sha256,queries:items.miracl.length},jina:{model:jinaReport.model,sample_sha256:jinaReport.sample_sha256}},
   checks:{parity_cases:parity,base_fidelity:'BASE_CONFIG reproduces the pre-change BEIR per-query and MIRACL per-language baselines exactly',rrf_only_equals_input:true,current_config:params(CURRENT_CONFIG),base_config:params(BASE_CONFIG)},
   selection_rule:SELECTION.rule,gate_rule:SELECTION.gate.rule,
   variants:variants.map(v=>({id:v.id,family:v.family,params:params(v.config),comparator:v.comparator||'blend',description:v.description,probes:probeResults[v.id]})),
   results:{beir:summaries.beir,miracl:summaries.miracl},candidates,selection,conditions,diagnostics:diag,url_and_dedupe:urls,jina,
   per_query:{ids:{beir:items.beir.map(it=>it.id),miracl:items.miracl.map(it=>it.id)},metrics:METRICS,beir:pq.beir,miracl:pq.miracl,jina:jinaPq}};
 });
}

// The pre-registered confirmation gate. summaries[bench].current.vs.base[group][metric]
// holds {regression, ci95} for bench in beir, miracl (holdouts) and fresh.
// A change fails on any nDCG@10 regression (docs/benchmarks.md rule) in a holdout
// group, or when the fresh split's combined nDCG@10 interval lies wholly below zero.
// Other regressions (MRR, precision, fresh per-language nDCG) are review triggers only.
export function confirmGate(summaries,changed){
 const failures=[...Object.entries(summaries.beir.current.vs.base).filter(([,c])=>c.ndcg_at_k.regression).map(([g])=>'BEIR holdout '+g),
  ...Object.entries(summaries.miracl.current.vs.base).filter(([,c])=>c.ndcg_at_k.regression).map(([g])=>'MIRACL holdout '+g),
  ...(summaries.fresh.current.vs.base.all.ndcg_at_k.ci95[1]<0?['MIRACL fresh all']:[])];
 const review_triggers=Object.entries(summaries).flatMap(([bench,s])=>Object.entries(s.current.vs.base).flatMap(([g,ms])=>Object.entries(ms).filter(([m,c])=>c.regression&&!(m==='ndcg_at_k'&&bench!=='fresh')).map(([m])=>bench+' '+g+' '+m)));
 return {verdict:!changed?'no change under test':failures.length?'not confirmed':'confirmed',failures,review_triggers};
}
export async function runConfirm({beir,miracl,fresh,reserved,baseBeir,baseMiracl}){
 assertConfirmSamples({beir,miracl,fresh,reserved});
 validateBeirSample(beir.data);validateMiraclSample(miracl.data);validateMiraclSample(fresh.data);
 return withoutNetwork(async()=>{
  const items={beir:toItems(beir.data,'beir'),miracl:toItems(miracl.data,'miracl'),fresh:toItems(fresh.data,'miracl')};
  const parity=assertParity(parityCases([...items.beir,...items.miracl,...items.fresh]));
  const lexEntries=makeLexCache(),refs=ablationVariants().slice(0,3);
  const pq={},summaries={};
  for(const bench of Object.keys(items)){
   pq[bench]=Object.fromEntries(refs.map(v=>[v.id,scoreAll(items[bench],rankerFor(v,lexEntries))]));
   const groups=idsByGroup(items[bench]),label='confirm-'+bench;
   summaries[bench]={current:summarizeVariant(label,'current',pq[bench].current,{base:pq[bench].base,input:pq[bench].input},groups),
    base:summarizeVariant(label,'base',pq[bench].base,{input:pq[bench].input},groups),
    input:summarizeVariant(label,'input',pq[bench].input,{input:pq[bench].input},groups)};
  }
  assertBeirBase(items.beir,pq.beir.base,baseBeir,beir.sha256);
  assertMiraclBase(items.miracl,pq.miracl.base,pq.miracl.input,baseMiracl,miracl.sha256);
  const changed=JSON.stringify(params(CURRENT_CONFIG))!==JSON.stringify(params(BASE_CONFIG));
  const {verdict,failures,review_triggers:triggers}=confirmGate(summaries,changed);
  return {schema:1,command:'confirm',node:process.version,
   samples:{beir:{split:'holdout',sha256:beir.sha256,queries:items.beir.length},miracl:{split:'holdout',sha256:miracl.sha256,queries:items.miracl.length,note:'Already seen by the v1.12.3 calibration'},fresh:{split:'fresh',sha256:fresh.sha256,queries:items.fresh.length,languages:fresh.data.languages,per_language:fresh.data.per_language,low_sample_warning:fresh.data.per_language<50?'Fewer than 50 queries per language; per-language differences are not statistically reliable.':undefined}},
   checks:{parity_cases:parity,base_fidelity:'BASE_CONFIG reproduces the pre-change holdout baselines exactly',current_config:params(CURRENT_CONFIG),base_config:params(BASE_CONFIG)},
   gate:{rule:SELECTION.gate.rule,change_under_test:changed,verdict,failures,review_triggers:triggers},
   results:summaries,per_query:{metrics:METRICS,...pq}};
 });
}

// CPU time per mergeEvidence call in the live call shape, timed with process.cpuUsage.
export function measureCpu(sample,{warmup=50,rounds=60,perRound=20}={}){
 const rows=i=>beirGroups(sample.queries[i])[0].results;
 const pad=list=>list.map((r,j)=>{let c=r.content;for(let n=1;c.length<3000&&n<list.length;n++)c+=' '+list[(j+n)%list.length].content;return {...r,content:c.slice(0,3000)};});
 const query=sample.queries[0].query;
 const g16=p=>[{provider:'beir',query,results:p(rows(0))}],g64=p=>[0,1,2,3].map(i=>({provider:'p'+i,query,results:p(rows(i))}));
 const same=x=>x;
 const cases=[
  ['mergeEvidence','16 candidates, sample text',g16(same)],['mergeEvidence','16 candidates, 3000-character content',g16(pad)],
  ['mergeEvidence','64 candidates, sample text',g64(same)],['mergeEvidence','64 candidates, 3000-character content',g64(pad)],
  ['reconciledCandidates','64 candidates, sample text',g64(same)],['reconciledCandidates','64 candidates, 3000-character content',g64(pad)]
 ];
 const call=(fn,groups)=>fn==='mergeEvidence'?mergeEvidence(groups,80,80,1000,{retain_content_for_analysis:true}):reconciledCandidates(groups,{},80);
 const cpuMs=d=>(d.user+d.system)/1000;
 const out=[];
 for(const [fn,label,groups] of cases){
  let t=process.cpuUsage();const first=call(fn,groups);const firstMs=cpuMs(process.cpuUsage(t));
  for(let i=0;i<warmup;i++)call(fn,groups);
  const per=[];
  for(let r=0;r<rounds;r++){t=process.cpuUsage();for(let i=0;i<perRound;i++)call(fn,groups);per.push(cpuMs(process.cpuUsage(t))/perRound);}
  per.sort((a,b)=>a-b);
  const q=p=>per[Math.min(per.length-1,Math.ceil(per.length*p)-1)];
  out.push({function:fn,case:label,candidates:groups.reduce((n,g)=>n+g.results.length,0),returned:(first.results||first).length,first_call_ms:firstMs,median_ms:q(0.5),p95_ms:q(0.95),max_ms:per[per.length-1]});
 }
 return {node:process.version,cpu:cpus()[0]?.model||'unknown',warmup,rounds,calls_per_round:perRound,cases:out};
}

// ---------------------------------------------------------------------------
// Markdown.
const f4=x=>x===null||x===undefined?'n/a':x.toFixed(4);
const s4=x=>(x>=0?'+':'\u2212')+Math.abs(x).toFixed(4);
const ci=c=>s4(c.mean)+' ('+s4(c.ci95[0])+'..'+s4(c.ci95[1])+')';
const NAMES={scifact:'SciFact',nfcorpus:'NFCorpus',fiqa:'FiQA',all:'all',ar:'Arabic',en:'English',fr:'French'};
const table=(head,rows)=>['| '+head.join(' | ')+' |','| '+head.map(()=>'---').join(' | ')+' |',...rows.map(r=>'| '+r.join(' | ')+' |')].join('\n');
function headline(res,bench,ids,groups){
 return table(['Variant','Group','nDCG@10','vs input','vs current','MRR@10 vs current','P@10 vs current'],ids.flatMap(id=>groups.map(g=>{const s=res[bench][id]||res.jina?.variants?.[id];return [id,NAMES[g],f4(s.means[g].ndcg_at_k),ci(s.vs.input[g].ndcg_at_k),ci(s.vs.current[g].ndcg_at_k),s4(s.vs.current[g].mrr_at_k.mean),s4(s.vs.current[g].precision_at_k.mean)];})));
}
function gridTable(r,family,cols){
 const sel=r.selection,c=new Map(r.candidates.map(x=>[x.id,x]));
 return table([...cols.map(x=>x[0]),'BEIR all','SciFact','NFCorpus','FiQA','MIRACL all','ar','en','fr','J','P1/P2/P3','regressions vs current'],r.variants.filter(v=>v.family===family).map(v=>{
  const b=r.results.beir[v.id],m=r.results.miracl[v.id],x=c.get(v.id);
  return [...cols.map(col=>col[1](v.params)),f4(b.means.all.ndcg_at_k)+' ('+s4(b.vs.current.all.ndcg_at_k.mean)+')',f4(b.means.scifact.ndcg_at_k),f4(b.means.nfcorpus.ndcg_at_k),f4(b.means.fiqa.ndcg_at_k),f4(m.means.all.ndcg_at_k)+' ('+s4(m.vs.current.all.ndcg_at_k.mean)+')',f4(m.means.ar.ndcg_at_k),f4(m.means.en.ndcg_at_k),f4(m.means.fr.ndcg_at_k),s4((x.delta.beir.mean+x.delta.miracl.mean)/2)+(sel.chosen===v.id?' **chosen**':''),['p1','p2','p3'].map(p=>x.probes[p]?'ok':'FAIL').join('/'),x.regressions.length?x.regressions.join(', '):'none'];
 }));
}
export function ablateMarkdown(r){
 const B=['scifact','nfcorpus','fiqa','all'],M=['ar','en','fr','all'],chosen=r.selection.chosen;
 const heads=['input','current','rrf-only','lexical-only',...(chosen?[chosen]:[])];
 const comp=r.variants.filter(v=>v.family==='component');
 const diagTable=(bench,groups)=>{const d=r.diagnostics[bench],names=Object.keys(d.all.auc);return table(['Group','queries','mean query terms','relevant per query','mean relevant input position','Kendall tau (input order, L)','queries with constant L',...names.map(n=>'AUC '+n)],groups.map(g=>[NAMES[g],d[g].n,d[g].query_terms.toFixed(2),d[g].relevant_per_query.toFixed(2),d[g].mean_relevant_position.toFixed(2),f4(d[g].kendall_tau_input_vs_L),(100*d[g].constant_L_share).toFixed(0)+'%',...names.map(n=>f4(d[g].auc[n]))]));};
 const bucketTable=rows=>table(['Bucket','queries','input','current',...(chosen?[chosen]:[]),'current vs input',...(chosen?['chosen vs current']:[])],rows.filter(x=>x.n).map(x=>[x.bucket,x.n,f4(x.ndcg.input),f4(x.ndcg.current),...(chosen?[f4(x.ndcg[chosen])]:[]),ci(x.changes[0]),...(chosen?[ci(x.changes[1])]:[])]));
 const u=r.url_and_dedupe;
 const jinaIds=Object.keys(r.jina.variants);
 const full=bench=>{const groups=bench==='beir'?B:M;return table(['Variant',...groups.map(g=>NAMES[g]+' nDCG@10 (vs input; vs current)')],r.variants.map(v=>[v.id,...groups.map(g=>{const s=r.results[bench][v.id];return f4(s.means[g].ndcg_at_k)+' ('+ci(s.vs.input[g].ndcg_at_k)+'; '+ci(s.vs.current[g].ndcg_at_k)+')';})]));};
 return ['# Ranking ablation: development results','',
  'Samples: BEIR dev `'+r.samples.beir.sha256+'` ('+r.samples.beir.queries+' queries), MIRACL dev `'+r.samples.miracl.sha256+'` ('+r.samples.miracl.queries+' queries). Node '+r.node+'. Parity: the re-implementation reproduced mergeEvidence on '+r.checks.parity_cases+' cases; '+r.checks.base_fidelity+'. Intervals are 95% paired bootstrap intervals (2,000 seeded resamples).','',
  '## Headline: BEIR development (BM25 top-16 candidates)','',headline(r.results,'beir',heads,B),'',
  '## Headline: MIRACL development (dataset-provided candidates)','',headline({...r.results,jina:r.jina},'miracl',[...heads,'jina'],M),'',
  '## Blend grid (k=60, a=0.45, tau=1; nDCG@10, change vs current in brackets)','',gridTable(r,'blend',[['b',p=>String(p.b)],['b/a',p=>(p.b/p.a).toFixed(3)]]),'',
  '## Cap grid (k=60, a=0.45, b=0.70; lexical factor min(1, L/tau))','',gridTable(r,'cap',[['tau',p=>String(p.tau)]]),'',
  '## Prior grid (internal ordering constant k, a=0.45; reported rank_score stays RRF k=60)','',gridTable(r,'prior',[['k',p=>String(p.k)],['b',p=>String(p.b)]]),'',
  '## lexicalScore components (in the current blend; nDCG@10 change vs current with 95% interval)','',
  table(['Component','Description',...B.map(g=>g==='all'?'BEIR all':NAMES[g]),...M.map(g=>g==='all'?'MIRACL all':NAMES[g])],comp.map(v=>[v.id.replace('component:',''),v.description,...B.map(g=>ci(r.results.beir[v.id].vs.current[g].ndcg_at_k)),...M.map(g=>ci(r.results.miracl[v.id].vs.current[g].ndcg_at_k))])),'',
  '## URL canonicalisation, deduplication and source priority','',
  table(['Benchmark','candidates','URLs changed by canonicalSource','trailing-slash URLs','duplicate URLs in a query','queries with content families','rows merged','families hiding a better-graded member','nDCG@10 without dedupe','with dedupe','change','rankForVerification: queries reordered'],['beir','miracl'].map(b=>[b==='beir'?'BEIR dev':'MIRACL dev',u[b].candidates,u[b].canonical_changed,u[b].trailing_slash,u[b].duplicate_urls_within_query,u[b].dedupe.queries_with_families,u[b].dedupe.rows_merged,u[b].dedupe.families_hiding_a_better_graded_member,f4(u[b].dedupe.ndcg_without),f4(u[b].dedupe.ndcg_with),ci({mean:u[b].dedupe.change,ci95:u[b].dedupe.ci95}),u[b].source_priority.queries_reordered])),'',
  '## Query length (query terms after stop words; nDCG@10)','','BEIR development:','',bucketTable(r.conditions.beir.query_terms),'','MIRACL development:','',bucketTable(r.conditions.miracl.query_terms),'',
  '## Input rank of the first relevant candidate (nDCG@10)','','BEIR development:','',bucketTable(r.conditions.beir.first_relevant_input_rank),'','MIRACL development:','',bucketTable(r.conditions.miracl.first_relevant_input_rank),'',
  '## Signal diagnostics (mean within-query AUC: relevant vs non-relevant candidates, 0.5 = uninformative)','','BEIR development:','',diagTable('beir',B),'','MIRACL development:','',diagTable('miracl',M),'',
  '## Jina reranker v3.5 (recorded MIRACL development rankings)','',
  'With 16 candidates the whole list is the rerank pool, so runSearch returns the recorded Jina order whatever mergeEvidence did: identical on '+Object.entries(r.jina.via_runSearch_16).map(([k,v])=>k+' '+v.identical_to_recorded_order+'/'+v.queries).join(', ')+'. Pool-8 rows assume Jina orders a subset as it orders the full list (not verifiable without new calls).','',
  table(['Variant','Group','nDCG@10','vs input','vs current','MRR@10 vs current','P@10 vs current'],jinaIds.flatMap(id=>M.map(g=>{const s=r.jina.variants[id];return [id,NAMES[g],f4(s.means[g].ndcg_at_k),ci(s.vs.input[g].ndcg_at_k),ci(s.vs.current[g].ndcg_at_k),s4(s.vs.current[g].mrr_at_k.mean),s4(s.vs.current[g].precision_at_k.mean)];}))),'',
  '## Pre-registered selection','',r.selection_rule,'','Result: '+(r.selection.justified?'**'+r.selection.chosen+'** is justified. ':'**no change is justified.** ')+r.selection.reasons.join(' '),'',
  ...(r.selection.plateau?[table(['Plateau candidate (preference order)','J','BEIR all change','MIRACL all change'],r.selection.plateau.map(c=>[c.id,s4(c.J),s4(c.beir),s4(c.miracl)])),'']:[]),
  'Highest J overall: '+r.selection.best_by_J.map(c=>c.id+' (J '+s4(c.J)+(c.admissible?'':', inadmissible: '+[...c.regressions,...['p1','p2','p3'].filter(p=>!c.probes[p]).map(p=>'probe '+p.toUpperCase()+' fails')].join(', '))+')').join('; ')+'.','',
  '## Full results: nDCG@10 for every variant','','BEIR development:','',full('beir'),'','MIRACL development:','',full('miracl'),''].join('\n');
}
export function confirmMarkdown(r){
 const sections=[['beir','BEIR holdout (BM25 top-16 candidates)'],['miracl','MIRACL holdout (already seen by the v1.12.3 calibration)'],['fresh','MIRACL fresh split ('+r.samples.fresh.per_language+' per language'+(r.samples.fresh.low_sample_warning?'; '+r.samples.fresh.low_sample_warning:'')+')']];
 return ['# Ranking ablation: confirmation (run once)','',
  'Samples: BEIR holdout `'+r.samples.beir.sha256+'`, MIRACL holdout `'+r.samples.miracl.sha256+'`, MIRACL fresh `'+r.samples.fresh.sha256+'` ('+r.samples.fresh.queries+' queries). Parity on '+r.checks.parity_cases+' cases; '+r.checks.base_fidelity+'. Current config '+JSON.stringify(r.checks.current_config)+', base '+JSON.stringify(r.checks.base_config)+'.','',
  ...sections.flatMap(([b,title])=>{const s=r.results[b],groups=Object.keys(s.current.means);return ['## '+title,'',table(['Group','input','base (pre-change)','current','current vs base nDCG@10','MRR@10','P@10','regression vs base','current vs input','base vs input'],groups.map(g=>[NAMES[g],f4(s.input.means[g].ndcg_at_k),f4(s.base.means[g].ndcg_at_k),f4(s.current.means[g].ndcg_at_k),ci(s.current.vs.base[g].ndcg_at_k),ci(s.current.vs.base[g].mrr_at_k),ci(s.current.vs.base[g].precision_at_k),METRICS.filter(m=>s.current.vs.base[g][m].regression).join(', ')||'none',ci(s.current.vs.input[g].ndcg_at_k),ci(s.base.vs.input[g].ndcg_at_k)])),''];}),
  '## Gate','',r.gate.rule,'','Verdict: **'+r.gate.verdict+'**'+(r.gate.failures.length?' (failures: '+r.gate.failures.join(', ')+')':'')+'. Review triggers: '+(r.gate.review_triggers.join(', ')||'none')+'.',''].join('\n');
}
export function cpuMarkdown(r,label){
 return ['CPU time per call ('+label+'; '+r.node+', '+r.cpu+'; '+r.warmup+' warm-up calls, then '+r.rounds+' rounds of '+r.calls_per_round+' calls, process.cpuUsage):','',
  table(['Function','Case','candidates','returned','first call ms','median ms','p95 ms','max ms'],r.cases.map(c=>[c.function,c.case,c.candidates,c.returned,c.first_call_ms.toFixed(2),c.median_ms.toFixed(2),c.p95_ms.toFixed(2),c.max_ms.toFixed(2)])),''].join('\n');
}

// ---------------------------------------------------------------------------
if(process.argv[1]?.endsWith('ranking-ablation.mjs')){
 const {values,positionals}=parseArgs({args:process.argv.slice(2),allowPositionals:true,strict:true,options:{
  beir:{type:'string'},miracl:{type:'string'},'miracl-fresh':{type:'string'},reserved:{type:'string',multiple:true},
  'jina-rankings':{type:'string'},'jina-report':{type:'string'},'base-beir':{type:'string'},'base-miracl':{type:'string'},
  output:{type:'string'},markdown:{type:'string'},label:{type:'string'}}});
 const [command]=positionals,need=(...names)=>{for(const n of names)if(!values[n])throw new Error(command+' requires --'+n);};
 const json=p=>JSON.parse(readFileSync(p,'utf8'));
 let result,md;
 if(command==='ablate'){
  need('beir','miracl','jina-rankings','jina-report','base-beir','base-miracl','output');
  result=await runAblate({beir:loadSample(values.beir),miracl:loadSample(values.miracl),jinaRankings:json(values['jina-rankings']),jinaReport:json(values['jina-report']),baseBeir:json(values['base-beir']),baseMiracl:json(values['base-miracl'])});
  writeFileSync(values.output,JSON.stringify(result)+'\n');
  md=ablateMarkdown(result);
  console.log('Selection: '+(result.selection.justified?result.selection.chosen:'no change justified')+'. '+result.selection.reasons.join(' '));
 }else if(command==='confirm'){
  need('beir','miracl','miracl-fresh','base-beir','base-miracl','output');
  result=await runConfirm({beir:loadSample(values.beir),miracl:loadSample(values.miracl),fresh:loadSample(values['miracl-fresh']),reserved:(values.reserved||[]).map(loadSample),baseBeir:json(values['base-beir']),baseMiracl:json(values['base-miracl'])});
  writeFileSync(values.output,JSON.stringify(result)+'\n');
  md=confirmMarkdown(result);
  console.log('Gate: '+result.gate.verdict+(result.gate.failures.length?' ('+result.gate.failures.join(', ')+')':''));
 }else if(command==='cpu'){
  need('beir','label','output');
  const beir=loadSample(values.beir);validateBeirSample(beir.data);
  if(beir.data.split!=='dev')throw new Error('cpu uses the BEIR development sample');
  result={label:values.label,sample_sha256:beir.sha256,...await withoutNetwork(async()=>measureCpu(beir.data))};
  writeFileSync(values.output,JSON.stringify(result)+'\n');
  md=cpuMarkdown(result,values.label);
 }else throw new Error('Usage: ranking-ablation.mjs ablate|confirm|cpu [options] (see the header of this file)');
 if(values.markdown)writeFileSync(values.markdown,md);
 console.log(md.split('\n').slice(0,40).join('\n'));
}
