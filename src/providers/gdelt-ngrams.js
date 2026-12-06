import {createGunzip,constants as zlibConstants} from 'node:zlib';
import {Readable} from 'node:stream';
import {publicUrl,failure} from '../core/http.js';
import {currentRun,endCode} from '../core/deadline.js';
import {newsCollector,knownMissing,rememberMissing,forgetMissing} from './gdelt-local.js';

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
// Return -1 for an empty line, 0 for a valid row, 1 when a DOCID first
// satisfies every clause. Keep only bounded matching state, never full bodies.
function addNgramLine(line,clauses,matches,needles=clauses.flat(),eligibleIds){
 if(!line.trim())return -1;
 const row=line.replace(/\r$/,'').split('\t');
 if(row.length!==3||!/^\d+$/.test(row[0])||!/^[1-9]\d*$/.test(row[2])||!Number.isSafeInteger(Number(row[2])))throw failure('INVALID_RESPONSE','Malformed GDELT quadgram row.');
 if(eligibleIds&&!eligibleIds.has(row[0]))return 0;
 const text=normalize(row[1]);if(!text.trim())return 0;
 // Most histogram rows cannot match even one query term. Avoid Unicode token
 // arrays and clause comparisons for those rows during bounded prefix scans.
 if(!needles.some(word=>text.includes(word)))return 0;
 const tokens=text.match(/[\p{L}\p{N}]+/gu)||[];
 const found=clauses.map(c=>contains(tokens,c));if(!found.some(Boolean))return 0;
 let m=matches.get(row[0]);
 if(!m){if(matches.size>=20000)throw failure('RESPONSE_TOO_LARGE','Too many matching document IDs in one sampled batch.');m={matched:clauses.map(()=>false),quadgrams:[]};matches.set(row[0],m);}
 const before=m.matched.every(Boolean);
 found.forEach((v,i)=>{m.matched[i]||=v;});
 if(m.quadgrams.length<3&&!m.quadgrams.includes(row[1]))m.quadgrams.push(row[1].slice(0,250));
 return !before&&m.matched.every(Boolean)?1:0;
}
export function matchNgramRows(text,clauses){
 const matches=new Map(),needles=clauses.flat();let valid=0;
 for(const line of text.split(/\r?\n/)){currentRun()?.signal.throwIfAborted();if(addNgramLine(line,clauses,matches,needles)>=0)valid++;}
 if(!valid)throw failure('INVALID_RESPONSE','GDELT NGrams file contains no valid rows.');
 return new Map([...matches].filter(([,m])=>m.matched.every(Boolean)));
}
const languageNames=new Intl.DisplayNames(['en'],{type:'language'});
const languageKeys=new Map();
function languageKey(value){
 const raw=normalize(value).trim();
 if(languageKeys.has(raw))return languageKeys.get(raw);
 let key=raw;
 try{key=normalize(languageNames.of(raw)).trim();}catch{/* English language names are already canonical fallback keys. */}
 if(languageKeys.size>=256)languageKeys.clear();
 languageKeys.set(raw,key);return key;
}
function languageMatches(code,wanted){
 if(!wanted)return true;if(!code)return false;
 return languageKey(code)===languageKey(wanted);
}
async function datasetPrefix(read,url,reserveMs=0,useMissingCache=false){
 if(useMissingCache&&knownMissing(url))throw Object.assign(failure('DATASET_MISSING_CACHED','Recently unavailable GDELT file.'),{status:404,cached:true});
 const run=currentRun(),remaining=run?run.deadlineAt-Date.now()-reserveMs:7000;
 if(remaining<250)throw failure('DEADLINE_EXCEEDED','Reserved fallback time reached.');
 let res;try{res=await read(url,{binary:true,allowPartial:true,headers:{'Accept-Encoding':'identity'},pinnedOrigin:'https://data.gdeltproject.org',timeoutMs:Math.min(7000,remaining),maxBytes:COMPRESSED_MAX});}catch(e){if(e?.status===404)rememberMissing(url);throw e;}
 if(res.status===404)rememberMissing(url);else if(res.ok!==false)forgetMissing(url);
 if(!res.ok&&res.ok!==undefined)throw Object.assign(failure('UPSTREAM_HTTP','GDELT dataset request failed.'),{status:res.status});
 if(!(res.body instanceof Uint8Array)||res.body.byteLength>COMPRESSED_MAX)throw failure('RESPONSE_TOO_LARGE','Compressed dataset exceeds byte bound.');
 if(res.body[0]!==31||res.body[1]!==139)throw failure('INVALID_RESPONSE','GDELT dataset must be gzip encoded.');
 return res;
}
// Stream complete lines from a bounded compressed prefix. A clipped gzip may
// end before its trailer: already decoded lines remain useful search evidence,
// but no integrity/full-file-completeness claim is made for a prefix scan.
async function scanLines(res,onLine,reserveMs=0){
 // Workers' DecompressionStream can discard buffered output when an
 // intentionally clipped gzip ends early. Node zlib's documented flush mode
 // preserves the decoded prefix; complete files still require normal CRC/EOF.
 const source=Readable.from([res.body]);
 const gunzip=createGunzip({finishFlush:res.clipped?zlibConstants.Z_SYNC_FLUSH:zlibConstants.Z_FINISH});
 const reader=Readable.toWeb(source.pipe(gunzip)).getReader();
 const decoder=new TextDecoder('utf-8',{fatal:true});
 let pending='',size=0,lines=0,reason='complete',done=false;
 const consume=text=>{
  pending+=text;
  let begin=0,end;
  while((end=pending.indexOf('\n',begin))>=0){
   const line=pending.slice(begin,end).replace(/\r$/,'');begin=end+1;
   if(line.length>65536)throw failure('RESPONSE_TOO_LARGE','Dataset line exceeds byte bound.');
   lines++;if(onLine(line)===false){pending='';return false;}
  }
  pending=pending.slice(begin);
  if(pending.length>65536)throw failure('RESPONSE_TOO_LARGE','Dataset line exceeds byte bound.');
  return true;
 };
 try{
  while(true){
   const run=currentRun();run?.signal.throwIfAborted();
   if(run&&run.deadlineAt-Date.now()<reserveMs+100){reason='fallback_time_reserved';break;}
   let chunk;
   try{chunk=await reader.read();}catch(error){
    if(res.clipped){reason='truncated_gzip_prefix';break;}
    throw failure('INVALID_RESPONSE','Invalid GDELT gzip dataset.');
   }
   if(chunk.done){done=true;break;}
   const remaining=TEXT_MAX-size,part=chunk.value.subarray(0,remaining);size+=part.byteLength;
   if(!consume(decoder.decode(part,{stream:true}))){reason='candidate_limit';break;}
   if(part.byteLength<chunk.value.byteLength||size>=TEXT_MAX){reason='decompressed_byte_bound';break;}
  }
  if(done&&!res.clipped){
   if(!consume(decoder.decode()))reason='candidate_limit';
   else if(pending.trim()){lines++;if(onLine(pending.replace(/\r$/,''))===false)reason='candidate_limit';}
  }else if(done&&res.clipped&&reason==='complete')reason='compressed_prefix_bound';
 }finally{reader.cancel().catch(()=>{});source.destroy();gunzip.destroy();}
 return {compressed_bytes:res.body.byteLength,decompressed_bytes:size,complete_lines:lines,response_clipped:!!res.clipped,
  sampled_prefix:reason!=='complete',stop_reason:reason,gzip_integrity_verified:done&&!res.clipped};
}
async function scanNgrams(read,url,clauses,limit,reserveMs,eligibleIds,useMissingCache){
 const res=await datasetPrefix(read,url,reserveMs,useMissingCache),matches=new Map(),needles=clauses.flat();let complete=0,valid=0;
 const candidateLimit=Math.min(80,Math.max(20,4*limit));
 const scan=await scanLines(res,line=>{
  const added=addNgramLine(line,clauses,matches,needles,eligibleIds);if(added>=0)valid++;
  if(added===1)complete++;
  return complete<candidateLimit;
 },reserveMs);
 if(!valid)throw failure(scan.stop_reason==='fallback_time_reserved'?'DEADLINE_EXCEEDED':'INVALID_RESPONSE','GDELT NGrams prefix contains no complete valid rows.');
 return {matches:new Map([...matches].filter(([,m])=>m.matched.every(Boolean))),scan};
}
function tocRow(line){
 if(!line.trim())return null;let row;
 try{row=JSON.parse(line);}catch{throw failure('INVALID_RESPONSE','Malformed GDELT TOC JSON.');}
 if(!row||!Number.isSafeInteger(row.ID)||row.ID<0||typeof row.url!=='string')throw failure('INVALID_RESPONSE','Invalid GDELT TOC document identity.');
 return row;
}
function boundedTocRow(row){
 if(row.url.length>2048)return null;
 let url;try{url=publicUrl(row.url);}catch{return null;}
 return {ID:row.ID,url,title:String(row.title||'').slice(0,300),lang:typeof row.lang==='string'?row.lang.slice(0,64):null,date:typeof row.date==='string'?row.date.slice(0,100):null};
}
async function languageToc(read,url,language,reserveMs,useMissingCache){
 const res=await datasetPrefix(read,url,reserveMs,useMissingCache),rows=new Map();let valid=0;
 const scan=await scanLines(res,line=>{
  const row=tocRow(line);if(!row)return true;valid++;
  if(!languageMatches(row.lang,language))return true;
  const value=boundedTocRow(row);if(!value)return true;
  const id=String(value.ID);
  if(rows.has(id)&&rows.get(id).url!==value.url)throw failure('INVALID_RESPONSE','Conflicting GDELT TOC document identity.');
  rows.set(id,value);
  // This bounds retained language metadata independently of file size.
  return rows.size<4096;
 },reserveMs);
 if(!valid)throw failure(scan.stop_reason==='fallback_time_reserved'?'DEADLINE_EXCEEDED':'INVALID_RESPONSE','GDELT TOC prefix contains no complete valid documents.');
 return {rows,scan:{...scan,retained_document_limit:4096}};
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
 const times=batchTimes(args,now,span),errors=[],files=[],missing=[],cachedMissing=[];let collector=newsCollector(clauses,limit),useMissingCache=!args.batches;
 const run=currentRun(),previousDeadline=run?.onDeadline;
 const snapshot=()=>({provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results:collector.results(),errors:[...errors],partial:true,
  coverage:{mode:'article_body_ngrams',complete:false,requested_timespan:timespan,requested_batches:times.map(stamp),files_read:[...files],missing_batches:[...missing],cached_missing_batches:[...cachedMissing],ranking:"title_clause_overlap",duplicates_suppressed:files.reduce((sum,f)=>sum+(f.duplicates_suppressed||0),0),
   sampling_strategy:args.batches?'explicit_batches':'recent_then_stratified',matched_fields:['article_body_quadgrams'],language_filter:args.language||null,limit_reached:collector.enough,sampled_prefix:files.some(f=>f.ngrams_scan?.sampled_prefix||f.toc_scan?.sampled_prefix)},
  retrieved_at:new Date().toISOString(),note:'Sampled official non-consumptive GDELT quadgram histograms. All query clauses must match in the same document and batch; quoted phrases match within one quadgram. No full article text or full-window coverage. Files may be sampled as bounded gzip prefixes; coverage records scan bytes, stop reason and whether gzip integrity was verified. Zero sampled matches does not establish no coverage. seen_at is the dataset batch time; article_date_unverified is not a confirmed publication date.'});
 const ownDeadline=()=>{const value=snapshot();value.errors.push({provider:'gdelt',endpoint:'ngrams',code:endCode(run)});return value;};
 if(run&&!previousDeadline)run.onDeadline=ownDeadline;
 try{
 for(const time of times){
  if(collector.enough)break;
  const run=currentRun();if(run&&(run.signal.aborted||run.deadlineAt-Date.now()<reserveMs+1500)){errors.push({provider:'gdelt',endpoint:'ngrams',code:'DEADLINE_EXCEEDED'});break;}
  const id=stamp(time),ngramsUrl=ROOT+id+'.ngrams.txt.gz',tocUrl=ROOT+id+'.toc.json.gz';
  if(useMissingCache&&(knownMissing(ngramsUrl)||knownMissing(tocUrl))){missing.push(id);cachedMissing.push(id);continue;}
  try{
   // A language filter must be applied before the histogram candidate cap:
   // otherwise early matches in another language could hide later valid IDs.
   const languageIndex=args.language?await languageToc(read,tocUrl,args.language,reserveMs,useMissingCache):null;
   if(languageIndex&&!languageIndex.rows.size){
    files.push({batch:id,source_url:ngramsUrl,toc_url:tocUrl,matching_document_ids:0,toc_read:true,ngrams_read:false,language_prefilter:true,qualifying_document_ids:0,toc_scan:languageIndex.scan});
    continue;
   }
   const {matches,scan:ngramsScan}=await scanNgrams(read,ngramsUrl,clauses,limit,reserveMs,languageIndex?.rows,useMissingCache);
   if(!matches.size){
    files.push({batch:id,source_url:ngramsUrl,...(languageIndex?{toc_url:tocUrl,toc_scan:languageIndex.scan,language_prefilter:true,qualifying_document_ids:languageIndex.rows.size}:{}),matching_document_ids:0,toc_read:!!languageIndex,ngrams_scan:ngramsScan});
    continue;
   }
   const batchCollector=newsCollector(clauses,limit,collector.candidates()),matchedCount=matches.size;
   const append=(row,match)=>{
    const value=boundedTocRow(row);if(!value)return;
    batchCollector.add({url:value.url,title:value.title,language:value.lang,domain:new URL(value.url).hostname,
     seen_at:new Date(time).toISOString(),article_date_unverified:value.date,
     matched_quadgrams:match.quadgrams,matched_fields:['article_body_quadgrams'],source_url:ngramsUrl,toc_url:tocUrl,batch:id,document_id:value.ID});
   };
   let tocScan;
   if(languageIndex){
    tocScan=languageIndex.scan;
    for(const [docId,match]of matches){
     append(languageIndex.rows.get(docId),match);
     if(batchCollector.strongEnough||batchCollector.full)break;
    }
   }else{
    const tocRes=await datasetPrefix(read,tocUrl,reserveMs,useMissingCache);let valid=0,remaining=matches.size;
    tocScan=await scanLines(tocRes,line=>{
     const row=tocRow(line);if(!row)return true;valid++;
     const match=matches.get(String(row.ID));if(!match)return true;
     matches.delete(String(row.ID));remaining--;append(row,match);
     return remaining>0&&!batchCollector.strongEnough&&!batchCollector.full;
    },reserveMs);
    if(!valid)throw failure('INVALID_RESPONSE','GDELT TOC prefix contains no complete valid documents.');
   }
   // Commit results only after both bounded scans succeed. A malformed later
   // TOC row must not leave untracked results from an unsuccessful batch.
   files.push({batch:id,source_url:ngramsUrl,toc_url:tocUrl,matching_document_ids:matchedCount,duplicates_suppressed:batchCollector.duplicates,toc_read:true,ngrams_scan:ngramsScan,toc_scan:tocScan,...(languageIndex?{language_prefilter:true,qualifying_document_ids:languageIndex.rows.size}:{})});
   collector=batchCollector;
  }catch(e){
   if(e?.status===404){missing.push(id);if(e.cached)cachedMissing.push(id);continue;}
   errors.push({provider:'gdelt',endpoint:'ngrams',batch:id,code:e?.code||'DATASET_FAILED',...(Number.isInteger(e?.status)?{http_status:e.status}:{}),...(e?.retryAfter?{retry_after:String(e.retryAfter).slice(0,100)}:{})});
   if(e?.status===429||e?.code==='PROVIDER_COOLDOWN'||e?.code==='BUDGET_EXHAUSTED'||e?.code==='DEADLINE_EXCEEDED')break;
  }
 }
 if(!files.length)errors.push({provider:'gdelt',endpoint:'ngrams',code:'NO_DATASET_FILES_READ'});
 return snapshot();
 }finally{if(run&&run.onDeadline===ownDeadline)run.onDeadline=previousDeadline;}
}
