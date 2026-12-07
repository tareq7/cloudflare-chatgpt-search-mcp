import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun,remainingMs} from '../core/deadline.js';
const clip=(s,n=1000)=>String(s??'').slice(0,n);
const limit=(n,d=10,max=20)=>Math.max(1,Math.min(max,n??d));
const urlFor=(base,params)=>{const u=new URL(base);for(const [k,v] of Object.entries(params))if(v!=null)u.searchParams.set(k,String(v));return u.href;};
const now=()=>new Date().toISOString();
const GET_TIMEOUT_MS=20000;
async function get(url,headers={},opts={}){
 const res=await httpText(url,{headers:{Accept:'application/json',...headers},pinnedOrigin:new URL(url).origin,timeoutMs:GET_TIMEOUT_MS,maxBytes:800000,...opts});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','Official API returned HTTP '+res.status),{status:res.status,retryAfter:res.headers.get('retry-after')||undefined});
 try{return JSON.parse(res.text);}catch{throw failure('INVALID_RESPONSE','Expected JSON from official API.');}
}
const source=(provider,url,extra={})=>({provider,source_url:url,retrieved_at:now(),...extra});
const valid=(v,re,label)=>{if(typeof v!=='string'||!re.test(v))throw failure('INVALID_ARGUMENT','Invalid '+label+'.');return v;};
export function braveConfigured(env){return env.BRAVE_FREE_ACCOUNT_CONFIRMED==='1'&&!!env.BRAVE_API_KEY;}
export async function braveSearch(env,{query,count=10,country,language,freshness,offset=0}){
 if(!braveConfigured(env))throw failure('PROVIDER_NOT_CONFIGURED','Brave requires an owner-confirmed free-credit account with paid spend disabled and BRAVE_API_KEY.');
 const url=urlFor('https://api.search.brave.com/res/v1/web/search',{q:query,count:limit(count),country,search_lang:language,freshness,offset});
 const data=await get(url,{'X-Subscription-Token':env.BRAVE_API_KEY});
 if(!Array.isArray(data.web?.results)) {if(data.type==='search'&&!data.web)return source('brave',url,{results:[],note:'No web results returned.'});throw failure('INVALID_RESPONSE','Missing Brave web results.');}
 return source('brave',url,{attribution:'Powered by Brave Search API',offset,more_results_available:data.query?.more_results_available??null,results:data.web.results.slice(0,limit(count)).flatMap(r=>{try{return [{url:publicUrl(r.url),title:clip(r.title,300),content:clip(r.description,1500),page_age:r.page_age??null,language:r.language??null}];}catch{return [];}}),note:'page_age is provider-reported page age, not independently verified publication date.'});
}
// One retry is justified here: the request is an idempotent, keyless GET, and the
// World Bank gateway throttles (429) or returns transient 502/503/504 on otherwise
// valid requests. The retry must pass provider admission like any request, so it is
// limited to failures httpText can report as retry_pending: a listed status without
// Retry-After. A timeout or a Retry-After response pauses the provider for at least
// 30 seconds (core/retry-after.js), longer than a tool call can wait, so those return
// the original error. The remaining tool time is checked when the failure arrives.
export const WORLD_BANK_RETRY=Object.freeze({attempts:2,delay_ms:500,statuses:Object.freeze([429,502,503,504])});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Admission refusals: the retry was never sent, so the caller gets the original failure.
const RETRY_REFUSED=Object.freeze({
 PROVIDER_COOLDOWN:'World Bank failed and is now paused, so the retry was not sent. Try again after a short wait.',
 PROVIDER_RECOVERING:'World Bank failed and is now paused, so the retry was not sent. Try again after a short wait.',
 BUSY:'World Bank failed and the retry was not sent because the provider queue is full. Try again shortly.',
 BUDGET_EXHAUSTED:'World Bank failed and the retry was not sent because this call\'s request budget is used up.',
});
async function getWorldBank(url,sleep){
 let original;
 for(let attempt=1;;attempt++){
  // Asked by httpText when the failure is known; the same answer goes to provider
  // admission (retry_pending) and decides the retry below.
  let retry=false;
  const retryOnStatus=status=>retry=attempt<WORLD_BANK_RETRY.attempts&&WORLD_BANK_RETRY.statuses.includes(status)&&remainingMs()>=WORLD_BANK_RETRY.delay_ms+GET_TIMEOUT_MS;
  try{return await get(url,{},{retryOnStatus});}
  catch(e){
   if(original){
    if(!Number.isInteger(e?.status)&&Object.hasOwn(RETRY_REFUSED,e?.code))throw Object.assign(original,{attempts:1,hint:RETRY_REFUSED[e.code]});
    throw Object.assign(e,{attempts:attempt});
   }
   if(!retry)throw e;
   original=e;
   await sleep(WORLD_BANK_RETRY.delay_ms);
   currentRun()?.signal.throwIfAborted();
  }
 }
}
// World Bank reports request errors as HTTP 200 [{message:[{id,key,value}]}].
function worldBankError(data){
 const first=Array.isArray(data)&&data.length&&Array.isArray(data[0]?.message)?data[0].message[0]:undefined;
 if(!first)return;
 const id=/^\d{1,4}$/.test(String(first.id??''))?String(first.id):undefined;
 const key=String(first.key??'').replace(/[^A-Za-z0-9 .,'-]/g,'').trim().slice(0,60);
 return Object.assign(failure('UPSTREAM_API_ERROR','World Bank API rejected the request'+(id?' (error '+id+(key?': '+key:'')+')':'')+'.'),id?{upstream_error_id:id}:{});
}
// Annual observations are "YYYY"; quarterly and monthly series use "YYYYQn" and "YYYYMnn".
const WB_PERIOD=/^(\d{4})(?:Q[1-4]|M(?:0[1-9]|1[0-2]))?$/;
export async function worldBank(env,{country,indicator,start_year,end_year,page=1,limit:count=20},{sleep=pause}={}){
 valid(country,/^[A-Za-z]{2,3}$/,'country code');valid(indicator,/^[A-Za-z0-9_.-]{1,80}$/,'indicator code');
 if(start_year>end_year)throw failure('INVALID_ARGUMENT','start_year must not exceed end_year.');
 const url=urlFor('https://api.worldbank.org/v2/country/'+country.toUpperCase()+'/indicator/'+indicator,{format:'json',date:start_year+':'+end_year,page,per_page:limit(count)});
 const data=await getWorldBank(url,sleep);
 const apiError=worldBankError(data);if(apiError)throw apiError;
 if(!Array.isArray(data)||!data[0]||!Array.isArray(data[1]))throw failure('INVALID_RESPONSE','World Bank returned an error or no valid series.');
 // Keep only observations for the requested country, indicator and years; "ALL" is the API's all-countries selector.
 const wantCountry=country.toUpperCase(),wantIndicator=indicator.toUpperCase();
 const matches=r=>{
  if(!r||typeof r!=='object'||typeof r.date!=='string')return false;
  const period=WB_PERIOD.exec(r.date),year=period&&+period[1];
  if(!period||Number.isInteger(start_year)&&year<start_year||Number.isInteger(end_year)&&year>end_year)return false;
  if(String(r.indicator?.id??'').toUpperCase()!==wantIndicator)return false;
  return wantCountry==='ALL'||[r.countryiso3code,r.country?.id].some(c=>typeof c==='string'&&c.toUpperCase()===wantCountry);
 };
 const rows=data[1].filter(matches),dropped=data[1].length-rows.length;
 // page, pages and total are upstream counts that include dropped records; returned_records counts what is returned.
 const at=Number(data[0].page),of=Number(data[0].pages),known=Number.isInteger(at)&&at>=1&&Number.isInteger(of)&&of>=0;
 return source('world_bank',url,{page:data[0].page,pages:data[0].pages,total:data[0].total,last_updated:data[0].lastupdated,returned_records:rows.length,dropped_records:dropped,partial:dropped>0,more_results_available:known?at<of:null,next_page:known&&at<of?at+1:null,results:rows.map(r=>({country:r.country?.value,country_code:r.countryiso3code,indicator:r.indicator?.id,indicator_name:r.indicator?.value,year:r.date,value:r.value,unit:r.unit,observation_status:r.obs_status,url:'https://data.worldbank.org/indicator/'+encodeURIComponent(indicator)+'?locations='+country.toUpperCase()})),note:'Null values are missing observations, not zero. Units may be embedded in the indicator name.'+(dropped?' '+dropped+' returned record(s) did not match the requested country, indicator or years and were dropped.':'')});
}
export async function unComtrade(env,{year,reporter_code,hs_code,partner_code='0',flow='M',limit:count=10}){
 valid(String(reporter_code),/^\d{1,3}$/,'UN reporter code');valid(String(partner_code),/^\d{1,3}$/,'UN partner code');valid(hs_code,/^(?:TOTAL|\d{2}|\d{4}|\d{6})$/,'HS code');
 const url=urlFor('https://comtradeapi.un.org/public/v1/preview/C/A/HS',{period:year,reporterCode:reporter_code,cmdCode:hs_code,partnerCode:partner_code,flowCode:flow,maxRecords:limit(count)});
 const data=await get(url);
 if(!Array.isArray(data.data))throw failure('INVALID_RESPONSE','UN Comtrade preview returned no valid records.');
 return source('un_comtrade',url,{preview:true,results:data.data.slice(0,limit(count)).map(r=>({year:r.refYear,period:r.period,reporter_code:r.reporterCode,partner_code:r.partnerCode,flow:r.flowCode,hs_code:r.cmdCode,classification:r.classificationCode,primary_value_usd:r.primaryValue,cif_value_usd:r.cifvalue,fob_value_usd:r.fobvalue,net_weight_kg:r.netWgt,net_weight_estimated:r.isNetWgtEstimated,quantity:r.qty,quantity_unit:r.qtyUnitAbbr,quantity_estimated:r.isQtyEstimated,reported:r.isReported,aggregate:r.isAggregate,url:'https://comtradeplus.un.org/'})),note:'Public preview only, not a complete trade download. Values in current USD; null and estimated fields retain upstream meaning. Partner 0 is world total.'});
}
export async function federalRegister(env,{query,start_date,end_date,type,page=1,limit:count=10}){
 if(start_date&&end_date&&start_date>end_date)throw failure('INVALID_ARGUMENT','start_date must not exceed end_date.');
 const term=typeof query==='string'&&query.trim()?query.trim():undefined;
 // Documented order values: relevance, newest, oldest, executive_order_number.
 // A search term ranks by relevance; date or type browsing without one stays newest-first.
 const url=urlFor('https://www.federalregister.gov/api/v1/documents.json',{'conditions[term]':term,'conditions[publication_date][gte]':start_date,'conditions[publication_date][lte]':end_date,'conditions[type][]':type,order:term?'relevance':'newest',page,per_page:limit(count)});
 const data=await get(url);
 if(!Array.isArray(data.results))throw failure('INVALID_RESPONSE','Federal Register returned no valid document list.');
 return source('federal_register',url,{total:data.count,total_pages:data.total_pages,page,results:data.results.map(r=>({url:r.html_url,official_pdf_url:r.pdf_url,title:clip(r.title,400),document_number:r.document_number,document_type:r.type,publication_date:r.publication_date,abstract:clip(r.abstract,1200),agencies:(r.agencies||[]).map(a=>a?.name||a?.raw_name).filter(v=>typeof v==='string'&&v.length>0).slice(0,10)})),note:'Regulatory discovery, not a legal determination. Verify official GovInfo PDF and effective date; proposed rules are not final rules.'});
}
export async function eurostat(env,{dataset,filters,last_periods=3}){
 valid(dataset,/^[A-Za-z0-9_]{1,80}$/,'dataset code');
 const params=Object.assign(Object.create(null),{lang:'EN',lastTimePeriod:last_periods});
 for(const [k,v] of Object.entries(filters||{})){
  valid(k,/^[A-Za-z][A-Za-z0-9_]{0,39}$/,'dimension');
  if(['lang','lasttimeperiod','format','time','sinceTimePeriod','untilTimePeriod'].map(s=>s.toLowerCase()).includes(k.toLowerCase()))throw failure('INVALID_ARGUMENT','Reserved Eurostat parameter: '+k);
  params[k]=valid(v,/^[A-Za-z0-9_.:-]{1,80}$/,'dimension value');
 }
 const url=urlFor('https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/'+dataset,params);
 const data=await get(url);
 if(!Array.isArray(data.id)||!Array.isArray(data.size)||data.id.length!==data.size.length||!data.dimension||!data.value||typeof data.value!=='object')throw failure('INVALID_RESPONSE','Unexpected Eurostat JSON-stat response.');
 const size=data.size.reduce((a,b)=>a*b,1);
 if(!Number.isSafeInteger(size)||size>5000)throw failure('RESPONSE_TOO_LARGE','Narrow Eurostat dimensions to at most 5,000 cells.');
 // JSON-stat cells are flattened in row-major dimension order; keep labels, codes, status and nulls.
 const dimensions=data.id.map(k=>{const c=data.dimension[k].category;const codes=Array.isArray(c.index)?c.index:Object.keys(c.index||{}).sort((a,b)=>c.index[a]-c.index[b]);return {id:k,codes,labels:c.label||{}};});
 const results=[];for(let i=0;i<size&&results.length<50;i++){const value=data.value[i];if(value==null)continue;let n=i;const codes={};for(let j=dimensions.length-1;j>=0;j--){const d=dimensions[j];codes[d.id]=d.codes[n%data.size[j]];n=Math.floor(n/data.size[j]);}results.push({dimensions:codes,value,status:data.status?.[i]??null,url:'https://ec.europa.eu/eurostat/databrowser/view/'+dataset+'/default/table?lang=en'});}
 return source('eurostat',url,{dataset,label:data.label,updated:data.updated,dimension_labels:dimensions.map(d=>({id:d.id,labels:Object.fromEntries([...new Set(results.map(r=>r.dimensions[d.id]))].map(code=>[code,clip(d.labels[code],250)]))})),total_cells:size,returned_cells:results.length,partial:size>50,results,note:'Only non-null cells, up to 50. Narrow filters; use the linked dataset for complete data and definitions.'});
}
export const OFFICIAL={brave_search:braveSearch,world_bank_indicator:worldBank,un_comtrade_preview:unComtrade,federal_register_search:federalRegister,eurostat_data:eurostat};
export const OFFICIAL_HOSTS={'api.search.brave.com':'brave','api.worldbank.org':'world_bank','comtradeapi.un.org':'un_comtrade','www.federalregister.gov':'federal_register','ec.europa.eu':'eurostat'};
