import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {createServer,requestSignal} from '../src/server.js';
import {withDeadline,abortError,isCancellation,endCode} from '../src/core/deadline.js';
import {batchRead} from '../src/providers/aggregate.js';
import {jinaSearch,jinaRerank} from '../src/providers/jina.js';
import {searchAndVerify} from '../src/research/orchestrate.js';
import {clearRemoteSessionCache} from '../src/providers/specialized.js';
import {countsAsToolHealthFailure} from '../src/core/error-catalog.js';
import {aggregateQuality,directQuality} from '../src/core/search-quality.js';
import * as telemetry from '../src/core/telemetry.js';

// PR #97 review findings. The MCP tests drive the real SDK server and client over an in-memory
// transport and cancel through the SDK (callTool's signal: notifications/cancelled), so the
// signal the handler sees is the one the SDK really provides. All upstream HTTP is a stub of
// globalThis.fetch: no network, no provider credits, no secrets.
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const untilAborted=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
async function until(check,ms=3000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw new Error('condition not reached');await sleep(5);}}
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;clearRemoteSessionCache();try{return await body();}finally{globalThis.fetch=old;clearRemoteSessionCache();}}
const ENV={TAVILY_API_KEY:'k',JINA_API_KEY:'k'};

async function connect(t,env){
 const server=createServer(env),[a,b]=InMemoryTransport.createLinkedPair(),client=new Client({name:'pr97-review',version:'1'});
 await server.connect(a);await client.connect(b);
 t.after(async()=>{await client.close();await server.close();});
 return client;
}
// Calls a tool through the SDK and cancels it with the SDK's own request cancellation.
function cancellableCall(client,name,args){
 const controller=new AbortController();
 const result=client.callTool({name,arguments:args},{signal:controller.signal}).then(v=>({v}),e=>({e}));
 return {cancel:reason=>controller.abort(reason),result};
}

// Finding 13: the handler reads the signal the SDK actually provides.
test('requestSignal reads the SDK 2.x ctx.mcpReq.signal and the 1.x ctx.signal shape',()=>{
 const a=new AbortController(),b=new AbortController();
 assert.equal(requestSignal({mcpReq:{signal:a.signal}}),a.signal);
 assert.equal(requestSignal({signal:b.signal}),b.signal);
 assert.equal(requestSignal({mcpReq:{signal:a.signal},signal:b.signal}),a.signal);
 for(const ctx of [undefined,null,{},{signal:'x'},{mcpReq:{}}])assert.equal(requestSignal(ctx),undefined);
});

// Findings 2 and 10 (P1): Tavily tools received no cancellation at all.
test('MCP SDK: cancelling tavily_search aborts the in-flight Tavily fetch (local path)',async t=>{
 const seen=[];
 await mockFetch(async(url,init)=>{seen.push({host:new URL(url).hostname,signal:init.signal});return untilAborted(init.signal);},async()=>{
  const client=await connect(t,{...ENV,OWNER_ID:'o',TOOL_PROFILE:'full'});
  const call=cancellableCall(client,'tavily_search',{query:'tavily cancel'});
  await until(()=>seen.length===1);
  assert.equal(seen[0].host,'api.tavily.com');
  const started=Date.now();call.cancel('user pressed stop');
  await until(()=>seen[0].signal.aborted,1000);
  assert.ok(Date.now()-started<1000,'the Tavily request is aborted promptly, not at its 65 s budget');
  assert.ok((await call.result).e,'the client sees its own cancellation');
 });
});

test('MCP SDK: cancelling web_search aborts every in-flight provider fetch (local path)',async t=>{
 const seen=[];
 await mockFetch(async(url,init)=>{seen.push({host:new URL(url).hostname,signal:init.signal});return untilAborted(init.signal);},async()=>{
  const client=await connect(t,{...ENV,OWNER_ID:'o'});
  const call=cancellableCall(client,'web_search',{query:'aggregate cancel'});
  await until(()=>seen.some(s=>s.host==='api.tavily.com')&&seen.some(s=>s.host==='s.jina.ai'));
  call.cancel();
  await until(()=>seen.every(s=>s.signal.aborted),1000);
  await call.result;
 });
});

