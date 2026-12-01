import {publicUrl} from './http.js';

// Pure, local-only measurements. No raw queries, result bodies, titles or URLs leave
// the function; only bounded numeric counters are persisted by the coordinator.
export const QUALITY_FIELDS=Object.freeze(['samples','successes','errors','skipped','partial','empty','latency_samples','latency_ms','returned','valid_urls','distinct_urls','duplicates','official_domain_urls','dated_urls','recent_urls','comparable_urls','exclusive_urls']);
const DIRECT=Object.freeze({jina_search:'jina',tavily_search:'tavily',you_free_search:'you_free',brave_search:'brave',gdelt_news:'gdelt',federal_register_search:'federal_register',github_search:'github',crossref_verify:'crossref'});
const PROVIDERS=new Set(Object.values(DIRECT));
const SKIP=new Set(['PROVIDER_NOT_CONFIGURED','PROVIDER_DISABLED','PROVIDER_COOLDOWN','SERVICE_DISABLED','BUSY','PROVIDER_RECOVERING','INVALID_ARGUMENT','INVALID_DATE_RANGE','INVALID_RESERVATION','BUDGET_EXHAUSTED']);
const DAY=86400000;
export const qualityDay=now=>Math.floor(now/DAY);
export const blankQuality=()=>Object.fromEntries(QUALITY_FIELDS.map(k=>[k,0]));
export function qualityDimensions(tool,args={}){
 const topic=['general','news','finance','technical'].includes(args.topic)?args.topic:undefined;
 const category=({gdelt_news:'news',federal_register_search:'regulatory',crossref_verify:'scholarly',github_search:'technical'})[tool]||topic||(args.mode==='technical'?'technical':'general');
 const lang=String(args.language||'').toLowerCase(), names={arabic:'ar',english:'en',french:'fr',hebrew:'he',german:'de',spanish:'es',chinese:'zh',russian:'ru',japanese:'ja'};
 const code=names[lang]||lang;
 return {category,language:!code?'unspecified':['ar','en','fr','he','de','es','zh','ru','ja'].includes(code)?code:'other'};
}
function normalized(raw){
 const u=new URL(publicUrl(raw));for(const k of [...u.searchParams.keys()])if(/^utm_/i.test(k)||['fbclid','gclid','msclkid'].includes(k.toLowerCase()))u.searchParams.delete(k);
 return u.href;
}
function official(host){
 return /(^|\.)gov(?:\.[a-z]{2})?$/.test(host)||/(^|\.)(?:edu|ac)(?:\.[a-z]{2})?$/.test(host)||['worldbank.org','un.org','europa.eu','who.int','oecd.org','wto.org','imf.org','crossref.org'].some(d=>host===d||host.endsWith('.'+d));
}
const MONTHS=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const ymd=(y,m,d)=>{const day=String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0'),t=Date.parse(day+'T00:00:00Z');return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===day?day:null;};
// Provider publication day in UTC. Accepts ISO dates/timestamps, RFC 2822 and
// month-name dates; ambiguous numeric forms (03/04/2024) stay unknown.
export function utcDay(raw){
 if(typeof raw!=='string')return null;const s=raw.trim();let written,time;
 const iso=s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ](.*))/i);
 if(iso){written=ymd(iso[1],iso[2],iso[3]);const t=iso[4]?.match(/^(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(z|[+-]\d{2}(?::?\d{2})?)$/i);if(written&&t&&!/^z$/i.test(t[2])){const z=t[2].replace(/^([+-]\d{2}):?(\d{2})?$/,(_,h,m)=>h+':'+(m||'00'));time=Date.parse(written+'T'+t[1]+z);}}
 else{
  const m=s.match(/^(?:[a-z]{3,9}\.?,?\s+)?(\d{1,2})\s+([a-z]{3,9})\.?,?\s+(\d{4})(?=$|[\sT,])/i)||s.match(/^(?:[a-z]{3,9}\.?,?\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?=$|[\sT,])/i);
  if(!m)return null;const [day,name]=/^\d/.test(m[1])?[m[1],m[2]]:[m[2],m[1]],month=MONTHS.indexOf(name.slice(0,3).toLowerCase())+1;
  if(!month||name.length>3&&!['january','february','march','april','may','june','july','august','september','october','november','december','sept'].includes(name.toLowerCase()))return null;
  written=ymd(m[3],month,day);if(written&&/\d{1,2}:\d{2}(?::\d{2})?\s*(?:z|gmt|utc|ut|[+-]\d{4}|[+-]\d{2}:\d{2})\b/i.test(s))time=Date.parse(s);
 }
 if(!written)return null;
 // Explicit offsets are converted to the UTC day; a parse disagreeing by >1 day is ignored.
 if(Number.isFinite(time)){const utc=new Date(time).toISOString().slice(0,10);if(Math.abs(Date.parse(utc)-Date.parse(written))<=DAY)return utc;}
 return written;
}
function publication(raw,now){
 const day=utcDay(raw);if(!day)return null;const d=Date.parse(day+'T00:00:00Z');
 // One day of tolerance for publishers ahead of UTC.
 return qualityDay(d)<=qualityDay(now)+1?d:null;
}
function collect(results,now){
 const seen=new Map(), m=blankQuality(), rows=Array.isArray(results)?results.slice(0,100):[];
 m.returned=rows.length;
 for(const r of rows){
  if(!r||typeof r!=='object')continue;
  let url;try{url=normalized(r.url);}catch{continue;}
  m.valid_urls++;
  const old=seen.get(url)||{official:official(new URL(url).hostname),dated:false,recent:false};
  // Only explicit publication fields; never crawl/seen/retrieved/page_age dates.
  const date=publication(r.published_date||r.publication_date,now);
  if(date!==null){old.dated=true;old.recent||=qualityDay(now)-qualityDay(date)<=30;}
  seen.set(url,old);
 }
 m.distinct_urls=seen.size;m.duplicates=m.valid_urls-seen.size;
 for(const v of seen.values()){m.official_domain_urls+=Number(v.official);m.dated_urls+=Number(v.dated);m.recent_urls+=Number(v.recent);}
 return {m,urls:new Set(seen.keys())};
}
function outcome(provider,results,error,elapsed,now,partial=false){
 if(!PROVIDERS.has(provider))return null;
 const skipped=!!error&&SKIP.has(error.code);
 const {m,urls}=collect(error?[]:results,now);
 m.samples=1;m.skipped=Number(skipped);m.errors=Number(!!error&&!skipped);m.successes=Number(!error);m.partial=Number(!error&&partial);m.empty=Number(!error&&m.returned===0);
 if(!skipped&&Number.isFinite(elapsed)){m.latency_samples=1;m.latency_ms=Math.max(0,Math.min(180000,Math.round(elapsed)));}
 return {provider,m,urls};
}
export function directQuality(tool,args,value,error,elapsed,now=Date.now()){
 const provider=DIRECT[tool];if(!provider||['hit','coalesced'].includes(value?.cache?.status))return [];
 // Only normalized URL-result arrays. Never treat a dataset's repeated dataset URL
 // as duplicate search evidence or unknown provider schemas as empty.
 if(!error&&!Array.isArray(value?.results))return [];
 const row=outcome(provider,value?.results,error,elapsed,now,!!(value?.partial||value?.incomplete_results||value?.errors?.length));
 return row?[{provider,...qualityDimensions(tool,args),...row.m}]:[];
}
export function aggregateQuality(tool,args,groups,errors,now=Date.now()){
 const entries=[];
 for(const g of groups||[]){
  const row=outcome(g.provider,g.results,null,g.elapsed_ms,now,!!g.partial);
  if(row)entries.push({...row,query:g.query});
 }
 // Unique contribution is only comparable across successful providers for the SAME
 // query. It is not recall, relevance, or a measure of sources nobody retrieved.
 for(const row of entries){
  const peers=entries.filter(x=>x.query===row.query&&x.provider!==row.provider);
  if(!peers.length)continue;
  row.m.comparable_urls=row.urls.size;
  for(const url of row.urls)if(!peers.some(x=>x.urls.has(url)))row.m.exclusive_urls++;
 }
 for(const e of errors||[]){
  const row=outcome(e.provider,[],e,e.elapsed_ms,now);
  if(row)entries.push(row);
 }
 const totals=new Map();
 for(const {provider,m} of entries){
  if(!totals.has(provider))totals.set(provider,blankQuality());
  const total=totals.get(provider);for(const k of QUALITY_FIELDS)total[k]+=m[k];
 }
 return [...totals].map(([provider,m])=>({provider,...qualityDimensions(tool,args),...m}));
}
export function qualityRates(row){
 const rate=(n,d)=>d?Math.round(n/d*10000)/100:null;
 return {...row,low_sample_warning:row.successes+row.errors<10,success_rate_pct:rate(row.successes,row.successes+row.errors),empty_rate_pct:rate(row.empty,row.successes),duplicate_rate_pct:rate(row.duplicates,row.valid_urls),official_domain_share_pct:rate(row.official_domain_urls,row.distinct_urls),publication_date_coverage_pct:rate(row.dated_urls,row.distinct_urls),recent_share_of_dated_pct:rate(row.recent_urls,row.dated_urls),exclusive_share_of_comparable_pct:rate(row.exclusive_urls,row.comparable_urls),mean_latency_ms:row.latency_samples?Math.round(row.latency_ms/row.latency_samples):null};
}
