import {publicUrl} from './http.js';
import {institutionalDomain} from './source-kind.js';
import {isCancellation} from './cancellation.js';

// Pure, local-only measurements. No raw queries, result bodies, titles or URLs leave
// the function; only bounded numeric counters are persisted by the coordinator.
export const QUALITY_FIELDS=Object.freeze(['samples','successes','errors','skipped','partial','empty','latency_samples','latency_ms','returned','valid_urls','distinct_urls','duplicates','official_domain_urls','dated_urls','recent_urls','comparable_urls','exclusive_urls']);
const DIRECT=Object.freeze({jina_search:'jina',tavily_search:'tavily',you_free_search:'you_free',brave_search:'brave',gdelt_news:'gdelt',federal_register_search:'federal_register',github_search:'github',crossref_verify:'crossref'});
const PROVIDERS=new Set(Object.values(DIRECT));
// JINA_KEY_REQUIRED is the Jina-specific form of an unconfigured provider.
// ADMISSION_* are capacity rejections: counted as skipped so they never lower success rate.
// CANCELLED is the caller's choice, so it never lowers a provider's success rate or routing health.
const SKIP=new Set(['CANCELLED','PROVIDER_NOT_CONFIGURED','JINA_KEY_REQUIRED','PROVIDER_DISABLED','PROVIDER_COOLDOWN','SERVICE_DISABLED','BUSY','ADMISSION_TIMEOUT','ADMISSION_RETRY','PROVIDER_RECOVERING','INVALID_ARGUMENT','INVALID_DATE_RANGE','INVALID_RESERVATION','BUDGET_EXHAUSTED']);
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
const official=institutionalDomain;
const MONTHS=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const ymd=(y,m,d)=>{const day=String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0'),t=Date.parse(day+'T00:00:00Z');return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===day?day:null;};
const NAMED_ZONES=Object.freeze({z:0,ut:0,utc:0,gmt:0,est:-300,edt:-240,cst:-360,cdt:-300,mst:-420,mdt:-360,pst:-480,pdt:-420});
function clockDay(written,raw,{iso=false}={}){
 if(!raw)return written;
 const time=raw.match(iso?/^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(z|[+-]\d{2}(?::?\d{2})?)?$/i:/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([a-z]{1,3}|[+-]\d{4}|[+-]\d{2}:\d{2})?$/i);
 if(!time)return null;
 // ISO has a fractional-seconds capture; the RFC form does not.
 const zone=(iso?time[5]:time[4])?.toLowerCase(),hour=Number(time[1]),minute=Number(time[2]),second=Number(time[3]||0);
 if(hour>23||minute>59||second>59)return null;
 if(!zone)return written; // No offset is asserted: retain the explicit written day.
 let offset=NAMED_ZONES[zone];
 if(offset===undefined){
  const numeric=zone.match(/^([+-])(\d{2})(?::?(\d{2}))?$/);
  if(!numeric||Number(numeric[2])>23||Number(numeric[3]||0)>59)return null;
  offset=(numeric[1]==='-'?-1:1)*(Number(numeric[2])*60+Number(numeric[3]||0));
 }
 const timeMs=Date.parse(written+'T00:00:00Z')+(hour*3600+minute*60+second)*1000-offset*60000;
 const day=Number.isFinite(timeMs)?new Date(timeMs).toISOString().slice(0,10):null;
 return day&&/^\d{4}-\d{2}-\d{2}$/.test(day)?day:null;
}
// Provider publication day. Explicit supported RFC named zones have fixed UTC
// offsets; unknown abbreviations and ambiguous numeric date forms stay unknown.
export function utcDay(raw){
 if(typeof raw!=='string')return null;const s=raw.trim();
 const iso=s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ](.+))$/i);
 if(iso){const written=ymd(iso[1],iso[2],iso[3]);return written?clockDay(written,iso[4],{iso:true}):null;}
 const prefix='(?:(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\\.?[,]?\\s+)?';
 const first=new RegExp('^'+prefix+'(\\d{1,2})\\s+([a-z]{3,9})\\.?[,]?\\s+(\\d{4})(?:$|\\s+(.+))$','i').exec(s);
 const last=first?null:new RegExp('^'+prefix+'([a-z]{3,9})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})(?:$|\\s+(.+))$','i').exec(s);
 const m=first||last;if(!m)return null;
 const day=first?m[1]:m[2],name=(first?m[2]:m[1]).toLowerCase(),month=MONTHS.indexOf(name.slice(0,3))+1;
 if(!month||name.length>3&&!['january','february','march','april','may','june','july','august','september','october','november','december','sept'].includes(name))return null;
 const written=ymd(m[3],month,day);return written?clockDay(written,m[4]):null;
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
 const skipped=!!error&&(SKIP.has(error.code)||isCancellation(error));
 const {m,urls}=collect(error?[]:results,now);
 m.samples=1;m.skipped=Number(skipped);m.errors=Number(!!error&&!skipped);m.successes=Number(!error);m.partial=Number(!error&&partial);m.empty=Number(!error&&m.returned===0);
 if(!skipped&&Number.isFinite(elapsed)){m.latency_samples=1;m.latency_ms=Math.max(0,Math.min(180000,Math.round(elapsed)));}
 return {provider,m,urls};
}
export function directQuality(tool,args,value,error,elapsed,now=Date.now()){
 const provider=DIRECT[tool];if(!provider||['hit','hit_partial','coalesced'].includes(value?.cache?.status))return [];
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
 // An error for an attempt that also returned a group is part of that group (partial), not a second sample.
 const attempted=new Set((groups||[]).map(g=>g.provider+'\u0000'+(g.query??'')));
 for(const e of errors||[]){
  if(attempted.has(e?.provider+'\u0000'+(e?.query??'')))continue;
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
