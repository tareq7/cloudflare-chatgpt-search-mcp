import {load} from 'cheerio';
import {publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
import {commonCrawlDirect,crawlKey,retryableArchive,providerError} from './archive-fallbacks.js';

const INDEX='https://index.commoncrawl.org', DATA='https://data.commoncrawl.org';
const COLLECTION=/^CC-MAIN-\d{4}-\d{2}$/;
const left=()=>currentRun()?currentRun().deadlineAt-Date.now():60000;
const parse=raw=>{try{return JSON.parse(raw);}catch{throw failure('INVALID_RESPONSE','Malformed Common Crawl JSON.');}};
const integer=(value,min,max,name)=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<min||n>max)throw failure('INVALID_ARGUMENT','Invalid '+name+'.');return n;};
function ids(value){
 if(!Array.isArray(value)||value.length<1||value.length>3||value.some(x=>typeof x!=='string'||!COLLECTION.test(x)))throw failure('INVALID_COLLECTION','Specify one to three Common Crawl collection IDs.');
 return [...new Set(value)];
}
async function collections(read,args,errors){
 if(args.cursor)return ids(args.cursor.collections);
 if(args.collections)return ids(args.collections);
 if(args.collection)return ids([args.collection]);
 try{
  const rows=parse((await read(INDEX+'/collinfo.json',{timeoutMs:5000,maxBytes:300000})).text);
  if(!Array.isArray(rows))throw failure('INVALID_RESPONSE','Common Crawl catalog is not an array.');
  const found=[...new Set(rows.map(r=>r?.id).filter(id=>COLLECTION.test(id||'')))].sort().reverse().slice(0,3);
  if(!found.length)throw failure('INVALID_COLLECTION','No Common Crawl collections in catalog.');
  return found;
 }catch(e){
  if(!retryableArchive(e)||e?.status===429)throw e;
  errors.push({provider:'common_crawl',endpoint:'catalog',...providerError(e)});
  const raw=(await read(DATA+'/cc-index/collections/index.html',{timeoutMs:5000,maxBytes:300000})).text;
  const found=[...new Set(raw.match(/CC-MAIN-\d{4}-\d{2}/g)||[])].sort().reverse().slice(0,3);
  if(!found.length)throw failure('INVALID_COLLECTION','No Common Crawl collections in official listing.');
  return found;
 }
}
function capture(raw,target,collection,source){
 if(String(raw.status)!=='200'||! /^\d{14}$/.test(raw.timestamp||''))return null;
 const url=publicUrl(raw.url);
 if(crawlKey(url)!==crawlKey(target))return null;
 const file=String(raw.filename||'');
 if(!file.startsWith('crawl-data/'+collection+'/')||!/^crawl-data\/CC-MAIN-\d{4}-\d{2}\/[A-Za-z0-9._/-]+\.warc\.gz$/.test(file)||file.split('/').some(x=>x==='..'||x==='.'))return null;
 const offset=integer(raw.offset,0,Number.MAX_SAFE_INTEGER,'capture offset'),length=integer(raw.length,1,Number.MAX_SAFE_INTEGER,'capture length');
 if(!Number.isSafeInteger(offset+length))return null;
 return {provider:'common_crawl',url,capture_at:raw.timestamp,collection,digest:raw.digest||null,warc_file:file,offset:String(offset),length:String(length),source_url:source,index_method:'cdx_api'};
}

