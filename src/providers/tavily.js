import {httpText,publicUrl,failure} from '../core/http.js';
import {canonicalDomains} from './serpapi.js';
export async function searchTavily(env,{query,mode='web',market='global',limit=10,domains=[]},fetcher=globalThis.fetch){
 if(env.TAVILY_ENABLED!=='1'||env.TAVILY_FREE_ACCOUNT_CONFIRMED!=='1'||!env.TAVILY_API_KEY)throw failure('PROVIDER_UNAVAILABLE','Free fallback provider is not configured.');
 const allowed=canonicalDomains(domains),retrieved_at=new Date().toISOString();
 const parameters={query,search_depth:'basic',auto_parameters:false,include_answer:false,include_raw_content:false,include_images:false,include_usage:true,max_results:Math.max(1,Math.min(limit,20)),topic:mode==='news'?'news':'general',include_domains:allowed,...(allowed.length?{include_domains_mode:'restrict'}:{})};
 const country={SA:'saudi arabia',AE:'united arab emirates',CN:'china'}[market];if(country&&mode!=='news')parameters.country=country;
 if(mode==='news')parameters.time_range='month';
 let response;try{response=await httpText('https://api.tavily.com/search',{fetcher,pinnedOrigin:'https://api.tavily.com',timeoutMs:8000,maxBytes:1000000,method:'POST',headers:{Authorization:'Bearer '+env.TAVILY_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(parameters)});}catch(error){if(['QUOTA_EXHAUSTED','PROVIDER_COOLDOWN','BUSY','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','SERVICE_DISABLED'].includes(error?.code))throw error;throw failure('PROVIDER_UNAVAILABLE','Fallback provider request failed.');}
 if(response.status===429)throw failure('PROVIDER_RATE_LIMITED','Fallback provider rate limit reached.');
 if(!response.ok)throw failure('PROVIDER_UNAVAILABLE','Fallback provider returned an unsuccessful response.');
 let data;try{data=JSON.parse(response.text);}catch{throw failure('PROVIDER_INVALID_RESPONSE','Fallback provider returned invalid JSON.');}
 if(!Array.isArray(data.results))throw failure('PROVIDER_INVALID_RESPONSE','Fallback provider returned an invalid result list.');
 const results=[],seen=new Set();
 for(const item of data.results.slice(0,100)){
  if(!item||typeof item.title!=='string')continue;let url,domain;try{url=publicUrl(item.url);domain=new URL(url).hostname.toLowerCase().replace(/\.$/,'');}catch{continue;}
  if(allowed.length&&!allowed.some(d=>domain===d||domain.endsWith('.'+d))||seen.has(url))continue;seen.add(url);
  results.push({title:item.title.slice(0,1000),url,domain,snippet:typeof item.content==='string'?item.content.slice(0,3000):'',source:'tavily-basic',retrieved_at,...(mode==='news'?{published_at:typeof item.published_date==='string'?item.published_date:null}:{})});
  if(results.length>=parameters.max_results)break;
 }
 return{query,mode,market,search_queries:[query],backend:'tavily-basic',results,retrieved_at,quality:{kept:results.length,candidates:Math.min(data.results.length,100)}};
}
