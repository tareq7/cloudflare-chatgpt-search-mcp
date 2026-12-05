import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
import {assertSafePdfSubset} from './pdf-safe-subset.js';
import {challengeFromBytes} from '../providers/challenge-pages.js';
export {assertSafePdfSubset};
let pdfjsModule;
const loadPdfjs=()=>pdfjsModule??=import('unpdf/pdfjs');
const MAX_BYTES=2_000_000,MAX_PAGES=32,MAX_CHARS=50000;
// Native parsing is gated by assertSafePdfSubset (uncompressed, unencrypted, classic-xref PDFs only), so no stream is ever
// decoded here and a decompression bomb cannot reach the parser. PDF_DECODED_LIMIT is retired: nothing produces it any more.
// The declared page count and a wall-clock limit bound whatever the gate accepts.
const MAX_DOCUMENT_PAGES=5000,NATIVE_TIME_LIMIT_MS=5000;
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
export async function extractPdfBytes(bytes,{maxPages=MAX_PAGES,maxChars=MAX_CHARS,maxDocumentPages=MAX_DOCUMENT_PAGES,timeLimitMs=NATIVE_TIME_LIMIT_MS,signal:runSignal}={}){
 if(!(bytes instanceof Uint8Array)||bytes.length>MAX_BYTES)throw failure('PDF_BYTE_LIMIT','PDF exceeds bounded extraction size.');
 if(!new TextDecoder('ascii').decode(bytes.subarray(0,1024)).includes('%PDF-'))throw failure('PDF_INVALID','Source is not a recognizable PDF.');
 runSignal?.throwIfAborted();
 // Fail closed before the parser sees anything outside the safe subset (linear, no decoding).
 assertSafePdfSubset(bytes,{signal:runSignal});
 const document_sha256=hex(await crypto.subtle.digest('SHA-256',bytes));
 runSignal?.throwIfAborted();
 const {getDocument}=await loadPdfjs();
 runSignal?.throwIfAborted();
 // Strict wall clock for native extraction. A timeout is a typed PDF_TIME_LIMIT; an abort of the outer run keeps its own reason.
 const limit=new AbortController(),signal=limit.signal,deadline=performance.now()+timeLimitMs;let timedOut=false;
 const timeout=()=>{timedOut=true;return failure('PDF_TIME_LIMIT','Native PDF extraction exceeded its time limit.');};
 const timer=setTimeout(()=>limit.abort(timeout()),timeLimitMs);
 // The timer cannot fire while the parser only yields microtasks, so each checkpoint also compares the clock.
 const check=()=>{signal.throwIfAborted();if(performance.now()>deadline){const error=timeout();limit.abort(error);throw error;}};
 const relay=()=>limit.abort(runSignal.reason);
 runSignal?.addEventListener('abort',relay,{once:true});
 const task=getDocument({data:bytes,disableAutoFetch:true,disableStream:true,disableRange:true,useSystemFonts:false,disableFontFace:true,useWorkerFetch:false,useWasm:false,isEvalSupported:false,enableXfa:false,stopAtErrors:true,maxImageSize:4_194_304,canvasMaxAreaInBytes:4_194_304});
 // Never use PDF-embedded URLs, actions or JS. Only extract text from the byte buffer.
 const abort=()=>{task.destroy().catch(()=>{});};
 signal.addEventListener('abort',abort,{once:true});
 try{
  const pdf=await task.promise;check();
  if(pdf.numPages>maxDocumentPages)throw failure('PDF_PAGE_LIMIT','PDF declares more pages than bounded extraction allows.');
  const count=Math.min(pdf.numPages,maxPages),texts=[],layout=[];
  let accumulated=0,pageTextClipped=false;
  for(let i=1;i<=count;i++){
   check();
   const page=await pdf.getPage(i);
   try{
    const reader=page.streamTextContent({includeMarkedContent:false}).getReader();
    let parts=[],prev=null,remaining=maxChars-accumulated;const notes=new Set();
    try{
     while(!pageTextClipped){
      check();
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
  // outer run aborts preserve the caller's typed reason instead of leaking PDF.js's AbortException.
  if(runSignal?.aborted)throw runSignal.reason??e;
  if(timedOut)throw failure('PDF_TIME_LIMIT','Native PDF extraction exceeded its time limit.');
  if(typeof e?.code==='string'||e?.name==='AbortError')throw e;
  throw Object.assign(failure('PDF_PARSE_FAILED','PDF could not be parsed.'),{cause:e});
 }finally{clearTimeout(timer);runSignal?.removeEventListener('abort',relay);signal.removeEventListener('abort',abort);try{await task.destroy();}catch{/* Preserve original extraction outcome. */}}
}
export async function readPdfText(url){
 const signal=currentRun()?.signal;
 const res=await httpText(publicUrl(url),{binary:true,maxBytes:MAX_BYTES,timeoutMs:12000,allowPartial:false,headers:{Accept:'application/pdf,application/octet-stream;q=0.5'},signal});
 // A bot wall served for a PDF URL (any status) is an origin refusal: reject it here rather than let PDF_INVALID send the URL to a reader.
 if(challengeFromBytes(res.body,res.headers))throw Object.assign(failure('SOURCE_BLOCKED','Source returned an access challenge; no alternate fetch is attempted.'),{status:res.status});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','PDF request failed.'),{status:res.status});
 const page=await extractPdfBytes(res.body,{signal});
 return {...page,url:publicUrl(res.url)};
}
