import test from 'node:test';
import assert from 'node:assert/strict';
import {httpText} from '../src/core/http.js';
import {withDeadline} from '../src/core/deadline.js';
import {networkOutcome,ProviderRecovery} from '../src/core/adaptive-provider.js';
async function observeFetch(fetcher, options={}) {
 const releases=[];
 let value,error;
 try {
  value=await withDeadline(1000,()=>httpText('https://example.com/',{fetcher,timeoutMs:40,...options}),5,{
   beforeFetch:async()=> (status,headers,metadata)=>releases.push({status,retryAfter:headers?.get('retry-after'),metadata,outcome:networkOutcome(status,metadata)})
  });
 } catch(e) { error=e; }
 return {value,error,releases};
}
test('200 headers and stalled body are a timeout failure, never success',async()=>{
 const observed=await observeFetch(async()=>new Response(new ReadableStream({start(){}}),{status:200}));
 assert.equal(observed.error.code,'DEADLINE_EXCEEDED');
 assert.equal(observed.releases.length,1);
 assert.equal(observed.releases[0].status,200);
 assert.equal(observed.releases[0].metadata.completed,false);
 assert.equal(observed.releases[0].metadata.timed_out,true);
 assert.equal(observed.releases[0].outcome.status,undefined);
 assert.equal(observed.releases[0].outcome.abandon,false);
});
test('200 headers and body stream TypeError are a transport failure',async()=>{
 const observed=await observeFetch(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('partial'));c.error(new TypeError('broken body'));}}),{status:200}));
 assert.equal(observed.error.name,'TypeError');
 assert.equal(observed.releases[0].metadata.completed,false);
 assert.equal(observed.releases[0].metadata.timed_out,false);
 assert.equal(observed.releases[0].outcome.status,undefined);
 assert.equal(observed.releases[0].outcome.abandon,false);
});
test('parent cancellation after successful headers abandons the admission',async()=>{
 const parent=new AbortController();
 const observed=await observeFetch(async()=>{
  setTimeout(()=>parent.abort(Object.assign(new Error('caller cancelled'),{code:'CANCELLED'})),5);
  return new Response(new ReadableStream({start(){}}),{status:200});
 },{signal:parent.signal});
 assert.equal(observed.error.code,'CANCELLED');
 assert.equal(observed.releases[0].status,200);
 assert.equal(observed.releases[0].metadata.cancelled,true);
 assert.equal(observed.releases[0].outcome.abandon,true);
});
test('known429 and RetryAfter survive an interrupted body',async()=>{
 const observed=await observeFetch(async()=>new Response(new ReadableStream({start(){}}),{status:429,headers:{'retry-after':'120'}}));
 assert.equal(observed.error.code,'DEADLINE_EXCEEDED');
 assert.equal(observed.releases[0].metadata.completed,false);
 assert.equal(observed.releases[0].retryAfter,'120');
 assert.deepEqual(observed.releases[0].outcome,{status:429,abandon:false});
 const recovery=new ProviderRecovery({clock:()=>1000});
 const ticket=recovery.admit('provider',null);
 assert.equal(recovery.observe('provider',observed.releases[0].outcome.status,121000,ticket).until,121000);
});
test('known429 and5xx dominate cancellation and undispatched metadata',()=>{
 for(const status of [429,500,503])assert.deepEqual(networkOutcome(status,{completed:false,cancelled:true,timed_out:true,dispatched:false}),{status,abandon:false});
 assert.deepEqual(networkOutcome(undefined,{completed:false,dispatched:false}),{status:undefined,abandon:true});
});
test('complete200 bodies remain successes and can close recovery probes',async()=>{
 const observed=await observeFetch(async()=>new Response('complete response',{status:200}));
 assert.equal(observed.error,undefined);assert.equal(observed.value.text,'complete response');
 assert.equal(observed.releases[0].metadata.completed,true);
 assert.deepEqual(observed.releases[0].outcome,{status:200,abandon:false});
 let now=1;const recovery=new ProviderRecovery({clock:()=>now});
 const closed=recovery.observe('provider',503,30001);now=closed.until+1;
 const ticket=recovery.admit('provider',{blocked_until:closed.until});
 assert.equal(recovery.observe('provider',200,0,ticket).clear,true);
});
test('intentional partial text and binary returns count as completed bodies',async()=>{
 for(const binary of [false,true]){
  const observed=await observeFetch(async()=>new Response('0123456789',{status:200}),{maxBytes:4,allowPartial:true,binary});
  assert.equal(observed.error,undefined);assert.equal(observed.value.clipped,true);
  assert.equal(observed.releases[0].metadata.completed,true);
  assert.deepEqual(observed.releases[0].outcome,{status:200,abandon:false});
 }
});
test('a failed200 body never clears a halfopen circuit',()=>{
 let now=1;const recovery=new ProviderRecovery({clock:()=>now});
 const closed=recovery.observe('provider',503,30001);now=closed.until+1;
 const ticket=recovery.admit('provider',{blocked_until:closed.until});
 const outcome=networkOutcome(200,{dispatched:true,completed:false});
 const result=recovery.observe('provider',outcome.status,now+30000,ticket);
 assert.ok(result.until>now);assert.equal(result.clear,undefined);
});
