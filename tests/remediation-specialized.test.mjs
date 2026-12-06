import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {remoteTool,clearRemoteSessionCache,gdeltNews} from '../src/providers/specialized.js';

const BASE='https://mcp.example.com/mcp';
const SECRET='upstream-secret-token-1234';
const rpc=(id,body,headers={})=>new Response(JSON.stringify({jsonrpc:'2.0',id,...body}),{headers:{'content-type':'application/json',...headers}});
const toolOk=id=>rpc(id,{result:{structuredContent:{ok:true}}});
async function mocked(fn,body){const before=globalThis.fetch;globalThis.fetch=fn;clearRemoteSessionCache();try{return await body();}finally{globalThis.fetch=before;clearRemoteSessionCache();}}
// A remote MCP server: initialize issues session s<n>; tools/call answers from the scripted queue.
function server(toolReplies){
 const state={initialize:0,calls:0,sessions:[]};
 const fetcher=async(url,init)=>{
  const body=JSON.parse(init.body);
  if(body.method==='initialize'){state.initialize++;return rpc(body.id,{result:{protocolVersion:'2025-06-18',capabilities:{}}},{'mcp-session-id':'s'+state.initialize});}
  if(body.method==='notifications/initialized')return new Response(null,{status:202});
  state.calls++;state.sessions.push(new Headers(init.headers).get('mcp-session-id'));
  const reply=toolReplies.shift()||toolOk;return reply(body.id);
 };
 return {state,fetcher};
}
const http=(status,headers={})=>()=>new Response('Upstream says: '+SECRET,{status,headers});
const rpcError=error=>id=>rpc(id,{error});
const toolError=text=>id=>rpc(id,{result:{isError:true,content:[{type:'text',text}]}});
const generic=e=>{assert.ok(!String(e.message).includes(SECRET),'message must not echo upstream text');assert.ok(!JSON.stringify(e).includes(SECRET),'error fields must not echo upstream text');};

test('D08: HTTP 429 from a remote MCP is RATE_LIMITED and preserves Retry-After',async()=>{
 const {state,fetcher}=server([http(429,{'retry-after':'7'})]);
 await mocked(fetcher,async()=>{
  await assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.code,'RATE_LIMITED');assert.equal(e.status,429);assert.equal(e.retryAfter,'7');generic(e);return true;});
  assert.equal(state.initialize,1);
 });
});
test('D08: HTTP 402 is a non-retryable payment/quota failure and 401/403 are auth failures',async()=>{
 for(const [status,reason] of [[402,'quota'],[401,'auth'],[403,'auth']]){
  const {fetcher}=server([http(status)]);
  await mocked(fetcher,async()=>{
   await assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.status,status);assert.equal(e.reason,reason,String(status));assert.equal(e.retryable,false);assert.equal(typeof e.hint,'string');generic(e);return true;});
  });
 }
});
test('D08: JSON-RPC error payloads indicating rate limit, quota or auth are classified with generic messages',async()=>{
 for(const [error,check] of [
  [{code:-32000,message:'Rate limit exceeded for '+SECRET,data:{retry_after:12}},e=>{assert.equal(e.code,'RATE_LIMITED');assert.equal(e.retryAfter,'12');}],
  [{code:-32000,message:'Monthly quota exhausted: '+SECRET},e=>{assert.equal(e.reason,'quota');assert.equal(e.retryable,false);}],
  [{code:-32001,message:'Unauthorized: invalid API key '+SECRET},e=>{assert.equal(e.reason,'auth');assert.equal(e.retryable,false);}],
 ]){
  const {fetcher}=server([rpcError(error)]);
  await mocked(fetcher,()=>assert.rejects(remoteTool(BASE,'search',{}),e=>{check(e);generic(e);return true;}));
 }
});
test('D08: tool-level errors with quota or rate-limit text are classified, not echoed',async()=>{
 const {fetcher}=server([toolError('Free tier quota exceeded '+SECRET)]);
 await mocked(fetcher,()=>assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.reason,'quota');assert.equal(e.retryable,false);generic(e);return true;}));
 const plain=server([toolError('Search backend failed '+SECRET)]);
 await mocked(plain.fetcher,()=>assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.code,'REMOTE_TOOL_FAILED');generic(e);return true;}));
});
test('D19: tool-level failures on a cached session keep the session and never redo initialize',async()=>{
 const {state,fetcher}=server([toolOk,toolError('backend failed'),toolOk]);
 await mocked(fetcher,async()=>{
  assert.deepEqual(await remoteTool(BASE,'search',{}),{ok:true});
  await assert.rejects(remoteTool(BASE,'search',{}),{code:'REMOTE_TOOL_FAILED'});
  assert.deepEqual(await remoteTool(BASE,'search',{}),{ok:true});
  assert.equal(state.initialize,1);assert.deepEqual(state.sessions,['s1','s1','s1']);
 });
});
test('D19: quota, auth and rate-limit failures on a cached session do not clear it or re-handshake',async()=>{
 for(const failing of [http(402),http(401),http(403),http(429,{'retry-after':'3'}),rpcError({code:-32000,message:'rate limit exceeded'}),rpcError({code:-32000,message:'quota exceeded'})]){
  const {state,fetcher}=server([toolOk,failing,toolOk]);
  await mocked(fetcher,async()=>{
   await remoteTool(BASE,'search',{});
   await assert.rejects(remoteTool(BASE,'search',{}));
   assert.equal(state.initialize,1,'no re-handshake after a non-session failure');
   await remoteTool(BASE,'search',{});
   assert.equal(state.initialize,1,'the cached session survives');assert.deepEqual(state.sessions,['s1','s1','s1']);
  });
 }
});
test('D19: a tool-level failure on a fresh session still caches the session',async()=>{
 const {state,fetcher}=server([toolError('backend failed'),toolOk]);
 await mocked(fetcher,async()=>{
  await assert.rejects(remoteTool(BASE,'search',{}),{code:'REMOTE_TOOL_FAILED'});
  await remoteTool(BASE,'search',{});
  assert.equal(state.initialize,1);
 });
});
// MCP servers answer an unknown session with 404 (spec), 410, or 400 naming the session (TypeScript SDK).
const sessionBadRequest=()=>new Response(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32000,message:'Bad Request: No valid session ID provided'}}),{status:400,headers:{'content-type':'application/json'}});
test('D19: genuine session rejection on a cached session re-handshakes exactly once',async()=>{
 for(const rejection of [sessionBadRequest,http(404),http(410),rpcError({code:-32000,message:'Bad Request: No valid session ID provided'})]){
  const {state,fetcher}=server([toolOk,rejection,toolOk]);
  await mocked(fetcher,async()=>{
   await remoteTool(BASE,'search',{});
   assert.deepEqual(await remoteTool(BASE,'search',{}),{ok:true});
   assert.equal(state.initialize,2);assert.deepEqual(state.sessions,['s1','s1','s2']);
  });
  // A rejection that persists after the fresh handshake is not retried again.
  const persistent=server([toolOk,rejection,rejection,toolOk]);
  await mocked(persistent.fetcher,async()=>{
   await remoteTool(BASE,'search',{});
   await assert.rejects(remoteTool(BASE,'search',{}));
   assert.equal(persistent.state.initialize,2,'at most one re-handshake per call');
  });
 }
});

