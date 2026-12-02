import {getDocument} from 'unpdf/pdfjs';
import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
const MAX_BYTES=2_000_000,MAX_PAGES=32,MAX_CHARS=50000;
// Decompression-bomb bounds. A 2 MB file can declare thousands of pages and a Flate stream expands up to ~1000:1.
// Exceeding either bound fails closed (PDF_PAGE_LIMIT / PDF_DECODED_LIMIT) instead of parsing a hostile document.
const MAX_DOCUMENT_PAGES=5000,MAX_STREAM_DECODED=16*1024*1024,MAX_TOTAL_DECODED=32*1024*1024;
const SEP='\n\n\f\n\n';
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
// Only the parser's physical page sequence supplies page numbers. A PDF's
// own form feeds or printed page labels cannot create synthetic page breaks.
export function joinPages(pages,{maxChars=MAX_CHARS}={}){
 let content='',truncated=false;const map=[],unreadable=[];
 for(let i=0;i<pages.length;i++){
  if(content.length+(i?SEP.length:0)>=maxChars){truncated=true;break;}
  if(i)content+=SEP;
  const clean=String(pages[i]||'').replace(/\f/g,' ').trim();
  const text=clean,start=content.length;
  if(!clean)unreadable.push(i+1);
  const clipped=text.slice(0,maxChars-start);content+=clipped;
  if(clean&&clipped.length)map.push({page:i+1,start,end:content.length});
  if(clipped.length<text.length){truncated=true;break;}
 }
 return {content,map,unreadable_pages:unreadable,truncated};
}
export function pagesForSpan(map,start,end){
 const matches=map.filter(p=>p.start<end&&p.end>start);
 if(!matches.length)return {};
 return {page_start:matches[0].page,page_end:matches.at(-1).page,cross_page:matches[0].page!==matches.at(-1).page,page_basis:'physical_pdf_page_index'};
}
// PDF.js emits one item per text run, so a word may be split across runs
// ('lat'+'ency'). Insert a separator only when geometry or EOL says one exists.
// Anything the geometry cannot order reliably (a run starting well left of where the previous one ended, right-to-left
// runs, rotated or vertical runs) is separated by a line break instead of being joined, and is reported in `notes`:
// text is never merged across such runs into a sentence the document does not contain.
const GAP_RATIO=0.15,BACKWARD_RATIO=0.5;
function runGeometry(item){
 const t=item.transform;
 if(!Array.isArray(t)||t.length<6||!Number.isFinite(item.width))return null;
 const size=Math.hypot(t[2],t[3])||Math.abs(item.height)||Math.hypot(t[0],t[1]);
 return size>0&&Number.isFinite(t[4])&&Number.isFinite(t[5])?{x:t[4],end:t[4]+item.width,y:t[5],size}:null;
}
// Axis-aligned horizontal text has no y component in its x basis vector; a tilt over ~11 degrees is rotated text.
const isRotated=item=>item.dir==='ttb'||Array.isArray(item.transform)&&Math.abs(item.transform[1])>0.2*Math.hypot(item.transform[0],item.transform[1]);
function classifyRun(item,notes){
 const rtl=item.dir==='rtl',rotated=isRotated(item);
 if(rtl)notes.add('rtl_text');
 if(rotated)notes.add('vertical_or_rotated_text');
 return {rtl,rotated};
}
function separatorBefore(prev,item,geometry,run,notes){
 if(!prev)return '';
 let sep=' ';
 if(prev.eol)sep='\n';
 else if(prev.rtl||run.rtl||prev.rotated||run.rotated)sep='\n';
 else if(geometry&&prev.geometry){
  const size=Math.max(geometry.size,prev.geometry.size);
  if(Math.abs(geometry.y-prev.geometry.y)<=size*0.5){
   const gap=geometry.x-prev.geometry.end;
   if(gap<-size*BACKWARD_RATIO){sep='\n';notes.add('backward_x_gap');}
   else sep=gap>size*GAP_RATIO?' ':'';
  }
 }
 if(sep===' '&&(/\s$/.test(prev.str)||/^\s/.test(item.str)))return '';
 if(sep==='\n'&&/\n$/.test(prev.str))return '';
 return sep;
}
// Inflate one zlib (Flate) stream, stopping as soon as the output exceeds `limit` bytes.
async function inflatedBytes(data,limit){
 const stream=new DecompressionStream('deflate'),writer=stream.writable.getWriter(),reader=stream.readable.getReader();
 // Write errors (trailing bytes after the stream end, or the reader cancelling) surface through the reader or are ignored.
 writer.closed.catch(()=>{});
 const writing=writer.write(data).then(()=>writer.close()).catch(()=>{});
 let total=0;
 try{
  for(;;){
   const {done,value}=await reader.read();if(done)break;
   total+=value.length;
   if(total>limit){await reader.cancel().catch(()=>{});break;}
  }
 }catch{/* Corrupt or truncated data is reported by the parser. */}
 await writing;
 return total;
}
// Bound decoded stream sizes before the parser sees the bytes. Streams whose first filter is FlateDecode are measured
// by actually inflating them (bounded); other filters are left to the parser's own limits.
export async function assertBoundedDecoding(bytes,{maxStream=MAX_STREAM_DECODED,maxTotal=MAX_TOTAL_DECODED,signal}={}){
 const text=new TextDecoder('latin1').decode(bytes);
 let total=0;
 for(const m of text.matchAll(/(?<!end)stream(?:\r\n|\n|\r)/g)){
  signal?.throwIfAborted();
  const dictionary=text.slice(Math.max(text.lastIndexOf('obj',m.index),m.index-4096),m.index);
  if(!/\/Filter\s*\[?\s*\/(?:FlateDecode|Fl)(?![A-Za-z])/.test(dictionary))continue;
  const start=m.index+m[0].length,end=text.indexOf('endstream',start);
  const size=await inflatedBytes(bytes.subarray(start,end<0?bytes.length:end),Math.min(maxStream,maxTotal-total));
  total+=size;
  if(size>maxStream||total>maxTotal)throw failure('PDF_DECODED_LIMIT','PDF stream data expands beyond the bounded extraction size.');
 }
}
export async function extractPdfBytes(bytes,{maxPages=MAX_PAGES,maxChars=MAX_CHARS,maxDocumentPages=MAX_DOCUMENT_PAGES,maxDecodedBytes=MAX_STREAM_DECODED,maxTotalDecodedBytes=MAX_TOTAL_DECODED,signal}={}){
 if(!(bytes instanceof Uint8Array)||bytes.length>MAX_BYTES)throw failure('PDF_BYTE_LIMIT','PDF exceeds bounded extraction size.');
 if(!new TextDecoder('ascii').decode(bytes.subarray(0,1024)).includes('%PDF-'))throw failure('PDF_INVALID','Source is not a recognizable PDF.');
 const document_sha256=hex(await crypto.subtle.digest('SHA-256',bytes));
 signal?.throwIfAborted();
 await assertBoundedDecoding(bytes,{maxStream:maxDecodedBytes,maxTotal:maxTotalDecodedBytes,signal});
 const task=getDocument({data:bytes,disableAutoFetch:true,disableStream:true,disableRange:true,useSystemFonts:false,disableFontFace:true,useWorkerFetch:false,useWasm:false,isEvalSupported:false,enableXfa:false,stopAtErrors:true,maxImageSize:4_194_304,canvasMaxAreaInBytes:4_194_304});
 // Never use PDF-embedded URLs, actions or JS. Only extract text from the byte buffer.
 const abort=()=>{task.destroy().catch(()=>{});};
 signal?.addEventListener('abort',abort,{once:true});
 try{
  const pdf=await task.promise;signal?.throwIfAborted();
  if(pdf.numPages>maxDocumentPages)throw failure('PDF_PAGE_LIMIT','PDF declares more pages than bounded extraction allows.');
  const count=Math.min(pdf.numPages,maxPages),texts=[],layout=[];
  let accumulated=0,pageTextClipped=false;
  for(let i=1;i<=count;i++){
   signal?.throwIfAborted();
   const page=await pdf.getPage(i);
   try{
    const reader=page.streamTextContent({includeMarkedContent:false}).getReader();
    let parts=[],prev=null,remaining=maxChars-accumulated;const notes=new Set();
    try{
     while(!pageTextClipped){
      signal?.throwIfAborted();
      const {done,value}=await reader.read();if(done)break;
      for(const item of value.items||[]){
       if(typeof item.str!=='string')continue;
       const geometry=runGeometry(item),run=classifyRun(item,notes),part=separatorBefore(prev,item,geometry,run,notes)+item.str;
       prev={str:item.str,eol:Boolean(item.hasEOL),geometry,...run};
       parts.push(part.slice(0,Math.max(0,remaining+1)));remaining-=part.length;
       if(remaining<0){pageTextClipped=true;break;}
      }
     }
    }finally{try{await reader.cancel(new Error('PDF text extraction finished'));}finally{reader.releaseLock();}}
    const joined=parts.join('').trim();texts.push(joined);
    if(notes.size)layout.push({page:i,flags:[...notes].sort()});
    accumulated+=joined.length+SEP.length;
   }finally{page.cleanup();}
   if(pageTextClipped||accumulated>=maxChars)break;
  }
  const joined=joinPages(texts,{maxChars});
  if(!joined.map.length)throw failure('PDF_NO_TEXT_LAYER','No extractable PDF text layer; use a page-aware OCR tool.');
  const source_truncated=pageTextClipped||joined.truncated||texts.length<pdf.numPages||joined.unreadable_pages.length>0;
  return {content:joined.content,title:'',source_page_mapping:'physical_page_index',page_map:joined.map,document_pages:pdf.numPages,mapped_pages:joined.map.length,unreadable_pages:joined.unreadable_pages,document_sha256,truncated:source_truncated,source_truncated,layout_flags:[...new Set(layout.flatMap(l=>l.flags))].sort(),layout_uncertain_pages:layout.map(l=>l.page),content_type:'application/pdf'};
 }catch(e){
  // Parser exceptions (InvalidPDFException etc.) carry no typed string code (PasswordException has a numeric one);
  // abort and typed failures pass through.
  if(typeof e?.code==='string'||signal?.aborted||e?.name==='AbortError')throw e;
  throw Object.assign(failure('PDF_PARSE_FAILED','PDF could not be parsed.'),{cause:e});
 }finally{signal?.removeEventListener('abort',abort);try{await task.destroy();}catch{/* Preserve original extraction outcome. */}}
}
export async function readPdfText(url){
 const signal=currentRun()?.signal;
 const res=await httpText(publicUrl(url),{binary:true,maxBytes:MAX_BYTES,timeoutMs:12000,allowPartial:false,headers:{Accept:'application/pdf,application/octet-stream;q=0.5'},signal});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','PDF request failed.'),{status:res.status});
 const page=await extractPdfBytes(res.body,{signal});
 return {...page,url:publicUrl(res.url)};
}