test('MCP SDK: the SDK request signal reaches the in-process coordinator for Tavily and research tools',async t=>{
 const seen=[];
 const execute=(tool,args,meta)=>{seen.push({tool,meta});return new Promise((resolve,reject)=>{const s=meta?.signal;if(!s)return resolve({ok:true,value:{}});s.addEventListener('abort',()=>reject(abortError(s.reason)),{once:true});});};
 const client=await connect(t,{...ENV,PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'o',TOOL_PROFILE:'full',LOCAL_COORDINATOR:{execute}});
 for(const [name,args] of [['tavily_search',{query:'q'}],['research_start',{query:'research q'}],['research_status',{job_id:'00000000-0000-4000-8000-000000000000'}],['fetch_page',{url:'https://page.example/'}]]){
  const count=seen.length,call=cancellableCall(client,name,args);
  await until(()=>seen.length===count+1);
  const {tool,meta}=seen.at(-1);
  assert.equal(tool,name.startsWith('research_')?'research_session':name);
  assert.equal(meta.signal.aborted,false);
  call.cancel();
  await until(()=>meta.signal.aborted,1000);
  await call.result;
 }
});

// Finding 11 / priority 8: Durable Object RPC cannot carry an AbortSignal. The call carries plain
// data; the caller stops waiting at once and asks the object to cancel with a second RPC call.
test('MCP SDK: a remote coordinator call is cancelled with plain data and the caller stops waiting',async t=>{
 const calls=[],cancels=[];
 const stub={execute:(tool,args,meta)=>{calls.push({tool,meta});return new Promise(()=>{});},cancelRequest:id=>{cancels.push(id);return true;}};
 const client=await connect(t,{...ENV,PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'o',TOOL_PROFILE:'full',SEARCH_COORDINATOR:{getByName:()=>stub}});
 for(const [name,budget] of [['tavily_search',65000],['web_search',55000],['research_next',60000]]){
  const args=name==='research_next'?{job_id:'00000000-0000-4000-8000-000000000000',expected_revision:0}:{query:'remote'};
  const call=cancellableCall(client,name,args);
  await until(()=>calls.length===cancels.length+1);
  const {meta}=calls.at(-1);
  assert.deepEqual(Object.keys(meta).sort(),['request_id','timeout_ms'],name);
  assert.ok(!Object.values(meta).some(v=>v instanceof AbortSignal));
  assert.deepEqual(structuredClone(meta),meta);
  assert.equal(meta.timeout_ms,budget,name+' sends its request budget');
  call.cancel();
  await until(()=>cancels.length===calls.length,1000);
  assert.equal(cancels.at(-1),meta.request_id,'the cancel names the same request');
  await call.result;
 }
});

test('remote coordinator: the caller is bounded even if the object never answers',async()=>{
 const {createServer:make}=await import('../src/server.js');
 const stub={execute:()=>new Promise(()=>{}),cancelRequest:()=>true};
 const server=make({PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'o',SEARCH_COORDINATOR:{getByName:()=>stub}});
 const tool=server._registeredTools.fetch_page;
 const controller=new AbortController();
 const pending=tool.handler(tool.inputSchema.parse({url:'https://slow.example/'}),{mcpReq:{signal:controller.signal}});
 await sleep(20);controller.abort(new DOMException('gone','AbortError'));
 const out=await pending;
 assert.equal(out.isError,true);assert.equal(out.structuredContent.code,'CANCELLED');
});