test('D19: a generic HTTP 400 on a cached session is not a session rejection and the call is not repeated',async()=>{
 const {state,fetcher}=server([toolOk,http(400),toolOk]);
 await mocked(fetcher,async()=>{
  await remoteTool(BASE,'search',{});
  await assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.code,'UPSTREAM_HTTP');assert.equal(e.status,400);generic(e);return true;});
  assert.equal(state.initialize,1,'no re-handshake');assert.equal(state.calls,2,'the rejected tool call is sent once');
  await remoteTool(BASE,'search',{});
  assert.equal(state.initialize,1,'the cached session survives');assert.deepEqual(state.sessions,['s1','s1','s1']);
 });
});
test('D19: an unmatched JSON-RPC response is a protocol error, not a stale session, and the call is not repeated',async()=>{
 for(const unmatched of [()=>rpc(99,{result:{structuredContent:{ok:true}}}),()=>new Response('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',{headers:{'content-type':'text/event-stream'}})]){
  const {state,fetcher}=server([toolOk,unmatched,toolOk]);
  await mocked(fetcher,async()=>{
   await remoteTool(BASE,'search',{});
   await assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.code,'RPC_FAILED');assert.equal(e.reason,'protocol');return true;});
   assert.equal(state.initialize,1,'no re-handshake');assert.equal(state.calls,2,'the tool call is sent once');
   await remoteTool(BASE,'search',{});
   assert.equal(state.initialize,1);assert.deepEqual(state.sessions,['s1','s1','s1']);
  });
  // On a fresh session the protocol error is returned once and the new session is kept.
  const fresh=server([unmatched,toolOk]);
  await mocked(fresh.fetcher,async()=>{
   await assert.rejects(remoteTool(BASE,'search',{}),{code:'RPC_FAILED'});
   assert.equal(fresh.state.calls,1);
   await remoteTool(BASE,'search',{});
   assert.equal(fresh.state.initialize,1);
  });
 }
});
test('D08: exhausted quota is detected before generic rate-limit wording',async()=>{
 for(const reply of [
  rpcError({code:-32000,message:'Rate limit exceeded: monthly quota exhausted '+SECRET}),
  rpcError({code:429,message:'Too many requests: you exceeded your current quota, check your plan and billing details'}),
  rpcError({code:-32000,message:'Throttled: insufficient credits',data:{status:429}}),
  toolError('Rate limit exceeded. Your free quota is used up; upgrade to continue. '+SECRET),
 ]){
  const {fetcher}=server([reply]);
  await mocked(fetcher,()=>assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.notEqual(e.code,'RATE_LIMITED');assert.equal(e.reason,'quota');assert.equal(e.retryable,false);assert.match(e.hint,/Do not retry/);generic(e);return true;}));
 }
 // Rate-limit wording without quota exhaustion stays a retryable rate limit.
 for(const reply of [rpcError({code:-32000,message:'Rate limit exceeded, slow down'}),toolError('Too many requests')]){
  const {fetcher}=server([reply]);
  await mocked(fetcher,()=>assert.rejects(remoteTool(BASE,'search',{}),e=>{assert.equal(e.code,'RATE_LIMITED');assert.equal(e.retryable,undefined);return true;}));
 }
});

