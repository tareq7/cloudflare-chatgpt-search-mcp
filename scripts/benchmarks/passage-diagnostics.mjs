// Sorts the SciFact passage failures of verify_passages into categories
// (docs/passage-selection.md): pairs with no passage at all (NP1-NP5) and pairs
// whose top passage lacks a whole evidence sentence (M1-M6), first rule wins,
// plus overlapping flags. Output lists pair IDs and counts only, never text.
//   node passage-diagnostics.mjs sample.json out.json
import {readFileSync,writeFileSync} from 'node:fs';
import {selectPassages,queryTerms,evidenceTokens} from '../../src/research/passages.js';
import {buildPage,selectionScores,evaluatePassages} from './passages.mjs';

const WINDOW=900,STEP=600,TOP=3;
// Candidate K1 word list and K2 fold (docs/passage-selection.md), local until
// the selection code exports them.
export const FUNCTION_WORDS=new Set('about above after again against all also am among an any as at be because been before being below between both but by can could did do does doing during each either had has have having he her here hers him his if in is it its itself may might more most much must my neither no nor not of off on once only onto or other our ours out over own per same shall she should so some such than their theirs them then there these they those through to too toward towards under until up upon us very via we whether while who whom whose will within without would yet you your yours'.split(' '));
export const foldPlural=t=>{
 if(!/^[a-z]{5,}$/.test(t))return t;
 if(t.endsWith('ies'))return t.slice(0,-3)+'y';
 return t.endsWith('s')&&!/(ss|us|is)$/.test(t)?t.slice(0,-1):t;
};
export const NO_PASSAGE_CATEGORIES=Object.freeze({NP1:'split_across_windows',NP2:'morphological_variant',NP3:'function_words_inflate_threshold',NP4:'threshold_one_short',NP5:'too_few_shared_terms'});
export const MISS_CATEGORIES=Object.freeze({M1:'evidence_cut_at_boundary',M2:'no_window_holds_evidence',M3:'evidence_window_below_minimum',M4:'outscored_by_distractor',M5:'outscored_within_abstract',M6:'tie_lost_by_position'});
export const FLAGS=Object.freeze(['evidence_paraphrase','folding_adds_terms','function_words_decide','evidence_terms_rarer']);

// Same threshold as selectPassages.
const minimumFor=n=>n?Math.min(n,Math.max(2,Math.ceil(n*0.4))):1;
const countIn=(terms,tokens)=>terms.reduce((n,t)=>n+Number(tokens.has(t)),0);
const holds=(w,s)=>w.start<=s.start&&w.end>=s.end;

export function categorise(pair,variant){
 const page=buildPage(pair,variant),content=page.content;
 const {passages,query_term_count,minimum_matching_terms}=selectPassages(content,pair.claim,{max_passages:TOP});
 const scores=selectionScores(page.rationale,passages);
 const q=queryTerms(pair.claim),min=minimumFor(q.length);
 if(query_term_count!==q.length||minimum_matching_terms!==min)throw new Error('Threshold differs from selectPassages for '+pair.id);
 const fq=[...new Set(q.map(foldPlural))],fmin=minimumFor(fq.length);
 const contentOnly=q.filter(t=>!FUNCTION_WORDS.has(t)),cq=contentOnly.length?contentOnly:q,cmin=minimumFor(cq.length);
 const windows=[];
 for(let start=0;start<content.length;start+=STEP){
  const end=Math.min(content.length,start+WINDOW),tokens=new Set(evidenceTokens(content.slice(start,end)));
  windows.push({start,end,tokens,folded:new Set([...tokens].map(foldPlural)),count:countIn(q,tokens)});
 }
 const pageTokens=new Set(evidenceTokens(content)),pageFolded=new Set([...pageTokens].map(foldPlural));
 // Evidence window: the grid window with the most terms that holds a whole rationale sentence.
 const evidence=windows.filter(w=>page.rationale.some(s=>holds(w,s))).reduce((best,w)=>!best||w.count>best.count?w:best,null);
 const top=passages[0]&&windows.find(w=>w.start===passages[0].start);
 if(passages[0]&&(!top||top.count!==passages[0].matched_terms))throw new Error('Top passage is not a grid window for '+pair.id);
 // Within-page IDF over all generated windows, as in candidate K3.
 const df=t=>windows.reduce((n,w)=>n+Number(w.tokens.has(t)),0),weightOf=w=>q.filter(t=>w.tokens.has(t)).reduce((s,t)=>s+Math.log(1+windows.length/df(t)),0);
 const out={id:pair.id,variant,category:null,q_length:q.length,minimum:min,page_terms:countIn(q,pageTokens),best_window_terms:Math.max(0,...windows.map(w=>w.count)),evidence_window_terms:evidence?.count??null,top_terms:top?.count??null,no_passage:scores.no_passage,hit_at_1:scores.hit_at_1,hit_at_3:scores.hit_at_3};
 if(!passages.length){
  if(out.page_terms>=min)out.category='NP1';
  else if(countIn(fq,pageFolded)>=fmin)out.category='NP2';
  else if(countIn(cq,pageTokens)>=cmin)out.category='NP3';
  else if(out.best_window_terms===min-1&&min-1>=2)out.category='NP4';
  else out.category='NP5';
 }else if(!scores.hit_at_1){
  const p=passages[0],inGold=p.start>=page.gold.start&&p.start<page.gold.end;
  if(page.rationale.some(s=>s.start<p.end&&s.end>p.start&&!holds(p,s)))out.category='M1';
  else if(!evidence)out.category='M2';
  else if(evidence.count<min)out.category='M3';
  else if(variant==='long'&&!inGold&&top.count>evidence.count)out.category='M4';
  else if(inGold&&top.count>evidence.count)out.category='M5';
  else if(top.count===evidence.count&&top.start<evidence.start){out.category='M6';out.location=inGold?'gold_abstract':'distractor';}
  else throw new Error('Uncategorised miss '+pair.id+' '+variant);
 }
 const miss=out.category?.startsWith('M');
 out.flags={
  evidence_paraphrase:page.rationale.every(s=>countIn(q,new Set(evidenceTokens(content.slice(s.start,s.end))))<2),
  folding_adds_terms:!!evidence&&countIn(fq,evidence.folded)>evidence.count,
  function_words_decide:!!(miss&&evidence)&&top.count>evidence.count&&countIn(cq,top.tokens)<=countIn(cq,evidence.tokens),
  evidence_terms_rarer:!!(miss&&evidence)&&weightOf(evidence)>weightOf(top),
 };
 return out;
}