// page_size counts ZipNum compressed blocks, not result rows. Never use a CDX
// row limit with page iteration: that would silently discard the tail of a page.
export async function commonCrawlSearch(read,target,args={}){
 target=publicUrl(target);
 if(args.collection!==undefined&&args.collections!==undefined)throw failure('INVALID_ARGUMENT','collection and collections are mutually exclusive.');
 const n=integer(args.limit??10,1,20,'result limit'),maxPages=integer(args.max_pages??3,1,4,'page budget');
 const errors=[],results=[],examined=[],seen=new Set();
 let chosen;
 try{chosen=await collections(read,args,errors);}catch(e){return {results,errors:[...errors,{provider:'common_crawl',endpoint:'catalog',...providerError(e)}],coverage:{mode:'unavailable',complete:false,next_cursor:null}};}
 const cursor=args.cursor;
 const pageSize=integer(cursor?.page_size??args.page_size??1,1,5,'page size');
 if(cursor&&(cursor.target!==target||args.collections&&JSON.stringify(ids(args.collections))!==JSON.stringify(chosen)||args.collection&&(chosen.length!==1||chosen[0]!==args.collection)||args.page_size&&args.page_size!==pageSize))throw failure('INVALID_CURSOR','Cursor does not match the archive query.');
 let ci=integer(cursor?.collection_index??0,0,chosen.length-1,'collection position'),page=integer(cursor?.page??0,0,1000000,'page'),rowOffset=integer(cursor?.row_offset??0,0,1000000,'row offset'),pagesRead=0,fallback=false;
 const pageCounts=new Map();
 const next=()=>({target,collections:chosen,collection_index:ci,page,row_offset:rowOffset,page_size:pageSize});
 while(ci<chosen.length&&results.length<n&&pagesRead<maxPages&&left()>3000){
  const collection=chosen[ci],base=INDEX+'/'+collection+'-index';
  const query={url:target.replace(/^https?:\/\//,''),output:'json',filter:'status:200',pageSize:String(pageSize)};
  const source=(extra={})=>base+'?'+new URLSearchParams({...query,...extra});
  let pageCount;
  try{
   pageCount=pageCounts.get(collection);
   if(pageCount===undefined){const meta=parse((await read(source({showNumPages:'true'}),{timeoutMs:6500,maxBytes:65536})).text);pageCount=integer(meta.pages,0,1000000,'upstream page count');pageCounts.set(collection,pageCount);}
   if(page>=pageCount){ci++;page=0;rowOffset=0;continue;}
   const response=await read(source({page:String(page)}),{timeoutMs:6500,maxBytes:3*1024*1024});
   const lines=response.text.split(/\r?\n/).filter(Boolean);
   if(rowOffset>lines.length)throw failure('INVALID_CURSOR','Cursor row exceeds archive page.');
   pagesRead++;
   examined.push({collection,page,page_size:pageSize,total_pages:pageCount,rows:lines.length});
   let malformed=null;
   while(rowOffset<lines.length){
    // Malformed rows are recorded (once per page) and skipped so the cursor cannot stall on them.
    let raw;try{raw=parse(lines[rowOffset]);}catch(e){if(malformed)malformed.malformed_rows++;else errors.push(malformed={provider:'common_crawl',collection,page,row_offset:rowOffset,endpoint:'cdx_api',...providerError(e),malformed_rows:1});rowOffset++;continue;}
    rowOffset++;let row;
    try{row=capture(raw,target,collection,source({page:String(page)}));}catch{row=null;}
    if(!row)continue;
    const id=row.collection+' '+row.url+' '+row.capture_at;
    if(!seen.has(id)){seen.add(id);results.push(row);}
    if(results.length>=n)break;
   }
   if(rowOffset>=lines.length){page++;rowOffset=0;if(page>=pageCount){ci++;page=0;}}
  }catch(e){
   if(e?.code==='INVALID_CURSOR')throw e;
   // The index server answers 404 when an exact URL has no captures in a collection.
   if(e?.status===404){examined.push({collection,page,page_size:pageSize,rows:0,no_captures:true});ci++;page=0;rowOffset=0;continue;}
   errors.push({provider:'common_crawl',collection,page,endpoint:'cdx_api',...providerError(e)});
   // A direct index sample is a distinct degraded mode, never a continuation of
   // CDX pagination. Preserve the cursor so the caller can resume the API later.
   if(!cursor&&page===0&&rowOffset===0&&retryableArchive(e)&&e?.status!==429&&e?.cooldownReason!=='rate_limited'&&left()>8000){
    try{
     const data=await commonCrawlDirect(read,target,collection,n-results.length);
     for(const row of data.results){const id=row.collection+' '+row.url+' '+row.capture_at;if(!seen.has(id)){seen.add(id);results.push(row);}}
     examined.push({...data.coverage,collection});fallback=true;
    }catch(f){errors.push({provider:'common_crawl',collection,endpoint:'direct_cdxj',...providerError(f)});}
   }
   break;
  }
 }
 const finished=ci>=chosen.length;
 return {results,errors,coverage:{mode:fallback?'direct_cdxj':'cdx_api',collections:chosen,pages_read:pagesRead,page_size:pageSize,examined,complete:finished&&!fallback&&!errors.length,limit_reached:results.length>=n,next_cursor:finished?null:next(),scope:'selected collections and exact canonical URL only',note:'Pagination cursors bind target, collections and page size. Direct CDXJ fallback remains partial and does not advance the API cursor.'}};
}

async function decompress(bytes,format,max){
 let reader;
 try{reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format)).getReader();}
 catch{throw failure('UNSUPPORTED_ENCODING','Archived compression format is unsupported.');}
 const chunks=[];let size=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)throw failure('RESPONSE_TOO_LARGE','Archived decompressed content exceeds byte bound.');chunks.push(value);}
 }catch(e){if(e?.code==='RESPONSE_TOO_LARGE')throw e;throw failure('INVALID_WARC','Archived compressed stream is invalid.');}
 finally{reader.cancel().catch(()=>{});}
 const output=new Uint8Array(size);let pos=0;for(const chunk of chunks){output.set(chunk,pos);pos+=chunk.length;}return output;
}
function headerEnd(bytes,start=0,max=65536){
 const end=Math.min(bytes.length,start+max);
 for(let i=start;i+3<end;i++)if(bytes[i]===13&&bytes[i+1]===10&&bytes[i+2]===13&&bytes[i+3]===10)return i;
 throw failure('INVALID_WARC','Archived headers are missing or exceed the header bound.');
}
function headers(bytes,start,end,warc=false){
 // WARC1.0/1.1 permits UTF-8 field values (IIPC WARC specification).
 // HTTP obs-text remains opaque octets; WHATWG latin1 is windows-1252,
 // so decode HTTP headers byte-for-code-point instead of corrupting C1 bytes.
 const raw=bytes.subarray(start,end);
 const text=warc?new TextDecoder('utf-8').decode(raw):Array.from(raw,b=>String.fromCharCode(b)).join('');
 const lines=text.split('\r\n');
 const first=lines.shift(),values=new Map();
 for(const line of lines){
  const p=line.indexOf(':');if(p<1||/^[ \t]/.test(line))throw failure('INVALID_WARC','Malformed archived header.');
  const name=line.slice(0,p).toLowerCase(),value=line.slice(p+1).trim();
  if(!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)||values.has(name)&&['content-length','transfer-encoding','content-type','content-encoding','warc-type','warc-target-uri'].includes(name))throw failure('INVALID_WARC','Duplicate structural or invalid archived header.');
  values.set(name,values.has(name)?values.get(name)+', '+value:value);
 }
 return {first,values};
}
function unchunk(bytes){
 const chunks=[];let pos=0,size=0;
 while(pos<bytes.length){
  let end=pos;while(end+1<bytes.length&&!(bytes[end]===13&&bytes[end+1]===10))end++;
  if(end-pos>256||end+1>=bytes.length)throw failure('INVALID_WARC','Invalid archived chunk header.');
  const raw=new TextDecoder().decode(bytes.subarray(pos,end)).split(';')[0];
  if(!/^[0-9a-f]+$/i.test(raw))throw failure('INVALID_WARC','Invalid archived chunk length.');
  const n=parseInt(raw,16);pos=end+2;
  if(!Number.isSafeInteger(n)||n>bytes.length-pos)throw failure('INVALID_WARC','Truncated archived chunk.');
  if(n===0){
   const rest=new TextDecoder().decode(bytes.subarray(pos));
   if(rest!=='\r\n'&&!/^(?:[A-Za-z0-9-]+:[^\r\n]*\r\n)+\r\n$/.test(rest))throw failure('INVALID_WARC','Invalid archived chunk trailer.');
   const output=new Uint8Array(size);let offset=0;for(const part of chunks){output.set(part,offset);offset+=part.length;}return output;
  }
  if(bytes[pos+n]!==13||bytes[pos+n+1]!==10)throw failure('INVALID_WARC','Missing archived chunk terminator.');
  chunks.push(bytes.subarray(pos,pos+n));size+=n;pos+=n+2;
 }
 throw failure('INVALID_WARC','Missing terminal archived chunk.');
}
export async function extractWarc(read,capture,maxChars=6000){
 const target=publicUrl(capture.url),collection=String(capture.collection||''),file=String(capture.warc_file||'');
 if(!COLLECTION.test(collection)||!file.startsWith('crawl-data/'+collection+'/')||!/^crawl-data\/CC-MAIN-\d{4}-\d{2}\/[A-Za-z0-9._/-]+\.warc\.gz$/.test(file)||file.split('/').some(x=>x==='..'||x==='.'))throw failure('INVALID_WARC_REFERENCE','Only official Common Crawl WARC files are allowed.');
 const offset=integer(capture.offset,0,Number.MAX_SAFE_INTEGER,'WARC offset'),length=integer(capture.length,1,4*1024*1024,'WARC length'),end=offset+length-1;
 integer(end,offset,Number.MAX_SAFE_INTEGER,'WARC range end');maxChars=integer(maxChars,1000,12000,'content character limit');
 const source=DATA+'/'+file,options={binary:true,headers:{Range:'bytes='+offset+'-'+end,'Accept-Encoding':'identity'},cache:'no-store',timeoutMs:9000,maxBytes:length,pinnedOrigin:DATA};
 // Range-specific key avoids a CDN accidentally serving a cached whole object.
 const res=await read(source+'?mcp_range='+offset+'-'+end,options);
 const m=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range')||'');
 if(res.status!==206||!m||Number(m[1])!==offset||Number(m[2])!==end||!Number.isSafeInteger(Number(m[3]))||Number(m[3])<=end||!(res.body instanceof Uint8Array)||res.body.byteLength!==length)throw failure('INVALID_RANGE','Archive did not return the exact WARC byte range.');
 if(res.body[0]!==31||res.body[1]!==139)throw failure('INVALID_WARC','Expected a gzip-compressed WARC record.');
 const bytes=await decompress(res.body,'gzip',12*1024*1024),wend=headerEnd(bytes),warc=headers(bytes,0,wend,true);
 if(!/^WARC\/1\.[01]$/.test(warc.first)||warc.values.get('warc-type')!=='response')throw failure('UNSUPPORTED_WARC','Archive record is not a WARC HTTP response.');
 let recorded;try{recorded=publicUrl(warc.values.get('warc-target-uri'));}catch{throw failure('INVALID_WARC','Archive target URL is missing.');}
 if(recorded!==target)throw failure('WARC_TARGET_MISMATCH','Archive record does not match the capture URL.');
 if(!/^application\/http(?:\s*;|$)/i.test(warc.values.get('content-type')||''))throw failure('UNSUPPORTED_WARC','Archive record is not application/http.');
 const rawLength=warc.values.get('content-length');
 if(!/^\d+$/.test(rawLength||''))throw failure('INVALID_WARC','Missing archive record length.');
 const blockLength=Number(rawLength),start=wend+4;
 if(!Number.isSafeInteger(blockLength)||blockLength<1||start+blockLength>bytes.length)throw failure('INVALID_WARC','Archive record payload is truncated.');
 if(bytes.subarray(start+blockLength).some(b=>b!==13&&b!==10))throw failure('INVALID_WARC','Unexpected additional archive records.');
 const block=bytes.subarray(start,start+blockLength),hend=headerEnd(block),http=headers(block,0,hend);
 if(!/^HTTP\/1\.[01] 200(?: |$)/.test(http.first))throw failure('UNSUPPORTED_HTTP_STATUS','Only archived HTTP 200 responses can be extracted.');
 const mime=(http.values.get('content-type')||'').split(';')[0].trim().toLowerCase();
 if(!['text/html','application/xhtml+xml','text/plain','application/json','application/xml','text/xml'].includes(mime))throw failure('UNSUPPORTED_CONTENT_TYPE','Archived content type is not supported text.');
 let body=block.subarray(hend+4);
 const transfer=http.values.get('transfer-encoding');
 if(transfer){
  if(transfer.toLowerCase()!=='chunked'||http.values.has('content-length'))throw failure('UNSUPPORTED_ENCODING','Ambiguous or unsupported archived transfer encoding.');
  body=unchunk(body);
 }else if(http.values.has('content-length')){
  const value=http.values.get('content-length');
  if(!/^\d+$/.test(value)||Number(value)!==body.length)throw failure('INVALID_WARC','Archived HTTP body length does not match.');
 }
 const encoding=(http.values.get('content-encoding')||'identity').toLowerCase();
 if(encoding==='gzip'||encoding==='deflate')body=await decompress(body,encoding,8*1024*1024);
 else if(encoding!=='identity')throw failure('UNSUPPORTED_ENCODING','Archived content encoding is unsupported.');
 let charset=/charset\s*=\s*["']?([^;"'\s]+)/i.exec(http.values.get('content-type')||'')?.[1];
 if(!charset){
  // Without an HTTP charset, honour the document's own <meta> or XML declaration (HTML prescan bound).
  const head=new TextDecoder('latin1').decode(body.subarray(0,4096));
  const meta=mime.includes('html')?/<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i.exec(head)?.[1]:undefined;
  const xml=mime.includes('xml')?/^\s*<\?xml\b[^>]*?encoding\s*=\s*["']([A-Za-z0-9._:-]+)/i.exec(head)?.[1]:undefined;
  const sniffed=meta||xml;
  try{charset=sniffed&&!/^utf-?16/i.test(sniffed)?new TextDecoder(sniffed).encoding:'utf-8';}catch{charset='utf-8';}
 }
 let text;try{text=new TextDecoder(charset).decode(body);}catch{throw failure('UNSUPPORTED_ENCODING','Archived character encoding is unsupported.');}
 let title='',content=text;
 if(mime==='text/html'||mime==='application/xhtml+xml'){
  const $=load(text);title=$('title').first().text().replace(/\s+/g,' ').trim().slice(0,300);
  $('script,style,noscript,template,svg,nav,footer,header,aside').remove();
  content=($('main').first().text()||$('article').first().text()||$('body').text()).replace(/\s+/g,' ').trim();
 }
 return {url:target,title,content:content.slice(0,maxChars),content_type:mime,truncated:content.length>maxChars||warc.values.has('warc-truncated'),...(warc.values.has('warc-truncated')?{warc_truncated:warc.values.get('warc-truncated').slice(0,200)}:{}),extraction:'warc',collection,warc_file:file,offset:String(offset),length:String(length),source_url:source,capture_at:capture.capture_at||null,warc_date:warc.values.get('warc-date')||null,digest_verified:false,note:'Content comes from the indexed archived HTTP response. Content digests and publication dates are not independently verified.'};
}


// Keep the serialized value comfortably below MCP's duplicated text/structured
// envelope limit. Byte bounds matter for CJK and escaped characters, not only
// JavaScript character counts. All discarded content is explicitly marked.
export function boundArchiveResult(value,maxBytes=50000){
 maxBytes=integer(maxBytes,1024,50000,'archive output byte budget');
 const encoder=new TextEncoder(),size=x=>encoder.encode(JSON.stringify(x)).byteLength;
 if(size(value)<=maxBytes)return value;
 const root=JSON.parse(JSON.stringify(value));root.partial=true;root.response_truncated=true;
 const pages=(root.results||[]).flatMap(row=>row?.page&&typeof row.page.content==='string'?[{page:row.page,text:row.page.content,truncated:!!row.page.truncated}]:[]);
 const prefix=(text,n)=>{let result=text.slice(0,n);if(/[\uD800-\uDBFF]$/.test(result))result=result.slice(0,-1);return result;};
 const apply=n=>{for(const {page,text,truncated} of pages){page.content=prefix(text,n);page.truncated=truncated||page.content.length<text.length;if(page.content.length<text.length)page.response_truncated=true;else delete page.response_truncated;}};
 if(pages.length){
  let low=0,high=Math.max(...pages.map(p=>p.text.length));apply(0);
  if(size(root)<=maxBytes){
   while(low<high){const mid=Math.ceil((low+high)/2);apply(mid);if(size(root)<=maxBytes)low=mid;else high=mid-1;}
   apply(low);if(size(root)<=maxBytes)return root;
  }
 }
 // Metadata can exceed the budget independently of text. Preserve a prefix of
 // complete records rather than returning a transport error or breaking JSON.
 const total=Array.isArray(root.results)?root.results.length:0;
 if(total){
  root.response_omitted_results=0;
  while(root.results.length&&size(root)>maxBytes){root.results.pop();root.response_omitted_results++;}
 }
 while(Array.isArray(root.errors)&&root.errors.length&&size(root)>maxBytes){root.errors.pop();root.response_omitted_errors=(root.response_omitted_errors||0)+1;}
 if(size(root)<=maxBytes)return root;
 // A malformed or unusually verbose metadata object must still be bounded.
 // Retain continuation only when it fits the same serialized byte contract.
 const minimal={target:typeof root.target==='string'?prefix(root.target,2048):undefined,results:[],errors:[],partial:true,response_truncated:true,response_omitted_results:total,note:'Archive metadata and content exceeded the response byte budget.'};
 const cursor=root.coverage?.common_crawl?.next_cursor??root.coverage?.next_cursor;
 if(cursor){const record={complete:false,next_cursor:cursor},candidate={...minimal,coverage:root.coverage?.common_crawl?{common_crawl:record}:record};if(size(candidate)<=maxBytes)return candidate;}
 if(size(minimal)<=maxBytes)return minimal;
 delete minimal.target;return minimal;
}
