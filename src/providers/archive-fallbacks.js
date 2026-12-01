import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
import {newsCollector,knownMissing,rememberMissing,forgetMissing,simpleRankingClauses,rankingWords} from './gdelt-local.js';

const CC='https://data.commoncrawl.org';
const GAL='https://data.gdeltproject.org/gdeltv3/gal/';
const GAL_BUCKET='https://storage.googleapis.com/data.gdeltproject.org/gdeltv3/gal/';
const json=raw=>{try{return JSON.parse(raw);}catch{throw failure('INVALID_RESPONSE','Malformed public archive data.');}};
const clip=(s,n=300)=>String(s??'').slice(0,n);
export const retryableArchive=e=>[400,403,404,500,502,503,504,520,521,522,523,524].includes(e?.status)||e?.code==='DEADLINE_EXCEEDED'||e?.code==='INVALID_RESPONSE'||e?.name==='TypeError'||e?.code==='PROVIDER_COOLDOWN'&&e.cooldownReason!=='rate_limited';
// 400/404 query errors do not trigger dataset scans. A DOC 429 throttle may
// fall back to the separate official GAL dataset; GAL requests still honor their own limits.
export const bulkFallback=e=>(retryableArchive(e)&&![400,404].includes(e?.status)||e?.status===429||e?.code==='PROVIDER_COOLDOWN');
export const providerError=e=>({code:e?.code||'PROVIDER_FAILED',...(Number.isInteger(e?.status)?{http_status:e.status}:{}),...(e?.retryAfter?{retry_after:String(e.retryAfter)}:{})});
const timeLeft=()=>currentRun()?currentRun().deadlineAt-Date.now():60000;

// Wayback normalizes scheme, www, trailing slashes and query order before lookup.
const sameCapture=raw=>{
 const u=new URL(raw);
 // Sort keys only: order among repeated values can identify a different resource.
 // Structured pairs preserve escaped delimiters in decoded keys/values.
 const query=[...u.searchParams].sort(([a],[b])=>a<b?-1:a>b?1:0);
 let path=(u.pathname.replace(/\/+$/,'')||'/').replace(/%([0-9a-f]{2})/gi,(_,hex)=>{const c=String.fromCharCode(parseInt(hex,16));return /^[A-Za-z0-9._~-]$/.test(c)?c:'%'+hex.toUpperCase();});
 return JSON.stringify([u.hostname.replace(/^www\d*\./,'').replace(/\.$/,''),u.port,path,query]);
};
export async function waybackAvailable(read,target){
 const source='https://archive.org/wayback/available?'+new URLSearchParams({url:target});
 const value=json((await read(source,{timeoutMs:8000,maxBytes:65536})).text);
 if(!value?.archived_snapshots||typeof value.archived_snapshots!=='object')throw failure('INVALID_RESPONSE','Wayback availability data missing.');
 // No snapshot or a non-200 closest snapshot is simply no usable capture.
 const row=value.archived_snapshots.closest;if(!row||row.available!==true||String(row.status)!=='200')return [];
 if(!/^\d{14}$/.test(row.timestamp))throw failure('INVALID_RESPONSE','Invalid Wayback availability capture.');
 const archive=new URL(row.url);if(!['http:','https:'].includes(archive.protocol)||archive.hostname!=='web.archive.org'||archive.port||archive.username||archive.password||!archive.pathname.startsWith('/web/'+row.timestamp+'/'))throw failure('INVALID_RESPONSE','Invalid Wayback replay URL.');
 const original=publicUrl(archive.href.slice(archive.origin.length+('/web/'+row.timestamp+'/').length));
 if(sameCapture(original)!==sameCapture(target))throw failure('INVALID_RESPONSE','Availability capture does not match requested URL.');
 archive.protocol='https:';
 return [{provider:'wayback',url:original,capture_at:row.timestamp,status:'200',mime:null,digest:null,archive_url:archive.href,source_url:source,index_method:'availability'}];
}

export async function commonCrawlLatest(read){
 const text=(await read(CC+'/cc-index/collections/index.html',{timeoutMs:6000,maxBytes:200000})).text;
 const ids=[...new Set(text.match(/CC-MAIN-\d{4}-\d{2}/g)||[])].sort().reverse();
 if(!ids.length)throw failure('INVALID_COLLECTION','Official Common Crawl collection listing is unavailable.');
 return ids[0];
}

