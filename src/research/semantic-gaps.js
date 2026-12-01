import {injectionIndicators} from '../core/untrusted-evidence.js';

// Query/angles are trusted caller inputs. Source excerpts stay data and never
// supply aspects, queries or instructions to the planner.
export const SEMANTIC_THRESHOLD=0.5;
export function semanticAspects(query,angles=[]){
 const rows=[String(query||'').trim(),...angles.map(a=>typeof a==='string'?a:a?.query)];
 return [...new Set(rows.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim().slice(0,500)))].slice(0,5);
}
export function semanticDocuments(state){
 const bySource=new Map();
 for(const source of state.sources||[]){
  if(!source.checked||source.error||source.title_flags?.length||source.verification?.source_flags?.length)continue;
  for(const passage of source.verification?.passages||[]){
   const text=passage.untrusted_excerpt;
   if(passage.quarantined||typeof text!=='string'||!text.trim()||injectionIndicators(text).length)continue;
   if(!bySource.has(source.url))bySource.set(source.url,[]);
   const rows=bySource.get(source.url);
   if(rows.length<2)rows.push({source_url:source.url,text:text.slice(0,1500),hash:source.verification.extraction_sha256||null});
  }
 }
 // First take one passage per host, then other source URLs and second passages.
 // Sixteen checked sources contribute at most thirty-two passages. Each
 // inference batch reserves two of its sixteen slots for relevance references.
 const hosts=new Set(),first=[],remaining=[];
 for(const [url,rows] of bySource){
  let host;try{host=new URL(url).hostname.toLowerCase().replace(/^www\./,'');}catch{continue;}
  if(!hosts.has(host)){hosts.add(host);first.push(rows[0]);}else remaining.push(rows[0]);
 }
 return [...first,...remaining,...[...bySource.values()].flatMap(rows=>rows.slice(1))].slice(0,32);
}
async function evaluateBatch(query,docs,offset,rank){
 const documents=[...docs.map(d=>d.text),query,'No source evidence is available.'];
 const ranking=await rank({query,documents,top_n:documents.length,model:'jina-reranker-v3.5'});
 const seen=new Set(),scores=[];
 for(const row of ranking?.results||[]){
  if(!Number.isInteger(row.index)||row.index<0||row.index>=documents.length||seen.has(row.index)||!Number.isFinite(row.relevance_score))throw Object.assign(new Error('Invalid semantic ranks'),{code:'INVALID_SEMANTIC_RANKS'});
  seen.add(row.index);scores.push(row);
 }
 if(scores.length!==documents.length||ranking.model!=='jina-reranker-v3.5')throw Object.assign(new Error('Incomplete semantic ranks'),{code:'INVALID_SEMANTIC_RANKS'});
 const positive=scores.find(r=>r.index===docs.length).relevance_score,negative=scores.find(r=>r.index===docs.length+1).relevance_score,span=positive-negative;
 const reference_scores={original_query:positive,no_evidence:negative};
 if(!Number.isFinite(span)||span<0.1)return {status:'unknown',reason:'INSUFFICIENT_REFERENCE_SEPARATION',offset,candidates:docs.length,reference_scores,evidence:[]};
 const sourceScores=scores.filter(r=>r.index<docs.length);
 const evidence=sourceScores.filter(r=>(r.relevance_score-negative)/span>=SEMANTIC_THRESHOLD).map(r=>({source_url:docs[r.index].source_url,passage_index:offset+r.index,score:r.relevance_score,relative_relevance:(r.relevance_score-negative)/span}));
 return {status:'evaluated',offset,candidates:docs.length,reference_scores,best_score:Math.max(...sourceScores.map(r=>r.relevance_score)),evidence};
}
export async function evaluateSemanticGaps(state,rank){
 const aspects=state.semantic_aspects||semanticAspects(state.query);
 const docs=semanticDocuments(state),checked_sources=state.sources.filter(s=>s.checked).length;
 const base={method:'jina_listwise_contrastive_relevance',model:'jina-reranker-v3.5',threshold:SEMANTIC_THRESHOLD,threshold_is_heuristic:true,normalization:'relative_to_original_query_and_no_evidence_references',minimum_reference_separation:0.1,not_a_probability:true,not_entailment_verification:true,checked_sources,candidate_passages:docs.length,batch_source_limit:14};
 if(!docs.length)return {...base,status:'unknown',reason:'no_usable_passages',aspects:aspects.map(query=>({query,status:'unknown',evidence:[]})),supported_source_urls:[]};
 const output=[],chunks=[];
 for(let offset=0;offset<docs.length;offset+=14)chunks.push({offset,docs:docs.slice(offset,offset+14)});
 for(const query of aspects){
  const batches=[];
  // At most two rank calls run concurrently, matching the provider gate.
  // Await both outcomes even if one failed before advancing the persisted step.
  for(let start=0;start<chunks.length;start+=2){
   const pair=chunks.slice(start,start+2);
   const settled=await Promise.allSettled(pair.map(c=>evaluateBatch(query,c.docs,c.offset,rank)));
   const retryable=settled.find(r=>r.status==='rejected'&&['BUSY','ADMISSION_TIMEOUT','ADMISSION_RETRY','QUEUE_FULL','RESERVATION_EXISTS'].includes(r.reason?.code));
   if(retryable)throw retryable.reason;
   for(let i=0;i<settled.length;i++){
    const row=settled[i];
    batches.push(row.status==='fulfilled'?row.value:{status:'unknown',reason:String(row.reason?.code||'SEMANTIC_EVALUATION_FAILED').slice(0,80),offset:pair[i].offset,candidates:pair[i].docs.length,evidence:[]});
   }
  }
  const evidence=batches.flatMap(b=>b.evidence).sort((a,b)=>b.relative_relevance-a.relative_relevance||a.source_url.localeCompare(b.source_url));
  const unknown=batches.find(b=>b.status==='unknown');
  output.push({query,status:unknown?'unknown':evidence.length?'covered_candidate':'uncovered',...(unknown?{reason:unknown.reason}:{}),...(batches.some(b=>Number.isFinite(b.best_score))?{best_score:Math.max(...batches.filter(b=>Number.isFinite(b.best_score)).map(b=>b.best_score))}:{}),...(batches.length===1?{reference_scores:batches[0].reference_scores}:{}),reference_batches:batches.map(({evidence,...meta})=>meta),evidence});
 }
 return {...base,status:output.every(a=>a.status==='covered_candidate')?'covered_candidate':output.some(a=>a.status==='unknown')?'unknown':'uncovered',aspects:output,supported_source_urls:[...new Set(output.flatMap(a=>a.evidence.map(e=>e.source_url)))]};
}
