import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';

// GDELT's non-consumptive quadgram histograms contain body terms, not article
// full text. DOCIDs are scoped to one minute and must never join across files.
const ROOT='https://data.gdeltproject.org/gdeltv5/weblegacy/ngrams/';
const COMPRESSED_MAX=4*1024*1024, TEXT_MAX=16*1024*1024;
const normalize=s=>String(s||'').normalize('NFKC').toLowerCase()
 .replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
const words=s=>normalize(s).match(/[\p{L}\p{N}]+/gu)||[];
const stamp=t=>new Date(t).toISOString().replace(/[-:T]/g,'').slice(0,12)+'00';
function stampTime(s){
 if(!/^\d{12}00$/.test(s))return NaN;
 const t=Date.parse(s.slice(0,4)+'-'+s.slice(4,6)+'-'+s.slice(6,8)+'T'+s.slice(8,10)+':'+s.slice(10,12)+':00Z');
 return Number.isFinite(t)&&stamp(t)===s?t:NaN;
}
function spanMs(timespan){
 const m=/^([1-9]\d{0,2})([hdw])$/.exec(timespan);
 if(!m)throw failure('INVALID_ARGUMENT','Timespan must be 1-999 hours, days or weeks.');
 return +m[1]*{h:3600000,d:86400000,w:604800000}[m[2]];
}
export function ngramClauses(query){
 if(typeof query!=='string'||!query.trim()||query.length>500||/[:(){}\\]|[\r\n\t]|\b(?:OR|AND|NOT|NEAR|AROUND)\b|(?:^|\s)-\S/.test(query)||((query.match(/"/g)||[]).length%2))
  throw failure('UNSUPPORTED_QUERY','NGrams supports simple words and quoted phrases only; DOC operators are not evaluated.');
 const clauses=[...query.matchAll(/"([^"]+)"|([^\s"]+)/g)].map(m=>words(m[1]||m[2]));
 if(!clauses.length||clauses.length>12||clauses.some(c=>!c.length||c.length>4))
  throw failure('UNSUPPORTED_QUERY','Use at most twelve terms or quoted phrases; each phrase must have one to four words.');
 return clauses;
}
function contains(tokens,clause){
 for(let i=0;i<=tokens.length-clause.length;i++)if(clause.every((w,j)=>tokens[i+j]===w))return true;
 return false;
}
export function matchNgramRows(text,clauses){
 const matches=new Map();let valid=0;
 for(const line of text.split(/\r?\n/)){
  currentRun()?.signal.throwIfAborted();
  if(!line.trim())continue;
  const row=line.split('\t');
  if(row.length!==3||!/^\d+$/.test(row[0])||!/^[1-9]\d*$/.test(row[2])||!Number.isSafeInteger(Number(row[2])))throw failure('INVALID_RESPONSE','Malformed GDELT quadgram row.');
  valid++;const tokens=words(row[1]);if(!tokens.length)throw failure('INVALID_RESPONSE','Empty GDELT quadgram text.');
  const found=clauses.map(c=>contains(tokens,c));if(!found.some(Boolean))continue;
  let m=matches.get(row[0]);
  if(!m){if(matches.size>=20000)throw failure('RESPONSE_TOO_LARGE','Too many matching document IDs in one sampled batch.');m={matched:clauses.map(()=>false),quadgrams:[]};matches.set(row[0],m);}
  found.forEach((v,i)=>{m.matched[i]||=v;});
  if(m.quadgrams.length<3&&!m.quadgrams.includes(row[1]))m.quadgrams.push(row[1].slice(0,250));
 }
 if(!valid)throw failure('INVALID_RESPONSE','GDELT NGrams file contains no valid rows.');
 return new Map([...matches].filter(([,m])=>m.matched.every(Boolean)));
}
function languageMatches(code,wanted){
 if(!wanted)return true;if(!code)return false;
 const w=normalize(wanted),c=normalize(code);
 if(w===c)return true;
 try{return normalize(new Intl.DisplayNames(['en'],{type:'language'}).of(c))===w;}catch{return false;}
}
async function unzip(body){
 if(!(body instanceof Uint8Array)||body.byteLength>COMPRESSED_MAX)throw failure('RESPONSE_TOO_LARGE','Compressed NGrams file exceeds byte bound.');
 if(body[0]!==31||body[1]!==139)throw failure('INVALID_RESPONSE','GDELT dataset must be gzip encoded.');
 const reader=new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
 const decoder=new TextDecoder('utf-8',{fatal:true});let size=0,text='';
 try{
  while(true){currentRun()?.signal.throwIfAborted();const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>TEXT_MAX)throw failure('RESPONSE_TOO_LARGE','Decompressed NGrams file exceeds byte bound.');text+=decoder.decode(value,{stream:true});}
  return text+decoder.decode();
 }finally{reader.cancel().catch(()=>{});}
}
async function dataset(read,url,reserveMs=0){
 const run=currentRun(),remaining=run?run.deadlineAt-Date.now()-reserveMs:7000;
 if(remaining<250)throw failure('DEADLINE_EXCEEDED','Reserved fallback time reached.');
 const res=await read(url,{binary:true,headers:{'Accept-Encoding':'identity'},pinnedOrigin:'https://data.gdeltproject.org',timeoutMs:Math.min(7000,remaining),maxBytes:COMPRESSED_MAX});
 if(!res.ok&&res.ok!==undefined)throw Object.assign(failure('UPSTREAM_HTTP','GDELT dataset request failed.'),{status:res.status});
 if(res.clipped)throw failure('RESPONSE_TOO_LARGE','Dataset response was clipped.');
 return unzip(res.body);
}
function batchTimes(args,now,span){
 const earliest=now-span;
 if(args.batches!==undefined){
  if(!Array.isArray(args.batches)||args.batches.length<1||args.batches.length>6)throw failure('INVALID_ARGUMENT','Specify one to six GDELT minute timestamps.');
  const times=args.batches.map(stampTime);
  if(times.some(t=>!Number.isFinite(t)||t<earliest||t>now))throw failure('INVALID_ARGUMENT','Explicit batches must be real minute timestamps inside the requested time span.');
  return [...new Set(times)];
 }
 // Legacy ingest is bursty around 15-minute heartbeats; samples cover recent
 // adjacent minutes and older strata, and are never described as full coverage.
 let anchor=Math.floor((now-300000)/900000)*900000+60000;
 if(anchor>now-300000)anchor-=900000;
 return [...new Set([anchor,anchor-60000,anchor-900000,...[0.25,0.5,0.9].map(f=>Math.floor((now-span*f)/900000)*900000+60000)])]
  .filter(t=>t>=earliest&&t<=now).slice(0,args.max_batches||6);
}
export async function gdeltNgrams(read,args){
 if(args.max_batches!==undefined&&(!Number.isInteger(args.max_batches)||args.max_batches<1||args.max_batches>6))throw failure('INVALID_ARGUMENT','Internal max_batches must be one to six.');
 if(args.reserve_ms!==undefined&&(!Number.isInteger(args.reserve_ms)||args.reserve_ms<0||args.reserve_ms>45000))throw failure('INVALID_ARGUMENT','Internal reserve_ms must be zero to 45000.');
 const reserveMs=args.reserve_ms||0;
 const clauses=ngramClauses(args.query),timespan=args.timespan||'7d',span=spanMs(timespan),now=Date.now();
 const limit=Math.max(1,Math.min(20,Number.isInteger(args.limit)?args.limit:10));
 const times=batchTimes(args,now,span),results=[],errors=[],files=[],missing=[],seen=new Set();
 const run=currentRun(),previousDeadline=run?.onDeadline;
 const snapshot=()=>({provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results:[...results],errors:[...errors],partial:true,
  coverage:{mode:'article_body_ngrams',complete:false,requested_timespan:timespan,requested_batches:times.map(stamp),files_read:[...files],missing_batches:[...missing],
   sampling_strategy:args.batches?'explicit_batches':'recent_then_stratified',matched_fields:['article_body_quadgrams'],language_filter:args.language||null,limit_reached:results.length>=limit},
  retrieved_at:new Date().toISOString(),note:'Sampled official non-consumptive GDELT quadgram histograms. All query clauses must match in the same document and batch; quoted phrases match within one quadgram. No full article text or full-window coverage. Zero sampled matches does not establish no coverage. seen_at is the dataset batch time; article_date_unverified is not a confirmed publication date.'});
 const ownDeadline=()=>{const value=snapshot();value.errors.push({provider:'gdelt',endpoint:'ngrams',code:'DEADLINE_EXCEEDED'});return value;};
 if(run&&!previousDeadline)run.onDeadline=ownDeadline;
 try{
 for(const time of times){
  if(results.length>=limit)break;
  const run=currentRun();if(run&&(run.signal.aborted||run.deadlineAt-Date.now()<reserveMs+1500)){errors.push({provider:'gdelt',endpoint:'ngrams',code:'DEADLINE_EXCEEDED'});break;}
  const id=stamp(time),ngramsUrl=ROOT+id+'.ngrams.txt.gz',tocUrl=ROOT+id+'.toc.json.gz';
  try{
   const matches=matchNgramRows(await dataset(read,ngramsUrl,reserveMs),clauses);
   if(!matches.size){files.push({batch:id,source_url:ngramsUrl,matching_document_ids:0,toc_read:false});continue;}
   const toc=await dataset(read,tocUrl,reserveMs);let valid=0;
   for(const line of toc.split(/\r?\n/)){
    if(!line.trim())continue;let row;
    try{row=JSON.parse(line);}catch{throw failure('INVALID_RESPONSE','Malformed GDELT TOC JSON.');}
    if(!row||!Number.isSafeInteger(row.ID)||row.ID<0||typeof row.url!=='string')throw failure('INVALID_RESPONSE','Invalid GDELT TOC document identity.');
    valid++;const match=matches.get(String(row.ID));if(!match||!languageMatches(row.lang,args.language))continue;
    let url;try{url=publicUrl(row.url);}catch{continue;}
    if(seen.has(url))continue;seen.add(url);
    results.push({url,title:String(row.title||'').slice(0,300),language:row.lang||null,domain:new URL(url).hostname,
     seen_at:new Date(time).toISOString(),article_date_unverified:row.date||null,
     matched_quadgrams:match.quadgrams,matched_fields:['article_body_quadgrams'],source_url:ngramsUrl,toc_url:tocUrl,batch:id,document_id:row.ID});
    if(results.length>=limit)break;
   }
   if(!valid)throw failure('INVALID_RESPONSE','GDELT TOC contains no valid documents.');
   files.push({batch:id,source_url:ngramsUrl,toc_url:tocUrl,matching_document_ids:matches.size,toc_read:true});
  }catch(e){
   if(e?.status===404){missing.push(id);continue;}
   errors.push({provider:'gdelt',endpoint:'ngrams',batch:id,code:e?.code||'DATASET_FAILED',...(Number.isInteger(e?.status)?{http_status:e.status}:{}),...(e?.retryAfter?{retry_after:String(e.retryAfter).slice(0,100)}:{})});
   if(e?.status===429||e?.code==='PROVIDER_COOLDOWN'||e?.code==='BUDGET_EXHAUSTED'||e?.code==='DEADLINE_EXCEEDED')break;
  }
 }
 if(!files.length)errors.push({provider:'gdelt',endpoint:'ngrams',code:'NO_DATASET_FILES_READ'});
 return snapshot();
 }finally{if(run&&run.onDeadline===ownDeadline)run.onDeadline=previousDeadline;}
}
