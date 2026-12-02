// Optional Workers AI fallbacks (AI binding). Both models are on the Workers
// Free plan and are cheap per call (bge-m3 about 1,075 neurons per million input
// tokens, m2m100 about 31,050), well inside the 10,000 free neurons a day.
// Every caller treats a failure as "fallback unavailable", never as a search error.
import {failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';

export const AI_RERANK_MODEL='@cf/baai/bge-m3';
export const AI_TRANSLATION_MODEL='@cf/meta/m2m100-1.2b';
const AI_TIMEOUT_MS=8000;
export const aiAvailable=env=>typeof env?.AI?.run==='function';

async function runModel(env,model,input){
 if(!aiAvailable(env))throw failure('AI_NOT_CONFIGURED','Workers AI is not bound (AI binding).');
 const signal=currentRun()?.signal;let timer,onAbort;
 const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(failure('AI_TIMEOUT','Workers AI did not answer in time.')),AI_TIMEOUT_MS);});
 const aborted=signal?new Promise((_,reject)=>{onAbort=()=>reject(signal.reason);if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true});}):null;
 try{return await Promise.race([env.AI.run(model,input),timeout,...(aborted?[aborted]:[])]);}
 catch(e){if(signal?.aborted)throw e;if(e?.code)throw e;throw Object.assign(failure('AI_FAILED','Workers AI request failed.'),{cause:e});}
 finally{clearTimeout(timer);if(onAbort)signal.removeEventListener('abort',onAbort);}
}

// Same result shape as jinaRerank: {model, results:[{index,relevance_score}]}.
export async function aiRerank(env,{query,documents,top_n}){
 const docs=(documents||[]).slice(0,16).map(d=>String(d).slice(0,1500));
 if(!docs.length)return {model:AI_RERANK_MODEL,results:[]};
 const out=await runModel(env,AI_RERANK_MODEL,{query:String(query).slice(0,500),contexts:docs.map(text=>({text})),truncate_inputs:true});
 const rows=Array.isArray(out?.response)?out.response:Array.isArray(out)?out:null;
 if(!rows)throw failure('AI_INVALID_RESPONSE','Workers AI returned no ranking.');
 const results=rows.filter(r=>Number.isInteger(r?.id)&&r.id>=0&&r.id<docs.length&&Number.isFinite(r?.score)).map(r=>({index:r.id,relevance_score:r.score})).sort((a,b)=>b.relevance_score-a.relevance_score).slice(0,top_n||docs.length);
 if(!results.length)throw failure('AI_INVALID_RESPONSE','Workers AI returned no usable scores.');
 return {model:AI_RERANK_MODEL,results};
}

export async function aiTranslate(env,{text,source_lang,target_lang}){
 const out=await runModel(env,AI_TRANSLATION_MODEL,{text:String(text).slice(0,500),source_lang,target_lang});
 const translated=typeof out?.translated_text==='string'?out.translated_text.trim():'';
 if(!translated)throw failure('AI_INVALID_RESPONSE','Workers AI returned no translation.');
 return translated.slice(0,500);
}

// Script-based guess of the query language for ar/en/fr expansion. French and
// English share a script, so callers should pass language when they know it.
export function guessQueryLanguage(query,declared){
 const d=String(declared||'').toLowerCase();
 if(['ar','en','fr'].includes(d))return d;
 if(/[\u0600-\u06ff]/.test(query))return 'ar';
 if(/[àâæçéèêëîïôœùûüÿ]|\b(?:le|la|les|des|du|une|est|pour|avec|dans|sur)\b/i.test(query))return 'fr';
 return 'en';
}
