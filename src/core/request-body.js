// Bound before Agents' legacy-protocol detection parses a clone of the body.
export async function boundedMcpRequest(request,maxBytes=32768,timeoutMs=5000){
 if(!request.body)return request;
 const reject=(message,status)=>new Response(message,{status,headers:{'Cache-Control':'no-store'}});
 if(Number(request.headers.get('content-length'))>maxBytes){request.body.cancel().catch(()=>{});return reject('Request body exceeded byte limit.',413);}
 const reader=request.body.getReader(),chunks=[];let bytes=0,timer;
 const expired=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('BODY_TIMEOUT')),timeoutMs);});
 try{
  while(true){const {value,done}=await Promise.race([reader.read(),expired]);if(done)break;bytes+=value.byteLength;if(bytes>maxBytes)return reject('Request body exceeded byte limit.',413);chunks.push(value);}
  const body=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
  return new Request(request,{body});
 }catch{return reject('Request body could not be read within its deadline.',408);}
 finally{clearTimeout(timer);reader.cancel().catch(()=>{});}
}
