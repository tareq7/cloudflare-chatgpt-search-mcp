import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../src/core/http.js').catch(() => ({}));
test('public URL boundary rejects reserved IPs and credentials', () => {
  assert.equal(typeof api.publicUrl, 'function');
  for (const url of ['http://127.1','http://2130706433','http://100.64.0.1','http://192.0.2.3','http://198.18.0.1','http://224.0.0.1','http://[::1]','https://user:secret@example.com','http://metadata/']) assert.throws(() => api.publicUrl(url));
  assert.equal(api.publicUrl('https://example.com/path'), 'https://example.com/path');
});
test('redirect to private network is rejected before a second request', async () => {
  assert.equal(typeof api.httpText, 'function'); let calls = 0;
  await assert.rejects(api.httpText('https://example.com', { fetcher: async () => { calls++; return new Response(null,{status:302,headers:{location:'http://169.254.169.254/latest'}}); } }), /public|private|reserved/i);
  assert.equal(calls,1);
});
test('deadline includes a stalled response body and cancels its reader', async () => {
  assert.equal(typeof api.httpText, 'function'); let cancelled = false;
  const start = Date.now();
  await assert.rejects(api.httpText('https://example.com', { timeoutMs:30, fetcher: async () => new Response(new ReadableStream({ start(){}, cancel(){cancelled=true;} })) }), e => e.code === 'DEADLINE_EXCEEDED');
  assert.equal(cancelled,true); assert.ok(Date.now()-start < 500);
});
test('oversized response is stopped at byte cap', async () => {
  assert.equal(typeof api.httpText, 'function');
  await assert.rejects(api.httpText('https://example.com', { maxBytes:4, fetcher:async()=>new Response('12345') }), e=>e.code==='RESPONSE_TOO_LARGE');
});
test('cross-origin redirects cannot forward authentication headers', async () => {
  assert.equal(typeof api.httpText, 'function'); let calls=0;
  const result=await api.httpText('https://example.com', {headers:{Authorization:'Bearer secret','X-Api-Key':'secret',Cookie:'private'},fetcher:async(url,init)=>{
    calls++; if(calls===1)return new Response(null,{status:302,headers:{location:'https://other.example/path'}});
    const h=new Headers(init.headers); assert.equal(h.get('authorization'),null);assert.equal(h.get('x-api-key'),null);assert.equal(h.get('cookie'),null);return new Response('public');
  }});assert.equal(result.text,'public');assert.equal(calls,2);
});
test('credentialed API redirects are denied with no second dispatch', async () => {
  assert.equal(typeof api.httpText, 'function');let calls=0;
  await assert.rejects(api.httpText('https://api.github.com/search/repositories',{pinnedOrigin:'https://api.github.com',fetcher:async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://other.example'}});}}),e=>e.code==='REDIRECT_DENIED');assert.equal(calls,1);
});

test('parallel queued requests cannot exceed one operation request budget',async()=>{
 const {withDeadline}=await import('../src/core/deadline.js');const {NetworkGate}=await import('../src/core/network-gate.js');
 const gate=new NetworkGate(2,8);let dispatched=0;
 await withDeadline(1000,async()=>{
  const results=await Promise.allSettled(Array.from({length:6},()=>api.httpText('https://example.com/',{fetcher:async()=>{dispatched++;await new Promise(r=>setTimeout(r,5));return new Response('ok');}})));
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.ok(results.filter(x=>x.status==='rejected').every(x=>x.reason.code==='BUDGET_EXHAUSTED'));
 },1,{beforeFetch:(_url,signal)=>gate.acquire(signal)});
 assert.equal(dispatched,1);assert.equal(gate.active,0);assert.equal(gate.queue.length,0);
});
test('redirect cancellation cannot hold network admission past the operation deadline',async()=>{
 const {withDeadline}=await import('../src/core/deadline.js');
 await assert.rejects(withDeadline(80,()=>api.httpText('https://example.com/start',{maxRedirects:0,timeoutMs:30,fetcher:async()=>new Response(new ReadableStream({cancel(){return new Promise(()=>{});}}),{status:302,headers:{location:'https://example.com/end'}})})),e=>e.code==='TOO_MANY_REDIRECTS');
});

test('partial response is opt-in and retains bounded content',async()=>{const r=await api.httpText('https://example.com/',{maxBytes:4,allowPartial:true,fetcher:async()=>new Response('12345678',{headers:{'content-length':'8'}})});assert.equal(r.text,'1234');assert.equal(r.clipped,true);});
