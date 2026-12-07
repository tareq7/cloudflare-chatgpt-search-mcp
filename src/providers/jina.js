import {safeCitedUrl} from '../core/source-url.js';
import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun,abortError,isCancellation} from '../core/deadline.js';

// Admission, capacity and budget signals must reach the coordinator and telemetry unchanged.
// RESPONSE_TOO_LARGE and INVALID_RESPONSE mean the upstream answered; they are not unavailability.
const PASS_THROUGH_CODES=['RESPONSE_TOO_LARGE','INVALID_RESPONSE','QUOTA_EXHAUSTED','PROVIDER_COOLDOWN','PROVIDER_RECOVERING','BUSY','DEADLINE_EXCEEDED','CANCELLED','BUDGET_EXHAUSTED','SERVICE_DISABLED'];
// A transport failure keeps its admission/budget code; any abort (whatever reason the caller
// used) is normalized to CANCELLED or DEADLINE_EXCEEDED instead of becoming JINA_UNAVAILABLE.
function requestFailure(e,message){
 if(PASS_THROUGH_CODES.includes(e?.code))return e;
 const run=currentRun();
 if(isCancellation(e)||run?.signal.aborted)return abortError(run?.signal.aborted?run.signal.reason:e);
 return failure('JINA_UNAVAILABLE',message);
}
// Every non-2xx answer keeps its HTTP status, so telemetry can tell 5xx outages (unavailable) from other failures.
function httpFailure(res,unavailable){
 if(res.status===401||res.status===403)return Object.assign(failure('JINA_AUTH_FAILED','Jina authentication or access failed.'),{status:res.status});
 if(res.status===402)return Object.assign(failure('JINA_CREDITS_EXHAUSTED','Jina token allowance exhausted.'),{status:402});
 if(res.status===429)return Object.assign(failure('JINA_RATE_LIMITED','Jina rate limit reached.'),{status:429,retryAfter:res.headers?.get('retry-after')||undefined});
 return Object.assign(failure('JINA_UNAVAILABLE',unavailable),{status:res.status});
}
async function jinaRequest(origin,path,key,fetcher,options={}) {
 const headers={Accept:'application/json','X-Timeout':'10','X-Retain-Images':'none'};
 if(key)headers.Authorization='Bearer '+key;
 let res;
 try {res=await httpText(origin+path,{fetcher,pinnedOrigin:origin,timeoutMs:15000,maxBytes:1500000,...options,headers:{...headers,...options.headers}});}
 catch(e){throw requestFailure(e,'Jina request failed.');}
 if(!res.ok)throw httpFailure(res,'Jina returned an unsuccessful response.');
 try{const parsed=JSON.parse(res.text);if(parsed.code!==200||parsed.data==null)throw Error();return parsed.data;}catch{throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid response.');}
}
function item(data,maxChars){
 if(!data||typeof data.content!=='string')throw failure('JINA_INVALID_RESPONSE','Jina returned no text.');
 const date=data.publishedTime||data.published_date||data.publishedDate;
 const url=publicUrl(data.url),cited=safeCitedUrl(data.url);
 return {url,...(cited!==url?{original_urls:[cited]}:{}),title:String(data.title||'').slice(0,500),content:data.content.slice(0,maxChars),truncated:data.content.length>maxChars,...(typeof date==='string'?{published_date:date.slice(0,80)}:{})};
}
export async function jinaRead(env,{url,max_chars=10000,token_budget,engine,respond_with,target_selector},fetcher=globalThis.fetch){
 const target=publicUrl(url);
 // Use the owner's key when configured; anonymous mode remains available without a key.
 const data=await jinaRequest('https://r.jina.ai','/',env.JINA_API_KEY,fetcher,{method:'POST',headers:{'Content-Type':'application/json',...(token_budget?{'X-Token-Budget':String(token_budget)}:{}),...(engine?{'X-Engine':engine}:{}),...(respond_with?{'X-Respond-With':respond_with}:{}),...(target_selector?{'X-Target-Selector':target_selector}:{})},body:JSON.stringify({url:target})});
 return {provider:'jina-reader',...item(data,Math.min(max_chars,12000))};
}
export async function jinaSearch(env,{query,limit=5,max_chars_per_result=2000,country,language,time_range},fetcher=globalThis.fetch){
 if(!env.JINA_API_KEY)throw failure('JINA_KEY_REQUIRED','Configure the JINA_API_KEY Worker secret to enable Jina search.');
 const params=new URLSearchParams({num:String(Math.min(limit,5))});
 if(country)params.set('gl',country.toLowerCase());
 if(language)params.set('hl',language.toLowerCase());
 if(time_range)params.set('tbs','qdr:'+{day:'d',week:'w',month:'m',year:'y'}[time_range]);
 const data=await jinaRequest('https://s.jina.ai','/'+encodeURIComponent(query)+'?'+params,env.JINA_API_KEY,fetcher);
 if(!Array.isArray(data))throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid result list.');
 const results=[],seen=new Set();let failed=0;
 for(const entry of data){try{const result=item(entry,Math.min(max_chars_per_result,3000));if(!seen.has(result.url)){seen.add(result.url);results.push(result);}}catch{failed++;}if(results.length>=Math.min(limit,5))break;}
 if(!results.length&&failed)throw failure('JINA_INVALID_RESPONSE','Jina returned no valid search results.');
 return {provider:'jina-search',query,results};
}

export const RERANK_MODELS=Object.freeze(['jina-reranker-v3.5','jina-reranker-v2-base-multilingual']);
export const DEFAULT_RERANK_MODEL='jina-reranker-v2-base-multilingual';
export async function jinaRerank(env,{query,documents,top_n=documents.length,model=env.JINA_RERANK_MODEL||DEFAULT_RERANK_MODEL},fetcher=globalThis.fetch){
 if(!env.JINA_API_KEY)throw failure('JINA_KEY_REQUIRED','Configure the JINA_API_KEY Worker secret.');
 if(!RERANK_MODELS.includes(model))throw failure('INVALID_RERANK_MODEL','Unsupported reranking model.');
 let res;try{res=await httpText('https://api.jina.ai/v1/rerank',{fetcher,pinnedOrigin:'https://api.jina.ai',timeoutMs:15000,maxBytes:200000,method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json',Authorization:'Bearer '+env.JINA_API_KEY},body:JSON.stringify({model,query,documents,top_n:Math.min(top_n,documents.length),return_documents:false})});}catch(e){throw requestFailure(e,'Jina rerank request failed.');}
 if(!res.ok)throw httpFailure(res,'Jina rerank request failed.');
 let parsed;try{parsed=JSON.parse(res.text);}catch{throw failure('JINA_INVALID_RESPONSE','Jina rerank returned invalid JSON.');}
 if(!Array.isArray(parsed?.results))throw failure('JINA_INVALID_RESPONSE','Jina rerank results missing.');
 const seen=new Set(),results=[];
 for(const entry of parsed.results)if(entry&&Number.isInteger(entry.index)&&entry.index>=0&&entry.index<documents.length&&Number.isFinite(entry.relevance_score)&&!seen.has(entry.index)){seen.add(entry.index);results.push({index:entry.index,relevance_score:entry.relevance_score});}
 if(!results.length)throw failure('JINA_INVALID_RESPONSE','No valid Jina rerank results.');
 return {provider:'jina-rerank',model,results:results.sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index).slice(0,Math.min(top_n,documents.length))};
}
