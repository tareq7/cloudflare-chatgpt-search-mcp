import {injectionIndicators} from '../core/untrusted-evidence.js';

// Query/angles are trusted caller inputs. Source excerpts stay data and never
// supply aspects, queries or instructions to the planner.
export const SEMANTIC_THRESHOLD=0.65;
export function semanticAspects(query,angles=[]){
 const rows=[String(query||'').trim(),...angles.map(a=>typeof a==='string'?a:a?.query)];
 return [...new Set(rows.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim().slice(0,500)))].slice(0,4);
}
export function semanticDocuments(state){
 const rows=[];
 for(const source of state.sources||[]){
  if(!source.checked||source.error||source.title_flags?.length||source.verification?.source_flags?.length)continue;
  for(const passage of source.verification?.passages||[]){
   const text=passage.untrusted_excerpt;
   if(passage.quarantined||typeof text!=='string'||!text.trim()||injectionIndicators(text).length)continue;
   rows.push({source_url:source.url,text:text.slice(0,1500),hash:source.verification.extraction_sha256||null});
  }
 }
 // The production reranker accepts at most sixteen documents. Balance the
 // bounded pool by source instead of taking all passages from early hosts.
 const bySource=new Map();
 for(const row of rows){if(!bySource.has(row.source_url))bySource.set(row.source_url,[]);bySource.get(row.source_url).push(row);}
 const out=[];
 for(let round=0;round<2;round++)for(const pool of bySource.values())if(pool[round]&&out.length<16)out.push(pool[round]);
 return out;
}
export async function evaluateSemanticGaps(state,rank){
 const aspects=state.semantic_aspects||semanticAspects(state.query);
 const docs=semanticDocuments(state),checked_sources=state.sources.filter(s=>s.checked).length;
 const base={method:'jina_listwise_relevance',model:'jina-reranker-v3.5',threshold:SEMANTIC_THRESHOLD,threshold_is_heuristic:true,not_entailment_verification:true,checked_sources,candidate_passages:docs.length};
 if(!docs.length)return {...base,status:'unknown',reason:'no_usable_passages',aspects:aspects.map(query=>({query,status:'unknown',evidence:[]})),supported_source_urls:[]};
 const output=[];
 for(const query of aspects){
  try{
   const ranking=await rank({query,documents:docs.map(d=>d.text),top_n:docs.length,model:'jina-reranker-v3.5'});
   const seen=new Set(),scores=[];
   for(const row of ranking?.results||[]){
    if(!Number.isInteger(row.index)||row.index<0||row.index>=docs.length||seen.has(row.index)||!Number.isFinite(row.relevance_score)||row.relevance_score<0||row.relevance_score>1)throw Object.assign(new Error('Invalid semantic ranks'),{code:'INVALID_SEMANTIC_RANKS'});
    seen.add(row.index);scores.push(row);
   }
   // Missing ranks are unknown, never evidence that omitted passages fail.
   if(scores.length!==docs.length||ranking.model!=='jina-reranker-v3.5')throw Object.assign(new Error('Incomplete semantic ranks'),{code:'INVALID_SEMANTIC_RANKS'});
   const evidence=scores.filter(r=>r.relevance_score>=SEMANTIC_THRESHOLD).map(r=>({source_url:docs[r.index].source_url,passage_index:r.index,score:r.relevance_score})).sort((a,b)=>b.score-a.score);
   output.push({query,status:evidence.length?'covered_candidate':'uncovered',best_score:Math.max(...scores.map(r=>r.relevance_score)),evidence});
  }catch(error){
   if(['BUSY','ADMISSION_TIMEOUT','ADMISSION_RETRY','QUEUE_FULL','RESERVATION_EXISTS'].includes(error?.code))throw error;
   output.push({query,status:'unknown',reason:String(error?.code||'SEMANTIC_EVALUATION_FAILED').slice(0,80),evidence:[]});
  }
 }
 return {...base,status:output.every(a=>a.status==='covered_candidate')?'covered_candidate':output.some(a=>a.status==='unknown')?'unknown':'uncovered',aspects:output,supported_source_urls:[...new Set(output.flatMap(a=>a.evidence.map(e=>e.source_url)))]};
}
