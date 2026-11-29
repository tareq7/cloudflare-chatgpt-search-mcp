import {currentRun} from '../core/deadline.js';
import {httpText,publicUrl,failure} from '../core/http.js';

export function canonicalDomains(domains=[]) {
 return [...new Set(domains.map(raw=>{
  const value=String(raw).trim().toLowerCase();
  if(!/^[a-z0-9.-]+$/.test(value)||value.includes('..'))throw failure('INVALID_DOMAIN','Domain filters must be hostnames.');
  return new URL(publicUrl('https://'+value)).hostname.replace(/\.$/,'');
 }))];
}
export async function searchSerpapi(env,{query,mode='web',market='global',limit=10,domains=[]},fetcher=globalThis.fetch) {
 if(env.SERPAPI_ENABLED!=='1'||!env.SERPAPI_API_KEY)throw failure('PROVIDER_UNAVAILABLE','Search provider is not configured.');
 const allowed=canonicalDomains(domains);
 const q=query+(allowed.length?' ('+allowed.map(d=>'site:'+d).join(' OR ')+')':'');
 const url=new URL('https://serpapi.com/search.json');
 const locale={SA:['sa','ar'],AE:['ae','en'],CN:['cn','zh-cn'],global:['us','en']}[market]||['us','en'];
 for(const [key,value]of Object.entries({engine:mode==='news'?'google_news':'google',q,gl:locale[0],hl:locale[1],api_key:env.SERPAPI_API_KEY}))url.searchParams.set(key,value);
 let response;
 try{response=await httpText(url.href,{fetcher,pinnedOrigin:url.origin,timeoutMs:10000,maxBytes:1000000});}
 catch(error){if(error?.code==='DEADLINE_EXCEEDED'&&!currentRun()?.signal.aborted)throw failure('PROVIDER_TIMEOUT','Primary provider timed out.');if(['QUOTA_EXHAUSTED','PROVIDER_COOLDOWN','BUSY','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','SERVICE_DISABLED'].includes(error?.code))throw error;throw failure('PROVIDER_UNAVAILABLE','Search provider request failed.');}
 if(response.status===429)throw failure('PROVIDER_RATE_LIMITED','Search provider rate limit reached.');
 if(!response.ok)throw failure('PROVIDER_UNAVAILABLE','Search provider returned an unsuccessful response.');
 let data;try{data=JSON.parse(response.text);}catch{throw failure('PROVIDER_INVALID_RESPONSE','Search provider returned invalid JSON.');}
 if(data.error)throw failure('PROVIDER_UNAVAILABLE','Search provider reported an error.');
 const list=(mode==='news'?data.news_results:data.organic_results)||[];
 if(!Array.isArray(list))throw failure('PROVIDER_INVALID_RESPONSE','Search provider returned an invalid result list.');
 const candidates=mode==='news'?list.flatMap(item=>Array.isArray(item?.stories)?item.stories:[item]):list;
 if(!Array.isArray(candidates))throw failure('PROVIDER_INVALID_RESPONSE','Search provider returned an invalid result list.');
 const results=[],seen=new Set(),retrieved_at=new Date().toISOString();
 for(const item of candidates.slice(0,100)){
  if(!item||typeof item!=='object')continue;
  let link,host;try{link=publicUrl(item.link);host=new URL(link).hostname.toLowerCase().replace(/\.$/,'');}catch{continue;}
  if(allowed.length&&!allowed.some(d=>host===d||host.endsWith('.'+d)))continue;
  if(seen.has(link)||typeof item.title!=='string')continue;seen.add(link);
  results.push({title:item.title.slice(0,1000),url:link,snippet:typeof item.snippet==='string'?item.snippet.slice(0,3000):'',source:'serpapi',domain:host,retrieved_at,...(mode==='news'?{published_at:item.iso_date||null,publication_date_text:typeof item.date==='string'?item.date:null}:{})});
  if(results.length>=Math.max(1,Math.min(limit,20)))break;
 }
 return{query:q,search_queries:[q],mode,market,backend:'serpapi',results,quality:{kept:results.length,candidates:Math.min(candidates.length,100)},retrieved_at};
}
