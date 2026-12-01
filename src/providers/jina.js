import {httpText,publicUrl,failure} from '../core/http.js';

async function jinaRequest(origin,path,key,fetcher,options={}) {
 const headers={Accept:'application/json','X-Timeout':'10','X-Retain-Images':'none'};
 if(key)headers.Authorization='Bearer '+key;
 let res;
 try {res=await httpText(origin+path,{fetcher,pinnedOrigin:origin,timeoutMs:15000,maxBytes:1500000,...options,headers:{...headers,...options.headers}});}
 catch(e){if(['QUOTA_EXHAUSTED','PROVIDER_COOLDOWN','BUSY','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','SERVICE_DISABLED'].includes(e?.code))throw e;throw failure('JINA_UNAVAILABLE','Jina request failed.');}
 if(res.status===401||res.status===403)throw failure('JINA_AUTH_FAILED','Jina authentication or access failed.');
 if(res.status===402)throw Object.assign(failure('JINA_CREDITS_EXHAUSTED','Jina token allowance exhausted.'),{status:402});
 if(res.status===429)throw Object.assign(failure('JINA_RATE_LIMITED','Jina rate limit reached.'),{status:429,retryAfter:res.headers?.get('retry-after')||undefined});
 if(!res.ok)throw failure('JINA_UNAVAILABLE','Jina returned an unsuccessful response.');
 try{const parsed=JSON.parse(res.text);if(parsed.code!==200||parsed.data==null)throw Error();return parsed.data;}catch{throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid response.');}
}
function item(data,maxChars){
 if(!data||typeof data.content!=='string')throw failure('JINA_INVALID_RESPONSE','Jina returned no text.');
 const date=data.publishedTime||data.published_date||data.publishedDate;
 return {url:publicUrl(data.url),title:String(data.title||'').slice(0,500),content:data.content.slice(0,maxChars),truncated:!!(data.truncated||data.source_truncated)||data.content.length>maxChars,...(typeof date==='string'?{published_date:date.slice(0,80)}:{})};
}
// OCR/page semantics follow the official Jina MCP read adapter:
// https://github.com/jina-ai/MCP/blob/main/src/utils/read.ts
// A requested page is not evidence that the provider returned that page.
export function readerPageScope(data,{ocr=false,page}={}){
 const requested=ocr?(page??1):null;
 const candidates=[data?.page,data?.page_number,data?.pageNumber,data?.metadata?.page]
  .filter(v=>Number.isInteger(v)&&v>=1&&v<=10000);
 const reported=[...new Set(candidates)];
 const confirmed=ocr&&reported.length===1&&reported[0]===requested;
 return {ocr:!!ocr,requested_page:requested,page_number:confirmed?reported[0]:null,
  page_citation_status:!ocr?'not_requested':reported.length&&(!confirmed)?'conflicting':confirmed?'provider_reported':'unverified',
  ...(ocr?{document_complete:false,extraction_scope:confirmed?'provider_reported_single_page':'requested_single_page_unverified'}:{})};
}
export function validateReaderPage({ocr=false,page}={}){
 if(page!==undefined&&(!ocr||!Number.isInteger(page)||page<1||page>10000))
  throw failure('INVALID_ARGUMENT','page must be an integer from 1 to 10000 and requires ocr=true.');
}
export async function jinaRead(env,{url,max_chars=10000,token_budget,engine,respond_with,target_selector,ocr=false,page},fetcher=globalThis.fetch){
 const target=publicUrl(url);validateReaderPage({ocr,page});
 if(ocr&&respond_with&&respond_with!=='markdown')throw failure('INVALID_ARGUMENT','OCR returns Markdown; omit respond_with or select markdown.');
 // Use the owner's key when configured; anonymous mode remains available without a key.
 const data=await jinaRequest('https://r.jina.ai','/',env.JINA_API_KEY,fetcher,{method:'POST',timeoutMs:ocr?35000:15000,headers:{'Content-Type':'application/json',...(ocr?{'X-Timeout':'30'}:{}),...(token_budget?{'X-Token-Budget':String(token_budget)}:{}),...(engine?{'X-Engine':engine}:{}),...(ocr?{'X-Respond-With':'jina-ocr-v1','X-Page':String(page??1)}:respond_with?{'X-Respond-With':respond_with}:{}),...(target_selector?{'X-Target-Selector':target_selector}:{})},body:JSON.stringify({url:target})});
 const parsed=item(data,Math.min(max_chars,12000)),scope=readerPageScope(data,{ocr,page});
 return {provider:'jina-reader',...parsed,...scope,...(!ocr&&/\.pdf(?:$|[?#])/i.test(target)?{document_complete:false,extraction_scope:'document_text_extent_unknown'}:{})};
}
export async function jinaSearch(env,{query,limit=5,max_chars_per_result=2000,country,language,time_range},fetcher=globalThis.fetch){
 if(!env.JINA_API_KEY)throw failure('JINA_KEY_REQUIRED','Configure the JINA_API_KEY Worker secret to enable Jina search.');
 const params=new URLSearchParams({num:String(Math.min(limit,5))});
 if(country)params.set('gl',country.toLowerCase());
 if(language)params.set('hl',language.toLowerCase());
 if(time_range)params.set('tbs','qdr:'+{day:'d',week:'w',month:'m',year:'y'}[time_range]);
 const data=await jinaRequest('https://s.jina.ai','/'+encodeURIComponent(query)+'?'+params,env.JINA_API_KEY,fetcher);
 if(!Array.isArray(data))throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid result list.');
 const results=[],seen=new Set();
 for(const entry of data){try{const result=item(entry,Math.min(max_chars_per_result,3000));if(!seen.has(result.url)){seen.add(result.url);results.push(result);}}catch{}if(results.length>=Math.min(limit,5))break;}
 return {provider:'jina-search',query,results};
}

export const RERANK_MODELS=Object.freeze(['jina-reranker-v3.5','jina-reranker-v2-base-multilingual']);
export const DEFAULT_RERANK_MODEL='jina-reranker-v2-base-multilingual';
export async function jinaRerank(env,{query,documents,top_n=documents.length,model=env.JINA_RERANK_MODEL||DEFAULT_RERANK_MODEL},fetcher=globalThis.fetch){
 if(!env.JINA_API_KEY)throw failure('JINA_KEY_REQUIRED','Configure the JINA_API_KEY Worker secret.');
 if(!RERANK_MODELS.includes(model))throw failure('INVALID_RERANK_MODEL','Unsupported reranking model.');
 let res;try{res=await httpText('https://api.jina.ai/v1/rerank',{fetcher,pinnedOrigin:'https://api.jina.ai',timeoutMs:15000,maxBytes:200000,method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json',Authorization:'Bearer '+env.JINA_API_KEY},body:JSON.stringify({model,query,documents,top_n:Math.min(top_n,documents.length),return_documents:false})});}catch(e){if(['PROVIDER_COOLDOWN','BUSY','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','SERVICE_DISABLED'].includes(e?.code))throw e;throw failure('JINA_UNAVAILABLE','Jina rerank request failed.');}
 if(res.status===401||res.status===403)throw failure('JINA_AUTH_FAILED','Jina authentication or access failed.');
 if(res.status===402)throw Object.assign(failure('JINA_CREDITS_EXHAUSTED','Jina token allowance exhausted.'),{status:402});
 if(res.status===429)throw Object.assign(failure('JINA_RATE_LIMITED','Jina rate limit reached.'),{status:429,retryAfter:res.headers?.get('retry-after')||undefined});
 if(!res.ok)throw Object.assign(failure('JINA_UNAVAILABLE','Jina rerank request failed.'),{status:res.status});
 let parsed;try{parsed=JSON.parse(res.text);}catch{throw failure('JINA_INVALID_RESPONSE','Jina rerank returned invalid JSON.');}
 if(!Array.isArray(parsed?.results))throw failure('JINA_INVALID_RESPONSE','Jina rerank results missing.');
 const seen=new Set(),results=[];
 for(const entry of parsed.results)if(entry&&Number.isInteger(entry.index)&&entry.index>=0&&entry.index<documents.length&&Number.isFinite(entry.relevance_score)&&!seen.has(entry.index)){seen.add(entry.index);results.push({index:entry.index,relevance_score:entry.relevance_score});}
 if(!results.length)throw failure('JINA_INVALID_RESPONSE','No valid Jina rerank results.');
 return {provider:'jina-rerank',model,results:results.sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index).slice(0,Math.min(top_n,documents.length))};
}
