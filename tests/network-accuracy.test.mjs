import test from 'node:test';
import assert from 'node:assert/strict';
import {httpText,sniffCharset} from '../src/core/http.js';
import {withDeadline} from '../src/core/deadline.js';
import {networkOutcome,AdaptiveGate,ProviderRecovery} from '../src/core/adaptive-provider.js';
import {cooldownUntil,clampBlockedUntil,MAX_COOLDOWN_MS} from '../src/core/retry-after.js';
import {fetchPage} from '../src/search.js';
const ar=[0xE3,0xD1,0xCD,0xC8,0xC7],zh=[0xD6,0xD0,0xCE,0xC4],ascii=s=>[...s].map(c=>c.charCodeAt(0));
const bytes=(...parts)=>new Uint8Array(parts.flatMap(p=>typeof p==='string'?ascii(p):p));
const chunked=(body,size)=>new ReadableStream({start(c){for(let i=0;i<body.length;i+=size)c.enqueue(body.slice(i,i+size));c.close();}});
const text=(body,headers={},options={})=>httpText('https://example.com/',{fetcher:async()=>new Response(body,{headers}),...options}).then(r=>r.text);
async function observeFetch(fetcher,options={}){
 const releases=[];let value,error;
 try{value=await withDeadline(1000,()=>httpText('https://example.com/',{fetcher,timeoutMs:200,...options}),5,{beforeFetch:async()=>(status,headers,metadata)=>releases.push({status,metadata,outcome:networkOutcome(status,metadata)})});}catch(e){error=e;}
 return {value,error,releases};
}
test('header charset decodes windows-1256 and gbk',async()=>{
 assert.equal(await text(bytes('<p>',ar,'</p>'),{'content-type':'text/html; charset=windows-1256'}),'<p>مرحبا</p>');
 assert.equal(await text(bytes(zh),{'content-type':'text/plain;charset="GBK"'}),'中文');
 assert.equal(await text(bytes(zh),{'content-type':'text/plain; charset=x-unknown-label'}),new TextDecoder().decode(bytes(zh)));
});
test('meta charset and http-equiv are sniffed, including across chunk boundaries',async()=>{
 const meta=bytes('<html><head><meta charset="windows-1256"></head><body>',ar,'</body></html>');
 assert.ok((await text(chunked(meta,3),{'content-type':'text/html'})).includes('مرحبا'));
 const equiv=bytes('<!doctype html><meta http-equiv="Content-Type" content="text/html; charset=gbk"><p>',zh,'</p>','x'.repeat(5000),zh);
 const decoded=await text(chunked(equiv,7),{'content-type':'text/html'});
 assert.ok(decoded.startsWith('<!doctype html>')&&decoded.includes('<p>中文</p>')&&decoded.endsWith('中文'));
 assert.ok((await text(meta,{})).includes('مرحبا'));
 assert.equal(sniffCharset(bytes('<meta charset="utf-16">'),'text/html'),'utf-8');
 assert.equal(sniffCharset(bytes('{"a":"<meta charset=gbk>"}'),'application/json'),'utf-8');
 assert.equal(sniffCharset(bytes('<?xml version="1.0" encoding="windows-1256"?><rss/>'),'application/rss+xml'),'windows-1256');
});
test('BOM overrides header and meta charset',async()=>{
 const utf16=[0xFF,0xFE,...[...'hiم'].flatMap(c=>[c.charCodeAt(0)&255,c.charCodeAt(0)>>8])];
 assert.equal(await text(new Uint8Array(utf16),{'content-type':'text/plain; charset=windows-1256'}),'hiم');
 assert.equal(await text(bytes([0xEF,0xBB,0xBF],'<meta charset=gbk>',[0xD9,0x85]),{'content-type':'text/html'}),'<meta charset=gbk>م');
});
test('byte limits still apply while the sniff buffer is pending',async()=>{
 const body=bytes('<meta charset=windows-1256>',ar,'z'.repeat(100));
 const r=await httpText('https://example.com/',{fetcher:async()=>new Response(chunked(body,10),{headers:{'content-type':'text/html'}}),maxBytes:32,allowPartial:true});
 assert.equal(r.clipped,true);assert.equal(r.text,'<meta charset=windows-1256>مرحبا');
 await assert.rejects(httpText('https://example.com/',{fetcher:async()=>new Response(chunked(body,10)),maxBytes:32}),{code:'RESPONSE_TOO_LARGE'});
});
test('oversize 2xx is self-limited and does not open the circuit or halve concurrency',async()=>{
 for(const make of [()=>new Response('x'.repeat(100),{headers:{'content-length':'100'}}),()=>new Response(chunked(new Uint8Array(100),10))]){
  const observed=await observeFetch(async()=>make(),{maxBytes:32});
  assert.equal(observed.error.code,'RESPONSE_TOO_LARGE');
  assert.equal(observed.releases[0].metadata.self_limited,true);
  assert.deepEqual(observed.releases[0].outcome,{status:200,abandon:false,self_limited:true});
  const gate=new AdaptiveGate(2);gate.limit=2;gate.observe(observed.releases[0].outcome.status,5);
  assert.equal(gate.limit,2);assert.equal(gate.failures,0);
  const recovery=new ProviderRecovery({clock:()=>1000});
  assert.deepEqual(recovery.observe('p',observed.releases[0].outcome.status,0,recovery.admit('p',null)),{});
  assert.doesNotThrow(()=>recovery.admit('p',null));
 }
 const outage=await observeFetch(async()=>new Response(chunked(new Uint8Array(100),10),{status:503}),{maxBytes:32});
 assert.deepEqual(outage.releases[0].outcome,{status:503,abandon:false});
 const broken=await observeFetch(async()=>new Response(new ReadableStream({start(c){c.error(new TypeError('broken'));}})),{maxBytes:32});
 assert.deepEqual(broken.releases[0].outcome,{status:undefined,abandon:false});
});
test('huge Retry-After values clamp to 24h; minimums and fallbacks remain',()=>{
 const now=Date.UTC(2026,11,1);
 for(const value of ['99999999999','9'.repeat(400),'1e9',new Date(now+400*86400000).toUTCString(),'Fri, 31 Dec 9999 23:59:59 GMT'])assert.ok(cooldownUntil(429,value,now)<=now+MAX_COOLDOWN_MS,value);
 assert.equal(cooldownUntil(503,'99999999999',now),now+MAX_COOLDOWN_MS);
 assert.equal(cooldownUntil(429,'0',now),now+60000);assert.equal(cooldownUntil(503,'garbage',now),now+30000);assert.equal(cooldownUntil(429,undefined,now),now+900000);
 assert.equal(clampBlockedUntil(8640000000000000,now),now+MAX_COOLDOWN_MS);assert.equal(clampBlockedUntil(now+5,now),now+5);
 const recovery=new ProviderRecovery({clock:()=>now});
 assert.equal(recovery.observe('p',429,8640000000000000).until,now+MAX_COOLDOWN_MS);
 const fresh=new ProviderRecovery({clock:()=>now});
 assert.throws(()=>fresh.admit('p',{blocked_until:8640000000000000,reason:'rate_limited'}),e=>e.code==='PROVIDER_COOLDOWN'&&Number(e.retryAfter)<=86400);
});
test('fetch_page rejects unsupported content types before reading the body',async()=>{
 const old=globalThis.fetch;let reads=0,cancelled=false;
 globalThis.fetch=async()=>({status:200,ok:true,headers:new Headers({'content-type':'application/octet-stream'}),body:{getReader(){reads++;throw new Error('body read');},cancel(){cancelled=true;return Promise.resolve();}}});
 try{await assert.rejects(fetchPage({},{url:'https://example.com/file.bin'}),{message:'Unsupported content type: application/octet-stream'});assert.equal(reads,0);assert.equal(cancelled,true);}
 finally{globalThis.fetch=old;}
 const observed=await observeFetch(async()=>new Response('x'),{accept:()=>{throw new Error('nope');}});
 assert.deepEqual(observed.releases[0].outcome,{status:200,abandon:false,self_limited:true});
 globalThis.fetch=async()=>new Response('missing',{status:404,headers:{'content-type':'application/octet-stream'}});
 try{await assert.rejects(fetchPage({},{url:'https://example.com/'}),{code:'UPSTREAM_HTTP'});}finally{globalThis.fetch=old;}
});

