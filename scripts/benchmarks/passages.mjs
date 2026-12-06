// Scores verify_passages offline on SciFact rationale labels
// (sample from scripts/benchmarks/scifact_passages.py):
//  - passage selection: does the top passage (or the top 3) contain a sentence
//    annotators marked as evidence for the claim? On the abstract alone
//    ("single") and on a long page with five similar abstracts ("long").
//    Compared with reading from the top of the page ("lead").
//  - quote checks: an evidence sentence must be found when quoted exactly or
//    with case, spacing and typographic differences; a sentence from another
//    document or with one digit changed must not be.
//   node passages.mjs sample.json report.json [--baseline baseline.json | --write-baseline baseline.json]
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairedBootstrap,pairedDifference,compareWithBaseline,formatComparison,round,withoutNetwork} from '../lib/paired-stats.mjs';
import {quoteNorm} from '../../src/core/quote-normalization.js';

const WINDOW=900,STEP=600,TOP=3;
export const PASSAGE_METRICS=Object.freeze([{name:'hit_at_1'},{name:'hit_at_3'},{name:'coverage_at_3'},{name:'no_passage',higherIsBetter:false}]);
// Several evidence documents of one claim are not independent: resample claims.
export const claimOf=id=>String(id).split(':')[0];
export const QUOTE_PROBES=Object.freeze({exact:true,case_and_spacing:true,typographic:true,other_document:false,altered_number:false});

// The page text, the character span of every sentence of the claim's abstract,
// and the span of the whole gold abstract (title through its last sentence).
export function buildPage(pair,variant){
 const docs=variant==='single'?[pair.gold]:[...pair.distractors.slice(0,pair.gold_position),pair.gold,...pair.distractors.slice(pair.gold_position)];
 let content='',spans=[],gold=null;
 docs.forEach((doc,i)=>{
  if(i)content+='\n\n';
  const start=content.length;
  content+=doc.title+'\n';
  doc.sentences.forEach((sentence,j)=>{
   if(j)content+=' ';
   if(doc===pair.gold)spans.push({start:content.length,end:content.length+sentence.length,rationale:pair.gold.rationale.includes(j)});
   content+=sentence;
  });
  if(doc===pair.gold)gold={start,end:content.length};
 });
 return {content,title:docs[0].title,rationale:spans.filter(s=>s.rationale),docIds:docs.map(d=>d.doc_id),gold};
}
// A sentence counts as found only when the chosen passages contain all of it.
const covered=(sentence,windows)=>{
 for(let at=sentence.start;at<sentence.end;at++)if(!windows.some(w=>at>=w.start&&at<w.end))return false;
 return true;
};
export function selectionScores(rationale,windows){
 const top1=windows.slice(0,1),top3=windows.slice(0,TOP);
 return {hit_at_1:Number(rationale.some(s=>covered(s,top1))),hit_at_3:Number(rationale.some(s=>covered(s,top3))),coverage_at_3:rationale.filter(s=>covered(s,top3)).length/rationale.length,no_passage:Number(!windows.length)};
}
export const leadWindows=content=>Array.from({length:TOP},(_,i)=>({start:i*STEP,end:Math.min(content.length,i*STEP+WINDOW)})).filter(w=>w.start<content.length);