// Finding 14 / priority 2: one normalization for every abort shape.
test('abortError normalizes every abort reason to CANCELLED or DEADLINE_EXCEEDED and keeps the cause hidden',()=>{
 const reasons=[undefined,'User cancelled',new DOMException('aborted','AbortError'),Object.assign(new Error('Connection closed'),{code:'ABORT_ERR'}),Object.assign(new Error('closed'),{code:-32000}),{code:'CONNECTION_CLOSED'}];
 for(const reason of reasons){
  const e=abortError(reason);
  assert.equal(e.code,'CANCELLED',String(reason));
  assert.ok(!Object.keys(e).includes('cause'),'the original reason is not serialized');
  assert.ok(!JSON.stringify({...e}).includes('Connection'),'nor leaked through spreading');
 }
 assert.equal(abortError(new DOMException('t','TimeoutError')).code,'DEADLINE_EXCEEDED');
 const deadline=Object.assign(new Error('late'),{code:'DEADLINE_EXCEEDED'}),cancelled=Object.assign(new Error('x'),{code:'CANCELLED'});
 assert.equal(abortError(deadline),deadline);assert.equal(abortError(cancelled),cancelled);
 assert.equal(isCancellation(new DOMException('a','AbortError')),true);
 assert.equal(isCancellation(Object.assign(new Error('a'),{name:'AbortError',code:'TOOL_FAILED'})),false,'a coded error keeps its code');
 const aborted=new AbortController();aborted.abort('bye');
 assert.equal(endCode({signal:aborted.signal}),'CANCELLED');
 const timed=new AbortController();timed.abort(deadline);
 assert.equal(endCode({signal:timed.signal}),'DEADLINE_EXCEEDED');
 assert.equal(endCode({signal:new AbortController().signal}),'DEADLINE_EXCEEDED');
});

test('an uncoded AbortError is classified as a cancellation in every accounting path',()=>{
 const e=new DOMException('The operation was aborted.','AbortError');
 assert.equal(telemetry.classifyError(e),'skipped');
 assert.equal(telemetry.requestOutcome(undefined,e),'cancelled');
 assert.equal(countsAsToolHealthFailure(e),false);
 const [row]=directQuality('jina_search',{query:'q'},undefined,e,10);
 assert.equal(row.errors,0);assert.equal(row.skipped,1);
 assert.equal(telemetry.fetchOutcome(undefined,{cancelled:true},new DOMException('a','AbortError')),'cancelled');
});

test('withDeadline: a coded external abort reason rejects CANCELLED and Jina passes it through',async()=>{
 let upstream,inner;
 await mockFetch(async(url,init)=>{upstream=init.signal;return untilAborted(init.signal);},async()=>{
  const controller=new AbortController();
  const pending=withDeadline(5000,()=>jinaSearch(ENV,{query:'coded'}).catch(e=>{inner=e;throw e;}),1,{signal:controller.signal});
  await until(()=>upstream);
  controller.abort(Object.assign(new Error('Connection closed'),{code:'ABORT_ERR'}));
  await assert.rejects(pending,{code:'CANCELLED'});
  await until(()=>inner);
  assert.equal(inner.code,'CANCELLED','not JINA_UNAVAILABLE');
 });
 // A fetcher that rejects with an uncoded AbortError is a cancellation too.
 await assert.rejects(jinaSearch(ENV,{query:'x'},async()=>{throw new DOMException('aborted','AbortError');}),{code:'CANCELLED'});
 await assert.rejects(jinaRerank(ENV,{query:'x',documents:['a']},async()=>{throw new DOMException('aborted','AbortError');}),{code:'CANCELLED'});
});

// Finding 5 / priority 6: non-2xx Jina answers keep their HTTP status.
test('Jina non-2xx responses are errors that keep their status',async()=>{
 for(const [status,code,outcome] of [[500,'JINA_UNAVAILABLE','unavailable'],[503,'JINA_UNAVAILABLE','unavailable'],[401,'JINA_AUTH_FAILED','failed'],[403,'JINA_AUTH_FAILED','failed'],[402,'JINA_CREDITS_EXHAUSTED','failed'],[429,'JINA_RATE_LIMITED','rate_limited'],[404,'JINA_UNAVAILABLE','failed']]){
  for(const call of [f=>jinaSearch(ENV,{query:'status'},f),f=>jinaRerank(ENV,{query:'status',documents:['a']},f)]){
   const error=await call(async()=>j({error:'x'},status)).then(()=>assert.fail('a '+status+' must not succeed'),e=>e);
   assert.equal(error.code,code,String(status));assert.equal(error.status,status,String(status));
   assert.equal(telemetry.requestOutcome(undefined,error),outcome,String(status));
  }
 }
});

