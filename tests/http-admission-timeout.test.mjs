import test from 'node:test';
import assert from 'node:assert/strict';
import {httpText} from '../src/core/http.js';
import {withDeadline} from '../src/core/deadline.js';
import {networkOutcome,ProviderRecovery} from '../src/core/adaptive-provider.js';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function queued(signal,ms){
 return new Promise((resolve,reject)=>{
  const abort=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
 });
}
test('admission waits longer than network timeout do not consume response budget',async()=>{
 let dispatched=0;const releases=[];
 const result=await withDeadline(500,()=>httpText('https://example.com/',{
  timeoutMs:15,fetcher:async()=>{dispatched++;return new Response('ready');}
 }),3,{beforeFetch:async(url,signal)=>{
  await queued(signal,50);
  return (status,headers,metadata)=>releases.push({status,metadata});
 }});
 assert.equal(result.text,'ready');assert.equal(dispatched,1);
 assert.equal(releases[0].metadata.completed,true);
 assert.equal(releases[0].metadata.timed_out,false);
});
test('tool deadline cancels queued admission without dispatch or network failure',async()=>{
 let dispatched=0,queuedFinished=false;
 await assert.rejects(withDeadline(20,()=>httpText('https://example.com/',{
  timeoutMs:10,fetcher:async()=>{dispatched++;return new Response('unexpected');}
 }),3,{beforeFetch:async(url,signal)=>{
  try{await queued(signal,200);}finally{queuedFinished=true;}
  return ()=>{};
 }}),{code:'DEADLINE_EXCEEDED'});
 await delay(5);
 assert.equal(dispatched,0);assert.equal(queuedFinished,true);
});
test('post-admission stalled response still times out and reopens recovery',async()=>{
 const releases=[];
 await assert.rejects(withDeadline(500,()=>httpText('https://example.com/',{
  timeoutMs:20,fetcher:async()=>new Response(new ReadableStream({start(){}}),{status:200})
 }),3,{beforeFetch:async(url,signal)=>{
  await queued(signal,40);
  return (status,headers,metadata)=>releases.push({status,metadata,outcome:networkOutcome(status,metadata)});
 }}),{code:'DEADLINE_EXCEEDED'});
 assert.equal(releases[0].status,200);
 assert.equal(releases[0].metadata.completed,false);
 assert.equal(releases[0].metadata.dispatched,true);
 assert.equal(releases[0].metadata.timed_out,true);
 assert.deepEqual(releases[0].outcome,{status:undefined,abandon:false});
 const recovery=new ProviderRecovery({clock:()=>1});
 const ticket=recovery.admit('jina',null);
 assert.ok(recovery.observe('jina',releases[0].outcome.status,30001,ticket).until>1);
});
test('redirect admissions exclude queue wait and share the active network budget',async()=>{
 let dispatched=0;
 const result=await withDeadline(500,()=>httpText('https://example.com/first',{
  timeoutMs:35,fetcher:async()=>{
   dispatched++;await delay(8);
   return dispatched===1?new Response(null,{status:302,headers:{location:'https://example.com/final'}}):new Response('final');
  }
 }),3,{beforeFetch:async(url,signal)=>{await queued(signal,40);return ()=>{};}});
 assert.equal(dispatched,2);assert.equal(result.text,'final');
});
test('redirects cannot reset and multiply the network budget',async()=>{
 let dispatched=0;const releases=[];
 await assert.rejects(withDeadline(500,()=>httpText('https://example.com/first',{
  timeoutMs:40,fetcher:async()=>{
   dispatched++;await delay(25);
   return dispatched===1?new Response(null,{status:302,headers:{location:'https://example.com/final'}}):new Response('late');
  }
 }),3,{beforeFetch:async(url,signal)=>{
  await queued(signal,20);return (status,headers,metadata)=>releases.push({status,metadata});
 }}),{code:'DEADLINE_EXCEEDED'});
 assert.equal(dispatched,2);
 assert.equal(releases.at(-1).metadata.timed_out,true);
});

test('503 headers with a stalled body never authorize a retry or suppress cooldown',async()=>{
 const releases=[];let retryChecks=0;
 await assert.rejects(withDeadline(1000,()=>httpText('https://example.com/',{
  timeoutMs:30,fetcher:async()=>new Response(new ReadableStream({start(){}}),{status:503}),retryOnStatus:()=>{retryChecks++;return true;}
 }),3,{beforeFetch:async()=> (status,headers,metadata)=>releases.push({status,metadata,outcome:networkOutcome(status,metadata)})}),{code:'DEADLINE_EXCEEDED'});
 assert.equal(retryChecks,0);assert.equal(releases.length,1);assert.equal(releases[0].status,503);assert.equal(releases[0].metadata.timed_out,true);assert.notEqual(releases[0].metadata.retry_pending,true);assert.deepEqual(releases[0].outcome,{status:503,abandon:false});
});
