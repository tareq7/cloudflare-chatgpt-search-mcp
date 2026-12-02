import {getDocument} from 'unpdf/pdfjs';
import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';
const MAX_BYTES=2_000_000,MAX_PAGES=32,MAX_CHARS=50000;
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
const GAP_RATIO=0.15;
function runGeometry(item){
 const t=item.transform;
 if(!Array.isArray(t)||t.length<6||!Number.isFinite(item.width))return null;
 const size=Math.hypot(t[2],t[3])||Math.abs(item.height)||Math.hypot(t[0],t[1]);
 return size>0&&Number.isFinite(t[4])&&Number.isFinite(t[5])?{x:t[4],end:t[4]+item.width,y:t[5],size}:null;
}
function separatorBefore(prev,item,geometry){
 if(!prev)return '';
 let sep=' ';
 if(prev.eol)sep='\n';
 else if(geometry&&prev.geometry){
  const size=Math.max(geometry.size,prev.geometry.size);
  if(Math.abs(geometry.y-prev.geometry.y)<=size*0.5)sep=geometry.x-prev.geometry.end>size*GAP_RATIO?' ':'';
 }
 if(sep===' '&&(/\s$/.test(prev.str)||/^\s/.test(item.str)))return '';
 if(sep==='\n'&&/\n$/.test(prev.str))return '';
 return sep;
}
export async function extractPdfBytes(bytes,{maxPages=MAX_PAGES,maxChars=MAX_CHARS,signal}={}){
 if(!(bytes instanceof Uint8Array)||bytes.length>MAX_BYTES)throw failure('PDF_BYTE_LIMIT','PDF exceeds bounded extraction size.');
 if(!new TextDecoder('ascii').decode(bytes.subarray(0,1024)).includes('%PDF-'))throw failure('PDF_INVALID','Source is not a recognizable PDF.');
 const document_sha256=hex(await crypto.subtle.digest('SHA-256',bytes));
 signal?.throwIfAborted();
 const task=getDocument({data:bytes,disableAutoFetch:true,disableStream:true,disableRange:true,useSystemFonts:false,disableFontFace:true,useWorkerFetch:false,useWasm:false,isEvalSupported:false,enableXfa:false,stopAtErrors:true,maxImageSize:4_194_304,canvasMaxAreaInBytes:4_194_304});
 // Never use PDF-embedded URLs, actions or JS. Only extract text from the byte buffer.
 const abort=()=>{task.destroy().catch(()=>{});};
 signal?.addEventListener('abort',abort,{once:true});
 try{
  const pdf=await task.promise;signal?.throwIfAborted();
  const count=Math.min(pdf.numPages,maxPages),texts=[];
  let accumulated=0,pageTextClipped=false;
  for(let i=1;i<=count;i++){
   signal?.throwIfAborted();
   const page=await pdf.getPage(i);
   try{
    const reader=page.streamTextContent({includeMarkedContent:false}).getReader();
    let parts=[],prev=null,remaining=maxChars-accumulated;
    try{
     while(!pageTextClipped){
      signal?.throwIfAborted();
      const {done,value}=await reader.read();if(done)break;
      for(const item of value.items||[]){
       if(typeof item.str!=='string')continue;
       const geometry=runGeometry(item),part=separatorBefore(prev,item,geometry)+item.str;
       prev={str:item.str,eol:Boolean(item.hasEOL),geometry};
       parts.push(part.slice(0,Math.max(0,remaining+1)));remaining-=part.length;
       if(remaining<0){pageTextClipped=true;break;}
      }
     }
    }finally{try{await reader.cancel(new Error('PDF text extraction finished'));}finally{reader.releaseLock();}}
    const joined=parts.join('').trim();texts.push(joined);
    accumulated+=joined.length+SEP.length;
   }finally{page.cleanup();}
   if(pageTextClipped||accumulated>=maxChars)break;
  }
  const joined=joinPages(texts,{maxChars});
  if(!joined.map.length)throw failure('PDF_NO_TEXT_LAYER','No extractable PDF text layer; use a page-aware OCR tool.');
  const source_truncated=pageTextClipped||joined.truncated||texts.length<pdf.numPages||joined.unreadable_pages.length>0;
  return {content:joined.content,title:'',source_page_mapping:'physical_page_index',page_map:joined.map,document_pages:pdf.numPages,mapped_pages:joined.map.length,unreadable_pages:joined.unreadable_pages,document_sha256,truncated:source_truncated,source_truncated,content_type:'application/pdf'};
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
