import {failure} from '../core/http.js';

const ORIGIN='https://data.gdeltproject.org';
const PATH=/^\/gdeltv3\/gal\/\d{12}00\.gal\.json\.gz$/;
const MAX=3*1024*1024;
// Internal service binding only. This is NOT a general URL proxy and never calls
// the GDELT DOC API or retries an upstream rate limit.
export default {async fetch(request){
 const url=new URL(request.url);
 if(request.method!=='GET'||url.origin!==ORIGIN||!PATH.test(url.pathname)||url.username||url.password||url.search&&url.search!=='?mcp_dataset=gal')return new Response('Unsupported public dataset request',{status:400});
 const target=ORIGIN+url.pathname;
 try{
  const response=await fetch(target,{headers:{Accept:'application/octet-stream','Accept-Encoding':'identity'},cache:'no-store',redirect:'manual'});
  const retry=response.headers.get('retry-after'),headers=new Headers({'cache-control':'no-store'});
  if(retry)headers.set('retry-after',retry);
  if(!response.ok){response.body?.cancel().catch(()=>{});return new Response(null,{status:[301,302,303,307,308].includes(response.status)?502:response.status,headers});}
  const len=Number(response.headers.get('content-length'));
  if(Number.isFinite(len)&&len>MAX){response.body?.cancel().catch(()=>{});return new Response(null,{status:413,headers});}
  headers.set('content-type','application/octet-stream');
  if(len>0)headers.set('content-length',String(len));
  let count=0;const body=response.body?.pipeThrough(new TransformStream({transform(chunk,controller){count+=chunk.byteLength;if(count>MAX)throw failure('RESPONSE_TOO_LARGE','Public GAL file exceeds the compressed size bound.');controller.enqueue(chunk);}}));
  return new Response(body,{status:response.status,headers});
 }catch{return new Response(null,{status:502});}
}};