// D10: GDELT DOC fallbacks must keep the caller's language and timespan.
const DOC_HOST='api.gdeltproject.org';
const stampOf=url=>/(\d{14})\.gal\.json\.gz$/.exec(url)?.[1];
const stampTime=s=>Date.UTC(+s.slice(0,4),+s.slice(4,6)-1,+s.slice(6,8),+s.slice(8,10),+s.slice(10,12));
function gdeltFetch(records,log=[]){
 return async url=>{
  const u=new URL(url);log.push(u.hostname+u.pathname);
  if(u.hostname===DOC_HOST)return new Response('{}',{status:503});
  if(u.pathname.endsWith('feed.rss'))return new Response('<rss><channel><lastBuildDate>'+new Date(Date.now()-120000).toUTCString()+'</lastBuildDate><item><title>Climate report</title><link>https://example.com/feed-item</link><pubDate>'+new Date(Date.now()-60000).toUTCString()+'</pubDate></item></channel></rss>');
  if(u.hostname==='storage.googleapis.com'){const s=stampOf(url);return new Response(gzipSync(records.map(r=>JSON.stringify({...r,url:r.url+'?b='+s})).join('\n')+'\n'));}
  return new Response('',{status:404});
 };
}
test('D10: GAL fallback honours a language code against records tagged with ISO 639-2 codes or names',async()=>{
 for(const [language,lang] of [['fr','fra'],['fr','French'],['ar','ara']]){
  const records=[{url:'https://example.org/match',title:'Climate report',lang},{url:'https://example.org/other',title:'Climate report',lang:'en'}];
  await mocked(gdeltFetch(records),async()=>{
   const r=await gdeltNews({},{query:'climate',language,timespan:'1h',limit:5});
   assert.ok(r.results.length>=1,language+'/'+lang+' records must survive the language filter');
   assert.ok(r.results.every(x=>x.url.startsWith('https://example.org/match')),'other languages stay excluded');
   assert.equal(r.partial,true);assert.equal(r.coverage.complete,false);
  });
 }
});
test('D10: every fallback response records the requested language and timespan restrictions',async()=>{
 const records=[{url:'https://example.org/match',title:'Climate report',lang:'fr'}];
 for(const search_in of ['auto','metadata','fast']){
  for(const language of ['fr',undefined]){
   await mocked(gdeltFetch(records),async()=>{
    const r=await gdeltNews({},{query:'climate',language,timespan:'1h',search_in,limit:5});
    assert.equal(r.coverage.requested_timespan,'1h',search_in);
    assert.equal(r.coverage.language_filter,language?'french':null,search_in);
    assert.equal(r.partial,true);
   });
  }
 }
});
test('D10: GAL fallback never reads minute files outside the requested timespan',async()=>{
 const log=[];const started=Date.now();
 await mocked(gdeltFetch([{url:'https://example.org/match',title:'Climate report',lang:'fr'}],log),async()=>{
  const r=await gdeltNews({},{query:'climate',language:'fr',timespan:'2h',limit:20});
  const stamps=log.map(stampOf).filter(Boolean);assert.ok(stamps.length>0);
  for(const s of stamps)assert.ok(stampTime(s)>=started-2*3600000-60000,s+' is inside the window');
  for(const row of r.results)assert.ok(Date.parse(row.seen_at)>=started-2*3600000-60000);
 });
});
test('D10: fast mode falls back with one bounded RSS request and never substitutes unfiltered rows',async()=>{
 const log=[];
 await mocked(gdeltFetch([],log),async()=>{
  const r=await gdeltNews({},{query:'climate',language:'fr',search_in:'fast',timespan:'1h'});
  assert.deepEqual(r.results,[]);assert.deepEqual(log,[DOC_HOST+'/api/v2/doc/doc']);
  assert.equal(r.coverage.language_filter_applied,false);assert.equal(r.errors.at(-1).code,'FALLBACK_UNSUPPORTED_QUERY');
 });
 log.length=0;
 await mocked(gdeltFetch([],log),async()=>{
  const r=await gdeltNews({},{query:'climate',search_in:'fast',timespan:'1h'});
  assert.equal(r.results.length,1);assert.equal(log.length,2);assert.ok(!log.some(p=>/ngrams|storage/.test(p)));
 });
});
