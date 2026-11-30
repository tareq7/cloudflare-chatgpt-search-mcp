// Standard graded-ranking metrics over explicit query-result judgments.
// Duplicate URLs consume a rank but earn no additional gain.
export function scoreRanking(ranking,judgments,k=10){
 if(!Number.isInteger(k)||k<1)throw new Error('k must be a positive integer');
 if(!Array.isArray(ranking))throw new Error('Ranking must be an array');
 for(const entry of ranking){
  const url=typeof entry==='string'?entry:entry?.url;
  if(typeof url!=='string'||!url.trim())throw new Error('Ranking entries require non-empty URL strings');
 }
 const grades=Object.values(judgments);
 if(!grades.length||grades.some(g=>!Number.isInteger(g)||g<0||g>3)||!grades.some(g=>g>0))throw new Error('Each query needs explicit integer grades 0..3 and a relevant judgment');
 const seen=new Set();let dcg=0,rr=0,relevant=0,judged=0;
 for(let i=0;i<Math.min(k,ranking.length);i++){
  const url=typeof ranking[i]==='string'?ranking[i]:ranking[i]?.url;
  if(typeof url!=='string')throw new Error('Ranking entries require URLs');
  const known=Object.hasOwn(judgments,url);if(known)judged++;
  const grade=seen.has(url)?0:known?judgments[url]:0;seen.add(url);
  dcg+=(2**grade-1)/Math.log2(i+2);
  if(grade>0){relevant++;if(!rr)rr=1/(i+1);}
 }
 const ideal=grades.sort((a,b)=>b-a).slice(0,k).reduce((sum,g,i)=>sum+(2**g-1)/Math.log2(i+2),0);
 return {ndcg_at_k:dcg/ideal,mrr_at_k:rr,precision_at_k:relevant/k,judged_coverage:ranking.length?judged/Math.min(k,ranking.length):0,returned:Math.min(k,ranking.length),judged,relevant};
}
export function summarize(rows){
 if(!rows.length)throw new Error('Benchmark requires at least one query');
 const metrics=['ndcg_at_k','mrr_at_k','precision_at_k','judged_coverage'];
 return Object.fromEntries(metrics.map(key=>[key,rows.reduce((sum,r)=>sum+r[key],0)/rows.length]));
}
export async function evaluateSuite(suite,ranker){
 if(!suite||typeof suite!=='object')throw new Error('Suite object required');
 const k=suite.k===undefined?10:suite.k;
 if(!Number.isInteger(k)||k<1)throw new Error('k must be a positive integer');
 if(!Array.isArray(suite.queries)||!suite.queries.length)throw new Error('Non-empty queries array required');
 const ids=new Set(),rows=[];
 for(const q of suite.queries){
  if(typeof q.id!=='string'||ids.has(q.id)||typeof q.query!=='string')throw new Error('Queries require unique IDs and query text');
  ids.add(q.id);
  const ranking=await ranker(q,k);
  if(!Array.isArray(ranking))throw new Error('Ranker must return an array');
  rows.push({id:q.id,language:q.language||'unspecified',...scoreRanking(ranking,q.judgments,k),ranking:ranking.map(r=>typeof r==='string'?r:r.url)});
 }
 const languages=[...new Set(rows.map(r=>r.language))];
 return {schema:1,dataset:suite.name||'unnamed',k,query_count:rows.length,judgment_origin:suite.judgment_origin||'unspecified',limitations:suite.limitations||[],metrics:summarize(rows),by_language:Object.fromEntries(languages.map(language=>[language,summarize(rows.filter(r=>r.language===language))])),queries:rows};
}
export function assertThresholds(report,thresholds){
 if(!thresholds||typeof thresholds!=='object'||Array.isArray(thresholds)||!Object.keys(thresholds).length)throw new Error('Check requires non-empty explicit thresholds');
 for(const [metric,min] of Object.entries(thresholds)){
  if(!Object.hasOwn(report.metrics,metric)||!Number.isFinite(min)||report.metrics[metric]+1e-12<min)throw new Error('Benchmark regression: '+metric+'='+report.metrics[metric]+'; required '+min);
 }
}