// Quote variants. Each must keep the same text under the documented
// normalization (src/core/quote-normalization.js), or change it on purpose.
export function quoteProbes(pair,page,others){
 const sentence=pair.gold.sentences[pair.gold.rationale[0]];
 const probes={exact:sentence};
 let n=0;
 probes.case_and_spacing=sentence.toUpperCase().replace(/ /g,()=>++n%4===0?' \n ':'  ');
 let m=0;
 probes.typographic=sentence.replace(/'/g,'\u2019').replace(/"/g,()=>m++%2?'\u201d':'\u201c').replace(/-/g,'\u2011').replace(/ /g,(s,i)=>i%3===0?'\u00a0':s);
 const normalized=quoteNorm(page.content);
 const foreign=others.find(o=>!page.docIds.includes(o.gold.doc_id)&&!normalized.includes(quoteNorm(o.gold.sentences[o.gold.rationale[0]])));
 if(foreign)probes.other_document=foreign.gold.sentences[foreign.gold.rationale[0]];
 const altered=sentence.replace(/\d/,d=>String((Number(d)+1)%10));
 if(altered!==sentence&&!normalized.includes(quoteNorm(altered)))probes.altered_number=altered;
 return probes;
}

// selection (optional): an internal selectPassages setting, for experiments.
export async function evaluatePassages(sample,{sampleSha256,selection}={}){
 const {verifyPassages}=await import('../../src/research/passages.js');
 if(sample?.benchmark!=='scifact-passages'||!['dev','holdout'].includes(sample.split)||!Array.isArray(sample.pairs)||!sample.pairs.length)throw new Error('Not a SciFact passage sample');
 return withoutNetwork(()=>score(sample,sampleSha256,verifyPassages,selection));
}
async function score(sample,sampleSha256,verifyPassages,setting){
 const offline={reader:async()=>{throw Object.assign(new Error('No reader in offline benchmarks.'),{code:'READER_UNAVAILABLE'});},...(setting?{selection:setting}:{})};
 const verify=(pair,variant,page,extra={})=>verifyPassages({}, {url:'https://benchmark.example.org/scifact/'+variant+'/'+encodeURIComponent(pair.id),query:pair.claim,max_passages:TOP,...extra},{...offline,direct:async url=>({url,title:page.title,content:page.content})});
 const perQuery={single:{},long:{},quotes:{}},rows=[];
 const ids=new Set();
 for(const [index,pair] of sample.pairs.entries()){
  if(ids.has(pair.id)||!pair.gold?.rationale?.length)throw new Error('Invalid pair '+pair.id);
  ids.add(pair.id);
  const row={id:pair.id};
  for(const variant of ['single','long']){
   const page=buildPage(pair,variant);
   const result=await verify(pair,variant,page);
   const fallback=result.passages.filter(p=>p.fallback_match);
   row[variant]={mcp:selectionScores(page.rationale,result.passages),lead:selectionScores(page.rationale,leadWindows(page.content)),passages:result.passages.length,strict_passages:result.passages.length-fallback.length,fallback_passages:fallback.length,fallback_passages_with_evidence:fallback.filter(p=>selectionScores(page.rationale,[p]).hit_at_1).length};
  }
  const page=buildPage(pair,'long');
  const others=[...sample.pairs.slice(index+1),...sample.pairs.slice(0,index)];
  row.quotes={};
  for(const [probe,text] of Object.entries(quoteProbes(pair,page,others))){
   const result=await verify(pair,'long',page,{quote:text});
   row.quotes[probe]=Number(result.quote_status==='present_in_extracted_text');
  }
  rows.push(row);
 }
 const mean=xs=>xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null;
 const selection={},mcpVsLead={},diagnostics={};
 for(const variant of ['single','long']){
  selection[variant]={mcp:{},lead:{}};mcpVsLead[variant]={};
  for(const {name} of PASSAGE_METRICS){
   for(const system of ['mcp','lead'])selection[variant][system][name]=mean(rows.map(r=>r[variant][system][name]));
   const c=pairedDifference(Object.fromEntries(rows.map(r=>[r.id,r[variant].mcp[name]])),Object.fromEntries(rows.map(r=>[r.id,r[variant].lead[name]])),{label:'passages:'+variant+':'+name+':mcp-vs-lead',clusterOf:claimOf});
   mcpVsLead[variant][name]={mean:c.mean,ci95:c.ci95};
   perQuery[variant][name]=Object.fromEntries(rows.map(r=>[r.id,r[variant].mcp[name]]));
  }
  // Relaxed fallback passages (fallback_match), reported apart from the scored metrics.
  const fallback=rows.filter(r=>r[variant].fallback_passages),passages=fallback.reduce((n,r)=>n+r[variant].fallback_passages,0);
  diagnostics[variant]={fallback_pairs:fallback.length,fallback_hit_at_1:mean(fallback.map(r=>r[variant].mcp.hit_at_1)),fallback_hit_at_3:mean(fallback.map(r=>r[variant].mcp.hit_at_3)),
   fallback_precision_ci95:fallback.length?pairedBootstrap(fallback.map(r=>r[variant].mcp.hit_at_3),{label:'passages:'+variant+':fallback_precision',clusters:fallback.map(r=>claimOf(r.id))}).ci95:null,
   fallback_passage_precision:passages?fallback.reduce((n,r)=>n+r[variant].fallback_passages_with_evidence,0)/passages:null,fallback_lead_hit_at_1:mean(fallback.map(r=>r[variant].lead.hit_at_1)),
   strict_no_passage:mean(rows.map(r=>Number(!r[variant].strict_passages)))};
 }
 const quotes={};
 for(const [probe,shouldMatch] of Object.entries(QUOTE_PROBES)){
  const applicable=rows.filter(r=>Object.hasOwn(r.quotes,probe));
  const metric=(shouldMatch?'found_':'false_match_')+probe;
  quotes[metric]={rate:mean(applicable.map(r=>r.quotes[probe])),n:applicable.length};
  perQuery.quotes[metric]=Object.fromEntries(applicable.map(r=>[r.id,r.quotes[probe]]));
 }
 return {schema:1,benchmark:'scifact-passages',split:sample.split,sample_sha256:sampleSha256,pair_count:rows.length,claim_count:new Set(rows.map(r=>claimOf(r.id))).size,window:{characters:WINDOW,step:STEP,top:TOP},dataset:sample.dataset,license:sample.license,source_sha256:sample.source_sha256,method:sample.sample_method,limitations:sample.limitations,selection,mcp_vs_lead:mcpVsLead,quotes,diagnostics,per_query:perQuery};
}
export const QUOTE_METRICS=Object.freeze(Object.entries(QUOTE_PROBES).map(([probe,shouldMatch])=>({name:(shouldMatch?'found_':'false_match_')+probe,higherIsBetter:shouldMatch})));
// Every group's metrics, as compareWithBaseline expects them: selection metrics
// exist for single/long, quote metrics for quotes.
export function passageMetricsFor(group){return group==='quotes'?QUOTE_METRICS:PASSAGE_METRICS;}

if(process.argv[1]?.endsWith('passages.mjs')){
 const argv=process.argv.slice(2),flag=name=>{const i=argv.indexOf(name);if(i<0)return undefined;const v=argv[i+1];if(!v)throw new Error(name+' requires a path');argv.splice(i,2);return v;};
 const baselinePath=flag('--baseline'),writePath=flag('--write-baseline');
 const [input,output]=argv;
 if(!input||!output||(baselinePath&&writePath))throw new Error('Usage: passages.mjs sample.json report.json [--baseline baseline.json | --write-baseline baseline.json]');
 const bytes=readFileSync(input);
 const report=await evaluatePassages(JSON.parse(bytes),{sampleSha256:createHash('sha256').update(bytes).digest('hex')});
 for(const variant of ['single','long'])console.log(variant+': top passage has evidence '+round(report.selection[variant].mcp.hit_at_1)+' (reading from the top '+round(report.selection[variant].lead.hit_at_1)+'), top 3 '+round(report.selection[variant].mcp.hit_at_3)+' (lead '+round(report.selection[variant].lead.hit_at_3)+'), no passage '+round(report.selection[variant].mcp.no_passage));
 for(const [metric,v] of Object.entries(report.quotes))console.log(metric+': '+round(v.rate)+' of '+v.n);
 writeFileSync(output,JSON.stringify(report,null,1)+'\n');
 if(writePath){writeFileSync(writePath,JSON.stringify(report,null,1)+'\n');console.log('Wrote baseline '+writePath);}
 if(baselinePath){
  const baseline=JSON.parse(readFileSync(baselinePath,'utf8'));
  const rows=[];
  for(const group of ['single','long','quotes'])rows.push(...compareWithBaseline({...report,per_query:{[group]:report.per_query[group]}},{...baseline,per_query:{[group]:baseline.per_query[group]}},passageMetricsFor(group),{clusterOf:claimOf}).rows);
  console.log(formatComparison(rows));
  const regressions=rows.filter(r=>r.regression);
  if(regressions.length){console.error('Passage benchmark regression: '+regressions.map(r=>r.group+' '+r.metric).join(', '));process.exitCode=1;}
 }
}
