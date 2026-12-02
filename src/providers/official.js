import {httpText,publicUrl,failure} from '../core/http.js';
const clip=(s,n=1000)=>String(s??'').slice(0,n);
const limit=(n,d=10,max=20)=>Math.max(1,Math.min(max,n??d));
const urlFor=(base,params)=>{const u=new URL(base);for(const [k,v] of Object.entries(params))if(v!=null)u.searchParams.set(k,String(v));return u.href;};
const now=()=>new Date().toISOString();
async function get(url,headers={}){
 const res=await httpText(url,{headers:{Accept:'application/json',...headers},pinnedOrigin:new URL(url).origin,timeoutMs:20000,maxBytes:800000});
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
export async function worldBank(env,{country,indicator,start_year,end_year,page=1,limit:count=20}){
 valid(country,/^[A-Za-z]{2,3}$/,'country code');valid(indicator,/^[A-Za-z0-9_.-]{1,80}$/,'indicator code');
 if(start_year>end_year)throw failure('INVALID_ARGUMENT','start_year must not exceed end_year.');
 const url=urlFor('https://api.worldbank.org/v2/country/'+country.toUpperCase()+'/indicator/'+indicator,{format:'json',date:start_year+':'+end_year,page,per_page:limit(count)});
 const data=await get(url);
 if(!Array.isArray(data)||!data[0]||!Array.isArray(data[1]))throw failure('INVALID_RESPONSE','World Bank returned an error or no valid series.');
 return source('world_bank',url,{page:data[0].page,pages:data[0].pages,total:data[0].total,last_updated:data[0].lastupdated,results:data[1].map(r=>({country:r.country?.value,country_code:r.countryiso3code,indicator:r.indicator?.id,indicator_name:r.indicator?.value,year:r.date,value:r.value,unit:r.unit,observation_status:r.obs_status,url:'https://data.worldbank.org/indicator/'+encodeURIComponent(indicator)+'?locations='+country.toUpperCase()})),note:'Null values are missing observations, not zero. Units may be embedded in the indicator name.'});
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
 const url=urlFor('https://www.federalregister.gov/api/v1/documents.json',{'conditions[term]':query,'conditions[publication_date][gte]':start_date,'conditions[publication_date][lte]':end_date,'conditions[type][]':type,order:'newest',page,per_page:limit(count)});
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
