import test from 'node:test';
import assert from 'node:assert/strict';
import {checkReadiness} from '../scripts/check-release-readiness.mjs';
import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const origin='https://tareq-search-mcp.najetareqz.workers.dev',token='a'.repeat(64);
const base={version:VERSION,source_commit:'a'.repeat(40),schema_sha256:SCHEMA_HASH};
function fixture({allowed=false,badSchema=false,badReady=false}={}){
 return async(url,opts)=>{
  assert.equal(new URL(url).origin,origin);assert.equal(opts.redirect,'error');
  const path=new URL(url).pathname,auth=opts.headers?.Authorization;
  if(auth)assert.equal(auth,'Bearer '+token);
  if(path==='/health'){assert.equal(auth,undefined);return Response.json({...base,tools:TOOL_NAMES});}
  if(path==='/release/readiness'&&auth)return Response.json({...base,ok:!badReady,tool_count:TOOL_NAMES.length,schema_sha256:badSchema?'invalid':SCHEMA_HASH});
  return new Response(null,{status:allowed?200:401});
 };
}
test('restricted release credential verifies production without provider calls',async()=>{
 const r=await checkReadiness({origin,token,request:fixture()});
 assert.equal(r.ready,true);assert.deepEqual(r.authorization_denials,[401,401,401,401,401]);
});
test('rejects unintended origin before transmitting credential',async()=>{
 await assert.rejects(checkReadiness({origin:'https://example.com',token,request:()=>assert.fail()}),/Unexpected deployment origin/);
});
test('fails closed on privilege leakage or version/schema drift',async()=>{
 for(const flags of [{allowed:true},{badSchema:true},{badReady:true}])await assert.rejects(checkReadiness({origin,token,request:fixture(flags)}));
});
test('deliberate maintenance is reported as intentional and is never a readiness pass',async()=>{
 const maintenance=async(url,opts)=>{
  const path=new URL(url).pathname;
  if(path==='/health')return Response.json({...base,tools:TOOL_NAMES});
  if(path==='/release/readiness'&&opts.headers?.Authorization)return Response.json({ok:false,status:'maintenance',code:'SERVICE_DISABLED',intentional:true,release_ready:false},{status:503});
  return new Response(null,{status:401});
 };
 const err=await checkReadiness({origin,token,request:maintenance}).then(()=>assert.fail('must not pass'),e=>e);
 assert.equal(err.code,'RELEASE_MAINTENANCE_MODE');assert.equal(err.exitCode,3);assert.match(err.message,/not a readiness pass/);
 // An unlabelled 503 stays an ordinary failure.
 const plain=async(url,opts)=>new URL(url).pathname==='/release/readiness'&&opts.headers?.Authorization?new Response(null,{status:503}):fixture()(url,opts);
 const outage=await checkReadiness({origin,token,request:plain}).then(()=>assert.fail('must not pass'),e=>e);
 assert.notEqual(outage.code,'RELEASE_MAINTENANCE_MODE');assert.match(outage.message,/Readiness check failed/);
});
