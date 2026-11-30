import {gdeltNgrams} from '../../src/providers/gdelt-ngrams.js';
import {withDeadline} from '../../src/core/deadline.js';
export default {async fetch(request){
 const args=await request.json();
 const read=async(url)=>{const r=await fetch(url);return {status:r.status,ok:r.ok,headers:r.headers,body:new Uint8Array(await r.arrayBuffer()),clipped:r.headers.get('x-fixture-clipped')==='1'};};
 return Response.json(await withDeadline(15000,()=>gdeltNgrams(read,args),12));
}};