export async function diagnose(sample){
 if(sample?.benchmark!=='scifact-passages'||!Array.isArray(sample.pairs))throw new Error('Not a SciFact passage sample');
 const variants={};
 for(const variant of ['single','long']){
  const rows=sample.pairs.map(pair=>categorise(pair,variant));
  const ids=pred=>rows.filter(pred).map(r=>r.id);
  const categories={};
  for(const [code,name] of Object.entries({...NO_PASSAGE_CATEGORIES,...MISS_CATEGORIES})){
   const members=rows.filter(r=>r.category===code);
   categories[code]={name,count:members.length,recovered_in_top_3:members.filter(r=>r.hit_at_3).length,ids:members.map(r=>r.id)};
   if(code==='M6')categories[code].by_location={gold_abstract:members.filter(r=>r.location==='gold_abstract').length,distractor:members.filter(r=>r.location==='distractor').length};
  }
  const flags={};
  for(const group of ['no_passage','miss']){
   const members=rows.filter(r=>r.category?.startsWith(group==='no_passage'?'NP':'M'));
   flags[group]=Object.fromEntries(FLAGS.map(f=>[f,{count:members.filter(r=>r.flags[f]).length,ids:members.filter(r=>r.flags[f]).map(r=>r.id)}]));
  }
  const distribution={};
  for(const r of rows.filter(r=>r.no_passage)){const key='q='+r.q_length+' min='+r.minimum;distribution[key]=(distribution[key]||0)+1;}
  const misses=rows.filter(r=>r.category?.startsWith('M'));
  variants[variant]={pairs:rows.length,no_passage:ids(r=>r.no_passage).length,hit_at_1:ids(r=>r.hit_at_1).length,top1_misses:misses.length,top1_misses_recovered_in_top_3:misses.filter(r=>r.hit_at_3).length,categories,flags,no_passage_by_query_length:Object.fromEntries(Object.entries(distribution).sort(([a],[b])=>a.localeCompare(b,'en',{numeric:true}))),rows:rows.map(({flags:f,...r})=>({...r,flags:FLAGS.filter(k=>f[k])}))};
 }
 // The categorisation must describe exactly what the benchmark scored.
 const report=await evaluatePassages(sample);
 for(const variant of ['single','long'])for(const metric of ['no_passage','hit_at_1']){
  const expected=Object.entries(report.per_query[variant][metric]).filter(([,v])=>v).map(([id])=>id).sort();
  const actual=variants[variant].rows.filter(r=>r[metric]).map(r=>r.id).sort();
  if(expected.join()!==actual.join())throw new Error('Diagnostics disagree with the benchmark on '+variant+' '+metric+': '+actual.length+' vs '+expected.length);
 }
 return {schema:1,benchmark:'scifact-passage-diagnostics',split:sample.split,pair_count:sample.pairs.length,window:{characters:WINDOW,step:STEP,top:TOP},variants};
}

if(process.argv[1]?.endsWith('passage-diagnostics.mjs')){
 const [input,output]=process.argv.slice(2);
 if(!input||!output)throw new Error('Usage: passage-diagnostics.mjs sample.json out.json');
 const result=await diagnose(JSON.parse(readFileSync(input,'utf8')));
 for(const [variant,v] of Object.entries(result.variants)){
  console.log(variant+': '+v.pairs+' pairs, no passage '+v.no_passage+', hit@1 '+v.hit_at_1+', top-1 misses '+v.top1_misses+' ('+v.top1_misses_recovered_in_top_3+' recovered in top 3)');
  for(const [code,c] of Object.entries(v.categories))if(c.count)console.log('  '+code+' '+c.name+': '+c.count+' (top 3 recovers '+c.recovered_in_top_3+')'+(c.by_location?' gold abstract '+c.by_location.gold_abstract+', distractor '+c.by_location.distractor:''));
  for(const [group,f] of Object.entries(v.flags))console.log('  flags among '+group+': '+FLAGS.map(k=>k+' '+f[k].count).join(', '));
  console.log('  no passage by query length: '+Object.entries(v.no_passage_by_query_length).map(([k,n])=>k+': '+n).join('; '));
 }
 writeFileSync(output,JSON.stringify(result,null,1)+'\n');
}
