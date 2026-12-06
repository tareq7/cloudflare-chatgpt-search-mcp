// Independently judged relevance data interface.
//
// A judgment pool records WHO judged WHAT. Labels are never inferred, imputed
// or defaulted: a (query, document) pair without a judgment is UNJUDGED, is
// reported separately, and never counts toward judged totals. Synthetic
// fixtures are accepted only when labelled as such and are never reported as
// human judgments.
import {scoreRanking,summarize} from './relevance-benchmark.mjs';

export const JUDGMENT_ORIGINS=Object.freeze(['independent_human','public_qrels','synthetic_fixture']);
export const SPLITS=Object.freeze(['dev','holdout','fresh']);
// Identifiers that denote an automated or self-judging assessor. These cannot
// stand in for independent human judgment.
const AUTOMATED=/^(?:system|model|auto|llm|gpt|claude|ranker|self|search-mcp|bot)(?:[-_:].*)?$/i;
const fail=message=>{throw new Error('Invalid judgment pool: '+message);};
const text=(v,name,max=4000)=>{if(typeof v!=='string'||!v.trim()||v.length>max)fail(name+' must be a non-empty string');return v;};

// Deterministic normalization used for cross-split contamination checks.
export function normalizeQuery(q){
 return String(q).normalize('NFKC').toLocaleLowerCase('und').replace(/[\p{P}\p{S}]+/gu,' ').replace(/\s+/gu,' ').trim();
}

export function validatePool(pool){
 if(!pool||typeof pool!=='object'||Array.isArray(pool))fail('object required');
 if(pool.schema!==1)fail('schema must be 1');
 text(pool.name,'name',200);text(pool.license,'license',200);
 if(!JUDGMENT_ORIGINS.includes(pool.judgment_origin))fail('judgment_origin must be one of '+JUDGMENT_ORIGINS.join(', '));
 if(!Array.isArray(pool.limitations)||!pool.limitations.length||pool.limitations.some(x=>typeof x!=='string'||!x.trim()))fail('limitations must list at least one explicit limitation');
 const k=pool.k===undefined?10:pool.k;if(!Number.isInteger(k)||k<1||k>100)fail('k must be an integer 1..100');
 if(!Array.isArray(pool.assessors)||!pool.assessors.length)fail('at least one assessor is required');
 const assessors=new Map();
 for(const a of pool.assessors){
  text(a?.id,'assessor id',100);if(assessors.has(a.id))fail('duplicate assessor '+a.id);
  if(typeof a.independent!=='boolean')fail('assessor '+a.id+' must declare independent true/false');
  if(pool.judgment_origin==='independent_human'&&(a.independent!==true||AUTOMATED.test(a.id)||a.kind!=='human'))fail('independent_human pools accept only assessors with kind "human", independent true and a non-automated id: '+a.id);
  assessors.set(a.id,a);
 }
 if(!Array.isArray(pool.queries)||!pool.queries.length)fail('non-empty queries required');
 const queries=new Map();
 for(const q of pool.queries){
  text(q?.id,'query id',200);if(queries.has(q.id))fail('duplicate query id '+q.id);
  text(q.query,'query text');text(q.language,'language',20);
  if(!SPLITS.includes(q.split))fail('query '+q.id+' split must be one of '+SPLITS.join(', '));
  queries.set(q.id,q);
 }
 if(!Array.isArray(pool.judgments))fail('judgments array required');
 const seen=new Set();
 for(const j of pool.judgments){
  if(!queries.has(j?.query_id))fail('judgment for unknown query '+j?.query_id);
  text(j.document,'document',2048);
  if(!assessors.has(j.assessor))fail('judgment by undeclared assessor '+j.assessor);
  if(!Number.isInteger(j.grade)||j.grade<0||j.grade>3)fail('grades must be integers 0..3');
  const key=JSON.stringify([j.query_id,j.document,j.assessor]);
  if(seen.has(key))fail('duplicate judgment by one assessor for '+j.query_id);seen.add(key);
 }
 return {pool,k,queries,assessors};
}

// Cross-split contamination: a query (by ID or normalized text) may belong to
// one split only. Returns findings; callers decide whether to fail.
export function splitContamination(queries){
 const byText=new Map(),findings=[];
 for(const q of queries){
  const key=q.language+'\u0000'+normalizeQuery(q.query);
  const prior=byText.get(key);
  if(prior&&prior.split!==q.split)findings.push({kind:'query_text_across_splits',language:q.language,splits:[prior.split,q.split].sort(),query_ids:[prior.id,q.id].sort()});
  else if(!prior)byText.set(key,q);
 }
 return findings;
}

// Aggregate per-pair grades. With several assessors the median (lower median
// for even counts) is used and disagreement is reported, never hidden.
export function qrels(validated){
 const {pool}=validated,pairs=new Map();
 for(const j of pool.judgments){
  const key=j.query_id+'\u0000'+j.document;
  if(!pairs.has(key))pairs.set(key,{query_id:j.query_id,document:j.document,grades:[],assessors:[]});
  const p=pairs.get(key);p.grades.push(j.grade);p.assessors.push(j.assessor);
 }
 const byQuery=new Map();let multi=0,exact=0,disagreements=0;
 for(const p of pairs.values()){
  const sorted=[...p.grades].sort((a,b)=>a-b),grade=sorted[Math.floor((sorted.length-1)/2)];
  if(sorted.length>1){multi++;if(sorted[0]===sorted.at(-1))exact++;else disagreements++;}
  if(!byQuery.has(p.query_id))byQuery.set(p.query_id,Object.create(null));
  byQuery.get(p.query_id)[p.document]=grade;
 }
 return {byQuery,agreement:{pairs:pairs.size,multiply_judged_pairs:multi,exact_agreement_pairs:exact,disagreement_pairs:disagreements,exact_agreement_rate:multi?exact/multi:null}};
}