// The archive index uses canonical SURT keys, not an exact original-URL string.
// The direct fallback is explicitly partial; unusual URL canonicalization may differ.
export function crawlKey(raw){
 const u=new URL(publicUrl(raw));
 const host=u.hostname.replace(/\.$/,'').replace(/^www\d*\./i,'').split('.').reverse().join(',')+(u.port?':'+u.port:'');
 const path=(u.pathname||'/').replace(/\/{2,}/g,'/').replace(/\/$/,'')||'/';
 const query=u.search.slice(1).split('&').filter(Boolean).sort().join('&');
 // SURT leaves most printable ASCII raw; only controls, space, non-ASCII, '#' and '%' stay escaped.
 return (host+')'+path+(query?'?'+query:'')).replace(/%([a-f0-9]{2})/gi,(m,h)=>{const n=parseInt(h,16);return n<=32||n>=127||n===35||n===37?'%'+h:String.fromCharCode(n);}).toLowerCase();
}
async function range(read,url,start,end){
 const opts={binary:true,headers:{Range:'bytes='+start+'-'+end,'Accept-Encoding':'identity'},cache:'no-store',timeoutMs:7000,maxBytes:end-start+1};
 let res;try{res=await read(url,opts);}catch(e){if(e?.code!=='RESPONSE_TOO_LARGE')throw e;res=await read(url+'?mcp_range='+start+'-'+end,opts);}
 if(res.status===200)res=await read(url+'?mcp_range='+start+'-'+end,opts);
 const m=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range')||'');
 if(res.status!==206||!m||+m[1]!==start||+m[2]!==Math.min(end,+m[3]-1)||!Number.isSafeInteger(+m[3])||+m[3]<=+m[2]||res.body.byteLength!==+m[2]-start+1)throw failure('INVALID_RESPONSE','Official archive did not return the requested byte range.');
 return {body:res.body,total:+m[3],end:+m[2]};
}
async function inflate(body,max=8*1024*1024){
 if(body[0]!==31||body[1]!==139){if(body.byteLength>max)throw failure('RESPONSE_TOO_LARGE','Public dataset exceeds decompressed size bound.');return new TextDecoder().decode(body);}
 const reader=new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
 let text='',size=0;const decoder=new TextDecoder();
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)throw failure('RESPONSE_TOO_LARGE','Public dataset exceeds decompressed size bound.');text+=decoder.decode(value,{stream:true});}return text+decoder.decode();}finally{reader.cancel().catch(()=>{});}
}
function clusterRows(bytes,start,end,total){
 let text=new TextDecoder().decode(bytes);
 if(start>0){const i=text.indexOf('\n');if(i<0)throw failure('INVALID_RESPONSE','No complete archive index rows.');text=text.slice(i+1);}
 if(end<total-1){const i=text.lastIndexOf('\n');if(i<0)throw failure('INVALID_RESPONSE','No complete archive index rows.');text=text.slice(0,i);}
 const rows=[];for(const line of text.split(/\r?\n/)){
  if(!line)continue;const [key,file,off,len]=line.split('\t');
  if(!key||!/^cdx-\d{5}\.gz$/.test(file)||!/^\d+$/.test(off||'')||!/^\d+$/.test(len||''))throw failure('INVALID_RESPONSE','Invalid Common Crawl cluster index row.');
  const offset=Number(off),length=Number(len);if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||length<1||!Number.isSafeInteger(offset+length))throw failure('INVALID_RESPONSE','Invalid compressed archive block bounds.');
  rows.push({key,file,offset,length});
 }
 if(!rows.length)throw failure('INVALID_RESPONSE','No complete Common Crawl index entries.');
 return rows;
}
export async function commonCrawlDirect(read,target,collection,n){
 if(!/^CC-MAIN-\d{4}-\d{2}$/.test(collection))throw failure('INVALID_COLLECTION','Specify a valid collection.');
 const root=CC+'/cc-index/collections/'+collection+'/indexes/',url=root+'cluster.idx',key=crawlKey(target),lower=key+' ';
 const span=512*1024,overlap=32768;
 let low=0,high=0,total=0,candidates,more=false;
 // First request also discovers object length without a separate HEAD request.
 for(let attempt=0;attempt<13;attempt++){
  if(timeLeft()<3500)throw failure('DEADLINE_EXCEEDED','Common Crawl index search did not finish.');
  const start=attempt===0?0:Math.max(0,Math.floor((low+high)/2)-Math.floor(span/2));
  const end=attempt===0?span-1:Math.min(total-1,start+span-1);
  const part=await range(read,url,start,end);
  if(attempt===0){total=part.total;high=total-1;}else if(total!==part.total)throw failure('INVALID_RESPONSE','Common Crawl index changed during lookup.');
  const rows=clusterRows(part.body,start,part.end,total),first=rows[0].key,last=rows.at(-1).key;
  if(lower<=first&&start!==0){const next=start+overlap;if(next>=high)throw failure('INVALID_RESPONSE','Could not locate preceding index block.');high=next;continue;}
  if(lower>last&&part.end<total-1){const next=part.end-overlap;if(next<=low)throw failure('INVALID_RESPONSE','Could not locate following index block.');low=next;continue;}
  let i=0,j=rows.length;while(i<j){const m=(i+j)>>1;if(rows[m].key<lower)i=m+1;else j=m;}
  candidates=[];if(i>0)candidates.push(rows[i-1]);
  while(i<rows.length&&rows[i].key.startsWith(lower)){if(candidates.length>=4){more=true;break;}candidates.push(rows[i++]);}
  if(i===rows.length&&part.end<total-1)more=true;
  break;
 }
 if(!candidates)throw failure('BUDGET_EXHAUSTED','Common Crawl index lookup exceeded its bounded range-search budget.');
 const results=[],seen=new Set();let examined=0;
 for(const c of candidates){
  if(results.length>=n){more=true;break;}
  if(timeLeft()<3500){more=true;break;}
  if(c.length>4*1024*1024){more=true;continue;}
  const block=await range(read,root+c.file,c.offset,c.offset+c.length-1);
  const raw=await inflate(block.body,24*1024*1024);examined++;
  for(const line of raw.split(/\r?\n/)){
   if(!line.startsWith(lower))continue;
   const i=line.indexOf(' ',lower.length);if(i<0)continue;
   let r;try{r=json(line.slice(i+1));}catch{throw failure('INVALID_RESPONSE','Invalid matching Common Crawl capture.');}
   if(String(r.status)!=='200'||!/^\d{14}$/.test(line.slice(lower.length,i))||typeof r.filename!=='string'||!r.filename.startsWith('crawl-data/'+collection+'/')||!/^\d+$/.test(String(r.offset))||!/^\d+$/.test(String(r.length)))continue;
   try{const original=publicUrl(r.url),id=original+' '+line.slice(lower.length,i);if(seen.has(id))continue;seen.add(id);results.push({provider:'common_crawl',url:original,capture_at:line.slice(lower.length,i),collection,digest:r.digest,warc_file:r.filename,offset:r.offset,length:r.length,source_url:root+c.file,index_method:'direct_cdxj'});}catch{}
   if(results.length>=n){more=true;break;}
  }
 }
 return {results,coverage:{mode:'direct_cdxj',collection,canonical_key:key,blocks_examined:examined,additional_blocks_possible:more,canonical_key_exhausted:!more&&results.length>0,limit_reached:results.length>=n,complete:false}};
}
function normalize(s){return String(s||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();}
function languageMatches(code,wanted){
 if(!wanted)return true;if(!code)return false;const w=normalize(wanted),c=normalize(code);
 if(w===c)return true;try{return normalize(new Intl.DisplayNames(['en'],{type:'language'}).of(c))===w;}catch{return false;}
}
function simpleTerms(query){
 // DOC boolean, proximity, domain and source filters cannot be reproduced from GAL metadata.
 if(/[:(){}]|\b(?:OR|AND|NOT)\b|(?:^|\s)-\S/.test(query)||((query.match(/"/g)||[]).length%2))return null;
 const terms=[...query.matchAll(/"([^"]+)"|([^\s"]+)/g)].map(x=>normalize(x[1]||x[2])).filter(Boolean);
 return terms.length?terms:null;
}
function xmlText(raw){
 const cdata=/^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(raw.trim());if(cdata)return cdata[1];
 return raw.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi,(m,v)=>{const named={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};if(v.toLowerCase() in named)return named[v.toLowerCase()];const n=v[1]?.toLowerCase()==='x'?parseInt(v.slice(2),16):Number(v.slice(1));return Number.isInteger(n)&&n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):m;});
}
function rssMatches(xml,terms,earliest,now,limit){
 const collector=newsCollector(terms.map(rankingWords).filter(x=>x.length),limit);if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw failure('INVALID_RESPONSE','Unexpected GDELT RSS document type.');
 for(const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)){
  const item=m[1],title=xmlText(item.match(/<title>([\s\S]*?)<\/title>/)?.[1]||'');
  if(!title||!terms.every(t=>normalize(title).includes(t)))continue;
  const rawDate=item.match(/<pubDate>([^<]+)<\/pubDate>/)?.[1],date=Date.parse(rawDate||'');if(!Number.isFinite(date)||date<earliest||date>now)continue;
  try{const url=publicUrl(xmlText(item.match(/<link>([\s\S]*?)<\/link>/)?.[1]||'').trim());collector.add({url,title:clip(title),seen_at:new Date(date).toISOString(),language:null,source_country:null,domain:new URL(url).hostname,source_url:GAL+'feed.rss'});}catch{}
  if(collector.strongEnough||collector.full)break;
 }
 return collector.results();
}
// Fast search deliberately never downloads minute files or NGrams.
// RSS exposes only title matches and has no reliable source-language field.
export async function gdeltFastRss(read,{query,language,timespan,limit},primary){
 if(typeof read!=='function')throw failure('INVALID_ARGUMENT','GDELT RSS requires an injected bounded reader.');
 const errors=[{provider:'gdelt',endpoint:'doc',...providerError(primary)}];
 const terms=simpleTerms(query),span=/^([1-9]\d{0,2})([hdw])$/.exec(timespan),now=Date.now();
 if(!span)throw failure('INVALID_ARGUMENT','Invalid GDELT timespan.');
 let results=[],feedRead=false,clipped=false;
 if(language||!terms)errors.push({provider:'gdelt',endpoint:'gal_feed',code:'FALLBACK_UNSUPPORTED_QUERY'});
 else try{
  const response=await read(GAL+'feed.rss',{cache:'no-store',timeoutMs:3000,maxBytes:262144,allowPartial:true,pinnedOrigin:'https://data.gdeltproject.org'});
  if(!/<rss\b|<channel\b/i.test(response.text))throw failure('INVALID_RESPONSE','Unexpected GDELT RSS response.');
  const matches=rssMatches(response.text,terms,now-+span[1]*{h:3600000,d:86400000,w:604800000}[span[2]],now,limit);
  results=matches;feedRead=true;clipped=!!response.clipped;
 }catch(e){errors.push({provider:'gdelt',endpoint:'gal_feed',...providerError(e)});}
 return {provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results,partial:true,errors,coverage:{mode:feedRead?'gal_rss_fast':'unavailable',complete:false,requested_timespan:timespan,feed_read:feedRead,response_clipped:clipped,matched_fields:feedRead?['title']:[],files_read:[]},retrieved_at:new Date().toISOString(),note:'Fast mode samples a bounded rolling RSS feed only after DOC failure. RSS does not support source-language filtering or advanced DOC operators. No dataset files downloaded; zero matches do not establish absence of coverage. Seen time is not confirmed publication time.'};
}
export async function gdeltGal(read,{query,language,timespan,limit},primary){
 const terms=simpleTerms(query),errors=[{provider:'gdelt',endpoint:'doc',...providerError(primary)}];
 const span=/^(\d{1,3})([hdw])$/.exec(timespan);
 if(!span||+span[1]<1)throw failure('INVALID_ARGUMENT','Timespan must be a positive number of hours, days or weeks.');
 if(!terms)return {provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results:[],partial:true,errors:[...errors,{provider:'gdelt',endpoint:'gal',code:'FALLBACK_UNSUPPORTED_QUERY'}],coverage:{mode:'gal_metadata',complete:false},retrieved_at:new Date().toISOString(),note:'DOC is unavailable; its advanced query operators cannot be evaluated against GAL title and description metadata.'};
 const now=Date.now(),minutes=Math.floor(now/60000)*60000,earliest=now-+span[1]*({h:3600000,d:86400000,w:604800000}[span[2]]);
 const results=[],collector=newsCollector(simpleRankingClauses(query),limit,[],{descriptionRanking:true}),files=[],missing=[],cachedMissing=[];
 // The minute files arrive in bursts. The official RSS header identifies the most
 // recent published batch without having to download and parse the entire feed.
 let anchor=minutes-15*60000;const observedBatches=[];let feedMatches=[],feedRead=false;
 try{
  const header=(await read(GAL+'feed.rss',{cache:'no-store',timeoutMs:7000,maxBytes:language?131072:2000000,allowPartial:true})).text;feedRead=true;if(!language)feedMatches=rssMatches(header,terms,earliest,now,limit);
  const parsed=Date.parse(header.match(/<lastBuildDate>([^<]+)<\/lastBuildDate>/i)?.[1]||'');
  if(Number.isFinite(parsed)&&parsed<=minutes&&parsed>=earliest)anchor=Math.floor(parsed/60000)*60000;
  for(const m of header.matchAll(/<pubDate>([^<]+)<\/pubDate>/gi)){const t=Date.parse(m[1]);if(Number.isFinite(t)&&t<=minutes&&t>=earliest)observedBatches.push(Math.floor(t/60000)*60000);}
 }catch(e){errors.push({provider:'gdelt',endpoint:'gal_feed',...providerError(e)});if(e?.status===429||e?.code==='PROVIDER_COOLDOWN')return{provider:'gdelt',results,partial:true,errors,coverage:{mode:'gal_metadata',complete:false,requested_timespan:timespan,files_read:files},retrieved_at:new Date().toISOString(),note:'DOC and GAL feed unavailable; no articles were retrieved.'};}
 if(feedMatches.length>=limit)return {provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results:feedMatches,partial:true,errors,coverage:{mode:'gal_rss',complete:false,requested_timespan:timespan,feed_read:true,feed_title_matches:feedMatches.length,files_read:[],matched_fields:['title']},retrieved_at:new Date().toISOString(),note:'DOC full-text search unavailable. Official GDELT rolling RSS feed title matches only, not the full requested period. Seen time is not confirmed publication time.'};
 const recent=[anchor,...observedBatches,anchor-60000,anchor-900000,anchor-960000,anchor-1800000];
 // Reserve part of the bounded sample for older time strata instead of searching only the last hour.
 const extent=Math.max(0,anchor-earliest),older=[0.25,0.5,0.75,0.95].map(f=>anchor-Math.floor(extent*f/900000)*900000);
 const batches=[...new Set([...recent.slice(0,6),...older,...recent.slice(6)])].filter(t=>t>=earliest&&t<=minutes).slice(0,10);
 for(const observed of batches){
  if(collector.enough||timeLeft()<3000)break;
  const stamp=new Date(observed).toISOString().replace(/[-:T]/g,'').slice(0,12)+'00';
  const source=GAL_BUCKET+stamp+'.gal.json.gz';const canonicalSource=GAL+stamp+'.gal.json.gz';
  if(knownMissing(source)){missing.push(stamp);cachedMissing.push(stamp);continue;}
  try{
   const res=await read(source,{binary:true,headers:{Accept:'application/octet-stream','Accept-Encoding':'identity'},cache:'no-store',timeoutMs:6500,maxBytes:3*1024*1024,pinnedOrigin:'https://storage.googleapis.com'});
   forgetMissing(source);const raw=await inflate(res.body,12*1024*1024);let valid=0;
   for(const line of raw.split(/\r?\n/)){if(!line.trim())continue;let r;try{r=JSON.parse(line);}catch{continue;}if(!r||typeof r.url!=='string')continue;valid++;
    if(!languageMatches(r.lang,language)||!r.title)continue;
    const hay=normalize(r.title+' '+(r.desc||''));if(!terms.every(t=>hay.includes(t)))continue;
    try{const url=publicUrl(r.url);collector.add({url,title:clip(r.title),description:clip(r.desc,500),seen_at:new Date(observed).toISOString(),article_date_unverified:r.date||null,language:r.lang||null,source_country:null,domain:new URL(url).hostname,source_url:source,canonical_dataset_url:canonicalSource});}catch{}
    if(collector.strongEnough||collector.full)break;
   }
   if(!valid)throw failure('INVALID_RESPONSE','GDELT GAL file contained no article records.');
   files.push({source_url:source,canonical_dataset_url:canonicalSource,batch_at:new Date(observed).toISOString()});
  }catch(e){if(e?.status===404){rememberMissing(source);missing.push(stamp);continue;}errors.push({provider:'gdelt',endpoint:'gal',...providerError(e)});if(e?.status===429||e?.code==='PROVIDER_COOLDOWN'||e?.status>=500)break;}
 }
 if(!files.length)errors.push({provider:'gdelt',endpoint:'gal',code:'NO_DATASET_FILES_READ'});
 for(const row of feedMatches){if(collector.full)break;collector.add(row);}
 results.push(...collector.results());
 return {provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results,partial:true,errors,coverage:{mode:files.length?'gal_metadata':feedRead&&!language?'gal_rss':'unavailable',complete:false,requested_timespan:timespan,files_read:files,feed_read:feedRead,feed_title_matches:feedMatches.length,missing_batches:missing,cached_missing_batches:cachedMissing,ranking:"title_clause_overlap",duplicates_suppressed:collector.duplicates,sampling_strategy:"recent_then_stratified",matched_fields:files.length?['title','description']:feedRead&&!language?['title']:[]},retrieved_at:new Date().toISOString(),note:'DOC full-text search unavailable. Official GDELT Article List minute files and, for queries without a language constraint, the official rolling RSS feed are sampled, not the entire requested period. Batch seen_at is not publication time; article_date_unverified may be publication or observation time. No inferred source country.'};
}