test('HTML charset prescan ignores comments and unrelated attributes and canonicalizes UTF-16 aliases',()=>{
 assert.equal(sniffCharset(bytes('<!-- <meta charset=gbk> --><meta name="description" content="charset=gbk"><meta data-charset="gbk"><meta charset="windows-1256">'),'text/html'),'windows-1256');
 assert.equal(sniffCharset(bytes('<meta content="text/html; charset=gbk" http-equiv="Content-Type">'),'text/html'),'gbk');
 for(const alias of ['utf-16','unicode','ucs-2','csunicode','unicodefeff','unicodefffe','iso-10646-ucs-2'])assert.equal(sniffCharset(bytes('<meta charset="'+alias+'">'),'text/html'),'utf-8',alias);
});

test('HTML charset prescan skips unsupported declarations before a valid legacy charset',async()=>{
 for(const invalid of ['<meta charset="x-unsupported">','<meta http-equiv="Content-Type" content="text/html; charset=x-unsupported">']){
  for(const valid of ['<meta charset="windows-1256">','<meta http-equiv="Content-Type" content="text/html; charset=windows-1256">']){
   const body=bytes('<html><head>',invalid,valid,'</head><body>',ar,'</body></html>');
   assert.equal(sniffCharset(body,'text/html'),'windows-1256');
   assert.ok((await text(chunked(body,7),{'content-type':'text/html'})).includes('مرحبا'));
  }
 }
 assert.equal(sniffCharset(bytes('<meta charset="x-unsupported">'),'text/html'),'utf-8');
});
