// Document conversion that keeps heavy parsing out of this Worker.
//
// The Workers Free plan allows 10 ms of CPU per request, so PDFs are not parsed
// here. The PDF bytes are downloaded once (bounded) and handed to Cloudflare's
// Workers AI Markdown Conversion (env.AI.toMarkdown), which runs outside this
// isolate. JavaScript-only pages can use the Browser Run Quick Actions binding
// (env.BROWSER) as a last resort within a small daily budget. Both bindings are
// optional: without them the callers fall back to Jina Reader.
import {httpText,publicUrl,failure} from '../core/http.js';
import {currentRun} from '../core/deadline.js';

export const PDF_MAX_BYTES=2_000_000;
export const DOCUMENT_MAX_CHARS=50000;
// Browser Run on Workers Free includes 10 browser minutes a day. Keep a margin.
export const BROWSER_DAILY_BUDGET_MS=8*60*1000;
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const abortable=(promise,signal)=>!signal?promise:new Promise((resolve,reject)=>{
 if(signal.aborted){reject(signal.reason);return;}
 const onAbort=()=>reject(signal.reason);
 signal.addEventListener('abort',onAbort,{once:true});
 promise.then(v=>{signal.removeEventListener('abort',onAbort);resolve(v);},e=>{signal.removeEventListener('abort',onAbort);reject(e);});
});
const firstHeading=text=>{const m=/^\s{0,3}#{1,3}\s+(.{1,240})$/m.exec(text);return m?m[1].trim():'';};

export function pdfConverterAvailable(env){return typeof env?.AI?.toMarkdown==='function';}
export function browserAvailable(env){return typeof env?.BROWSER?.quickAction==='function';}

// Download a PDF and convert it to Markdown with Workers AI. Throws typed errors;
// an HTTP error keeps its status so the caller can refuse restricted content.
export async function readPdfDocument(env,url,{maxChars=DOCUMENT_MAX_CHARS}={}){
 const signal=currentRun()?.signal;
 if(!pdfConverterAvailable(env)){
  // Still ask the origin first (about 1 KB) so a 401/402/403/407/451 refusal is
  // detected and the caller never re-reads restricted content through Reader.
  const probe=await httpText(publicUrl(url),{binary:true,maxBytes:1024,allowPartial:true,timeoutMs:8000,headers:{Accept:'application/pdf,application/octet-stream;q=0.5'},signal});
  if(!probe.ok)throw Object.assign(failure('UPSTREAM_HTTP','PDF request failed.'),{status:probe.status});
  throw failure('PDF_CONVERTER_UNAVAILABLE','Workers AI Markdown Conversion is not bound (AI binding).');
 }
 const res=await httpText(publicUrl(url),{binary:true,maxBytes:PDF_MAX_BYTES,timeoutMs:12000,allowPartial:false,headers:{Accept:'application/pdf,application/octet-stream;q=0.5'},signal});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','PDF request failed.'),{status:res.status});
 const bytes=res.body instanceof Uint8Array?res.body:new Uint8Array(res.body||[]);
 if(!bytes.length)throw failure('NO_SOURCE_TEXT','The PDF response was empty.');
 if(!/%PDF-/.test(new TextDecoder('latin1').decode(bytes.subarray(0,1024))))throw failure('PDF_INVALID','Source is not a recognizable PDF.');
 const document_sha256=hex(await crypto.subtle.digest('SHA-256',bytes));
 let converted;
 try{converted=await abortable(env.AI.toMarkdown([{name:'document.pdf',blob:new Blob([bytes],{type:'application/pdf'})}]),signal);}
 catch(e){if(signal?.aborted)throw e;throw Object.assign(failure('PDF_CONVERSION_FAILED','PDF conversion failed.'),{cause:e});}
 const row=Array.isArray(converted)?converted[0]:converted;
 if(!row||row.format==='error'||typeof row.data!=='string')throw failure('PDF_CONVERSION_FAILED','PDF conversion returned no Markdown.');
 const text=row.data.trim();
 if(!text)throw failure('PDF_NO_TEXT_LAYER','The PDF has no extractable text; use a page-aware OCR tool.');
 const truncated=text.length>maxChars;
 return {url:publicUrl(res.url||url),title:firstHeading(text),content:truncated?text.slice(0,maxChars):text,truncated,source_truncated:truncated,content_type:'application/pdf',document_sha256,conversion:'workers_ai_to_markdown'};
}

// Render a JavaScript-heavy page with Browser Run and return Markdown. The
// caller passes a budget object ({remainingMs(), record(ms)}) persisted by the
// coordinator; without one the browser is never used.
export async function renderWithBrowser(env,url,{budget,maxChars=DOCUMENT_MAX_CHARS}={}){
 if(!browserAvailable(env))throw failure('BROWSER_UNAVAILABLE','Browser Run is not bound (BROWSER binding).');
 if(!budget||typeof budget.remainingMs!=='function'||budget.remainingMs()<=15000)throw failure('BROWSER_BUDGET_EXHAUSTED','The daily browser budget is used up.');
 const target=publicUrl(url),signal=currentRun()?.signal,started=Date.now();
 let response;
 try{response=await abortable(env.BROWSER.quickAction('markdown',{url:target,gotoOptions:{waitUntil:'networkidle2',timeout:20000}}),signal);}
 catch(e){if(signal?.aborted)throw e;throw Object.assign(failure('BROWSER_RENDER_FAILED','Browser rendering failed.'),{cause:e});}
 finally{
  // Prefer the platform's own accounting; fall back to wall time.
  const used=Number(response?.headers?.get?.('x-browser-ms-used'));
  try{budget.record(Number.isFinite(used)&&used>0?used:Date.now()-started);}catch{/* Budget accounting is best-effort. */}
 }
 let payload;
 try{payload=typeof response?.json==='function'?await response.json():response;}catch{throw failure('BROWSER_RENDER_FAILED','Browser rendering returned invalid JSON.');}
 if(response&&response.ok===false||payload?.success===false)throw Object.assign(failure('BROWSER_RENDER_FAILED','Browser rendering was refused.'),{status:response?.status});
 const text=String(typeof payload?.result==='string'?payload.result:'').trim();
 if(!text)throw failure('NO_SOURCE_TEXT','Browser rendering returned no text.');
 const truncated=text.length>maxChars;
 return {url:target,title:firstHeading(text),content:truncated?text.slice(0,maxChars):text,truncated,source_truncated:truncated,content_type:'text/markdown',rendering:'browser_run_markdown'};
}
