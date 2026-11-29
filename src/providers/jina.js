import {httpText,publicUrl,failure} from '../core/http.js';

async function jinaRequest(origin,path,key,fetcher,options={}) {
 const headers={Accept:'application/json','X-Timeout':'10','X-Retain-Images':'none'};
 if(key)headers.Authorization='Bearer '+key;
 let res;
 try {res=await httpText(origin+path,{fetcher,pinnedOrigin:origin,timeoutMs:15000,maxBytes:1500000,headers,...options});}
 catch(e){if(['QUOTA_EXHAUSTED','PROVIDER_COOLDOWN','BUSY','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','SERVICE_DISABLED'].includes(e?.code))throw e;throw failure('JINA_UNAVAILABLE','Jina request failed.');}
 if(res.status===401||res.status===403)throw failure('JINA_AUTH_FAILED','Jina authentication or access failed.');
 if(res.status===402)throw failure('JINA_CREDITS_EXHAUSTED','Jina token allowance exhausted.');
 if(res.status===429)throw failure('JINA_RATE_LIMITED','Jina rate limit reached.');
 if(!res.ok)throw failure('JINA_UNAVAILABLE','Jina returned an unsuccessful response.');
 try{const parsed=JSON.parse(res.text);if(parsed.code!==200||parsed.data==null)throw Error();return parsed.data;}catch{throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid response.');}
}
function item(data,maxChars){
 if(!data||typeof data.content!=='string')throw failure('JINA_INVALID_RESPONSE','Jina returned no text.');
 return {url:publicUrl(data.url),title:String(data.title||'').slice(0,500),content:data.content.slice(0,maxChars),truncated:data.content.length>maxChars};
}
export async function jinaRead(env,{url,max_chars=10000},fetcher=globalThis.fetch){
 const target=publicUrl(url);
 // Basic Reader is anonymous; do not consume the authenticated token balance.
 const data=await jinaRequest('https://r.jina.ai','/',null,fetcher,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-Timeout':'10','X-Retain-Images':'none'},body:JSON.stringify({url:target})});
 return {provider:'jina-reader',...item(data,Math.min(max_chars,12000))};
}
export async function jinaSearch(env,{query,limit=5,max_chars_per_result=2000},fetcher=globalThis.fetch){
 if(!env.JINA_API_KEY)throw failure('JINA_KEY_REQUIRED','Configure the JINA_API_KEY Worker secret to enable Jina search.');
 const data=await jinaRequest('https://s.jina.ai','/'+encodeURIComponent(query),env.JINA_API_KEY,fetcher);
 if(!Array.isArray(data))throw failure('JINA_INVALID_RESPONSE','Jina returned an invalid result list.');
 const results=[],seen=new Set();
 for(const entry of data){try{const result=item(entry,Math.min(max_chars_per_result,3000));if(!seen.has(result.url)){seen.add(result.url);results.push(result);}}catch{}if(results.length>=Math.min(limit,5))break;}
 return {provider:'jina-search',query,results};
}
