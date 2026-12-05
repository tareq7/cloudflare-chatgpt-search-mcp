// The real Worker runtime lists exactly the tools of its TOOL_PROFILE and
// configured providers: tools/list, the coordinator snapshot (provider_health,
// /mcp/readiness) and the hidden-tool answer agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TOOL_NAMES,ALL_TOOL_NAMES} from '../../src/catalog.js';

const origin='https://search.example.com';
const keys={TAVILY_API_KEY:'fixture-tavily',JINA_API_KEY:'fixture-jina',BRAVE_API_KEY:'fixture-brave',BRAVE_FREE_ACCOUNT_CONFIRMED:'1'};
const rpc=(id,method,params)=>({method:'POST',headers:{Host:'search.example.com','Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id,method,...(params?{params}:{})})});
const parse=async response=>{const body=await response.text();assert.equal(response.status,200,body.slice(0,300));return JSON.parse(body.startsWith('{')?body:body.split(/\r?\n/).find(x=>x.startsWith('data: ')).slice(6)).result;};

test('real Worker: each TOOL_PROFILE lists exactly its tools, with provider-dependent tools only when configured',{timeout:120000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'tool-profiles-'));
 let outbound=0;
 try{
  await build({entryPoints:['tests/fixtures/profile-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  const script=await readFile(join(root,'worker.mjs'),'utf8');
  const cases=[
   ['default (core)',{},TOOL_NAMES],
   ['full, every provider',{TOOL_PROFILE:'full',...keys},ALL_TOOL_NAMES],
   ['full, Jina only',{TOOL_PROFILE:'full',JINA_API_KEY:'fixture-jina'},ALL_TOOL_NAMES.filter(n=>!n.startsWith('tavily_')&&n!=='brave_search')],
   ['extended, Tavily disabled',{TOOL_PROFILE:'extended',...keys,TAVILY_ENABLED:'0'},ALL_TOOL_NAMES.filter(n=>!n.startsWith('tavily_')&&!['provider_health','evidence_ledger','search_quality_report'].includes(n))]
  ];
  for(const [label,bindings,expected] of cases){
   const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script,compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{PUBLIC_ORIGIN:origin,OWNER_ID:'owner',GLOBAL_KILL_SWITCH:'0',...bindings},outboundService:async()=>{outbound++;return new Response('unexpected',{status:500});}}));
   try{
    const listed=(await parse(await mf.dispatchFetch(origin+'/mcp',rpc(1,'tools/list')))).tools.map(t=>t.name);
    assert.deepEqual(listed,[...expected],label+': tools/list');
    if(label.startsWith('full, every'))assert.equal(listed.length,44);
    if(label.startsWith('default'))assert.equal(listed.length,25);
    const snapshot=await (await mf.dispatchFetch(origin+'/snapshot',{headers:{Host:'search.example.com'}})).json();
    assert.deepEqual(snapshot.listed_tools,listed,label+': snapshot listed_tools');
    assert.equal(snapshot.listed_tool_count,listed.length);
    assert.equal(snapshot.tool_profile,bindings.TOOL_PROFILE||'core');
    assert.deepEqual(snapshot.tools,[...TOOL_NAMES],'tools stays the core list for existing release checks');
    // A tool this deployment hides answers with the tool to use instead.
    const hidden=ALL_TOOL_NAMES.find(n=>!listed.includes(n));
    if(hidden){
     const result=await parse(await mf.dispatchFetch(origin+'/mcp',rpc(2,'tools/call',{name:hidden,arguments:{}})));
     assert.equal(result.isError,true);assert.equal(result.structuredContent.code,'UNKNOWN_TOOL',label+' '+hidden);
    }
   }finally{await mf.dispose();}
  }
  assert.equal(outbound,0,'listing and hidden-tool answers make no provider calls');
 }finally{await rm(root,{recursive:true,force:true});}
});