// Score one ranking. Standard metrics treat unjudged documents as gain 0 (and
// say so via judged_coverage). Condensed metrics drop unjudged documents
// entirely. Neither ever counts an unjudged document as judged.
export function scoreJudged(ranking,judgments,k){
 const urls=ranking.map(r=>typeof r==='string'?r:r?.url);
 const standard=scoreRanking(urls,judgments,k);
 const top=urls.slice(0,k),unjudged=top.filter(u=>!Object.hasOwn(judgments,u)).length;
 const condensed=scoreRanking(urls.filter(u=>Object.hasOwn(judgments,u)),judgments,k);
 return {...standard,unjudged_in_top_k:unjudged,condensed_ndcg_at_k:condensed.ndcg_at_k,condensed_mrr_at_k:condensed.mrr_at_k};
}

export async function evaluatePool(input,ranker,{splits=SPLITS}={}){
 const validated=validatePool(input),{pool,k}=validated;
 const contamination=splitContamination(pool.queries);
 if(contamination.length)throw new Error('Split contamination: '+JSON.stringify(contamination.slice(0,5)));
 const {byQuery,agreement}=qrels(validated),rows=[],excluded=[];
 for(const q of pool.queries){
  if(!splits.includes(q.split))continue;
  const judgments=byQuery.get(q.id)||{};
  // Queries without any judged relevant document cannot be scored; they are
  // excluded and listed, never scored as zero or as perfect.
  if(!Object.values(judgments).some(g=>g>0)){excluded.push({id:q.id,split:q.split,reason:Object.keys(judgments).length?'no_relevant_judgment':'no_judgments'});continue;}
  const ranking=await ranker(q,k);
  if(!Array.isArray(ranking))throw new Error('Ranker must return an array');
  rows.push({id:q.id,language:q.language,split:q.split,...scoreJudged(ranking,judgments,k),ranking:ranking.map(r=>typeof r==='string'?r:r.url).slice(0,k)});
 }
 const metricKeys=['ndcg_at_k','mrr_at_k','precision_at_k','judged_coverage','condensed_ndcg_at_k','condensed_mrr_at_k'];
 const mean=list=>list.length?Object.fromEntries(metricKeys.map(m=>[m,list.reduce((s,r)=>s+r[m],0)/list.length])):null;
 const group=key=>Object.fromEntries([...new Set(rows.map(r=>r[key]))].sort().map(v=>[v,{queries:rows.filter(r=>r[key]===v).length,metrics:mean(rows.filter(r=>r[key]===v))}]));
 const humanJudged=pool.judgment_origin==='independent_human';
 return {schema:1,dataset:pool.name,license:pool.license,judgment_origin:pool.judgment_origin,human_judged:humanJudged,k,limitations:pool.limitations,
  counts:{queries_in_pool:pool.queries.length,scored_queries:rows.length,excluded_queries:excluded.length,judged_documents_in_top_k:rows.reduce((s,r)=>s+r.judged,0),unjudged_documents_in_top_k:rows.reduce((s,r)=>s+r.unjudged_in_top_k,0)},
  agreement,metrics:mean(rows),by_split:group('split'),by_language:group('language'),excluded,queries:rows,
  notes:[humanJudged?'Labels are from declared independent human assessors.':'Labels are NOT independent human judgments ('+pool.judgment_origin+'); do not cite these scores as human-judged relevance.','Unjudged documents earn zero gain in standard metrics and are removed in condensed metrics; they are never counted as judged.']};
}
export {summarize};

// Fresh-split guard for fixed benchmark samples ({queries:[{id,language,query}]}).
// A fresh sample is usable only when checked against BOTH reserved samples
// (development and holdout) and found disjoint by ID and normalized text.
export function assertFreshDisjoint(freshSample,reservedSamples){
 if(freshSample?.split!=='fresh')throw new Error('Not a fresh split sample');
 if(!Array.isArray(reservedSamples)||reservedSamples.length<2)throw new Error('Fresh split requires --reserved for both the development and holdout samples');
 const ids=new Set(),texts=new Set();
 for(const r of reservedSamples){
  if(r?.split==='fresh')throw new Error('Reserved samples must be development or holdout samples');
  if(!Array.isArray(r?.queries)||!r.queries.length)throw new Error('Reserved sample has no queries');
  const own=new Set(r.queries.map(q=>q.id));
  if([...own].some(id=>ids.has(id)))throw new Error('Reserved samples must be distinct development and holdout samples');
  for(const q of r.queries){ids.add(q.id);texts.add(q.language+'\u0000'+normalizeQuery(q.query));}
 }
 const contaminated=freshSample.queries.filter(q=>ids.has(q.id)||texts.has(q.language+'\u0000'+normalizeQuery(q.query))).map(q=>q.id);
 if(contaminated.length)throw new Error('Split contamination with reserved samples: '+contaminated.slice(0,10).join(', '));
 return {reserved_samples_checked:reservedSamples.length,reserved_queries:ids.size};
}