// Finding 3: cancellation snapshots must not report a deadline.
test('batch_read and search_and_verify cancellation snapshots report CANCELLED, not a deadline',async()=>{
 const seen=[];
 await mockFetch(async(url,init)=>{seen.push(init.signal);return untilAborted(init.signal);},async()=>{
  const controller=new AbortController();
  const pending=withDeadline(10000,()=>batchRead(ENV,{urls:['https://one.example/a','https://two.example/b']}),24,{signal:controller.signal});
  await until(()=>seen.length===2);controller.abort();
  const r=await pending;
  assert.equal(r.partial,true);
  assert.ok(r.errors.some(e=>e.code==='CANCELLED'),JSON.stringify(r.errors));
  assert.ok(!r.errors.some(e=>e.code==='DEADLINE_EXCEEDED'),JSON.stringify(r.errors));
 });
 for(const stage of ['search','verification']){
  const controller=new AbortController();let started;
  const search=stage==='search'?()=>new Promise(()=>{started=true;}):async()=>({results:[{url:'https://a.example/x',title:'A'}],errors:[]});
  const verify=()=>new Promise(()=>{started=true;});
  const pending=withDeadline(10000,()=>searchAndVerify({},{query:'cancel '+stage},{search,verify}),24,{signal:controller.signal});
  await until(()=>started);controller.abort();
  const r=await pending;
  assert.equal(r.summary.deadline_exceeded,undefined,stage+': '+JSON.stringify(r.summary));
  assert.equal(r.summary.cancelled,true);assert.equal(r.summary.cancelled_stage,stage);
  const errors=[...r.search.errors,...r.verification_errors];
  assert.ok(errors.some(e=>e.code==='CANCELLED'),JSON.stringify(errors));
  assert.ok(!errors.some(e=>e.code==='DEADLINE_EXCEEDED'),JSON.stringify(errors));
 }
 // A real deadline keeps its classification.
 const r=await withDeadline(150,()=>searchAndVerify({},{query:'deadline'},{search:()=>new Promise(()=>{})}),24);
 assert.equal(r.summary.deadline_exceeded,true);
});

// Finding 12 / priority 7: one provider outcome per attempt.
test('provider attempts are counted once when a group and errors describe the same attempt',()=>{
 const groups=[{provider:'tavily',query:'q',results:[{url:'https://a.example/'}],partial:true},{provider:'jina',query:'q',results:[]}];
 const errors=[{provider:'tavily',query:'q',code:'TAVILY_HTTP_500',http_status:500},{provider:'gdelt',query:'q',code:'CANCELLED'},{provider:'gdelt',query:'q',code:'CANCELLED'},{provider:'you_free',query:'q2',code:'X',http_status:503}];
 const outcomes=telemetry.providerAttemptOutcomes(groups,errors);
 assert.deepEqual(outcomes,[['tavily','partial'],['jina','empty'],['gdelt','cancelled'],['you_free','unavailable']]);
 const rows=aggregateQuality('web_search',{query:'q'},groups,errors);
 const tavily=rows.find(r=>r.provider==='tavily');
 assert.equal(tavily.samples,1,'the group and its own error are one sample');
 assert.equal(tavily.errors,0);assert.equal(tavily.partial,1);
 const gdelt=rows.find(r=>r.provider==='gdelt');
 assert.equal(gdelt.errors,0,'cancellations are skipped, never failures');
 // Separate attempts of one provider (different queries) are still counted separately.
 assert.equal(telemetry.providerAttemptOutcomes([{provider:'jina',query:'a',results:[{}]},{provider:'jina',query:'b',results:[{}]}],[]).length,2);
});

// The coordinator and Durable Object paths run the real SearchCoordinator on node:sqlite with
// Workers-only packages stubbed, in a child process so the loader cannot affect other tests.
const root=fileURLToPath(new URL('..',import.meta.url));
test('coordinator: shared-work isolation, cache-hit abort, remote deadline and cancel, research lifecycle, telemetry',async()=>{
 const {NODE_TEST_CONTEXT,...env}=process.env;
 const r=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['--no-warnings','--import','./tests/helpers/coordinator-stub-register.mjs','--test','--test-reporter=spec','tests/helpers/pr97-review-scenario.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',d=>{stdout+=d;});child.stderr.setEncoding('utf8').on('data',d=>{stderr+=d;});
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('scenario timed out\nstdout: '+stdout+'\nstderr: '+stderr));},120000);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
 });
 assert.equal(r.status,0,r.stdout+'\n'+r.stderr);
});
