import test from 'node:test';
import assert from 'node:assert/strict';
import {checkReadiness} from '../scripts/check-release-readiness.mjs';
import {VERSION,TOOL_NAMES,ALL_TOOL_NAMES} from '../src/catalog.js';
import {expectedToolNames} from '../src/tool-profiles.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
const origin='https://tareq-search-mcp.najetareqz.workers.dev',token='a'.repeat(64);
const base={version:VERSION,source_commit:'a'.repeat(40),schema_sha256:SCHEMA_HASH};
const allProviders={tavily:true,jina:true,brave:true};
function fixture({allowed=false,badSchema=false,badReady=false,profile='full',providers=allProviders,listed=expectedToolNames(profile,providers),healthProfile=profile,secContact=true}={}){
 return async(url,opts)=>{
  assert.equal(new URL(url).origin,origin);assert.equal(opts.redirect,'error');
  const path=new URL(url).pathname,auth=opts.headers?.Authorization;
  if(auth)assert.equal(auth,'Bearer '+token);
  if(path==='/health'){assert.equal(auth,undefined);return Response.json({...base,tools:TOOL_NAMES,tool_profile:healthProfile});}
  if(path==='/release/readiness'&&auth)return Response.json({...base,ok:!badReady,tool_count:TOOL_NAMES.length,schema_sha256:badSchema?'invalid':SCHEMA_HASH,tool_profile:profile,tool_providers:providers,listed_tools:listed,sec_contact_configured:secContact});
  return new Response(null,{status:allowed?200:401});
 };
}
test('restricted release credential verifies production without provider calls',async()=>{
 const r=await checkReadiness({origin,token,request:fixture()});
 assert.equal(r.ready,true);assert.deepEqual(r.authorization_denials,[401,401,401,401,401]);
 assert.deepEqual([r.tool_profile,r.listed_tool_count],['full',ALL_TOOL_NAMES.length]);
});
test('the advertised catalog is checked against its profile and configured providers',async()=>{
 // Each profile, with and without providers, passes when the list matches the rules.
 for(const profile of ['core','extended','full'])for(const providers of [allProviders,{tavily:false,jina:false,brave:false},{tavily:true,jina:false,brave:false}]){
  const r=await checkReadiness({origin,token,request:fixture({profile,providers}),expectedProfile:profile});
  assert.equal(r.listed_tool_count,expectedToolNames(profile,providers).length,profile+' '+JSON.stringify(providers));
 }
 assert.equal(expectedToolNames('core',allProviders).length,25);assert.equal(expectedToolNames('full',allProviders).length,44);
 const cases=[
  [{listed:expectedToolNames('full',allProviders).filter(n=>n!=='tavily_search')},/missing tavily_search/],
  [{providers:{tavily:false,jina:true,brave:true},listed:expectedToolNames('full',allProviders)},/unexpected tavily_search/],
  [{profile:'core',listed:expectedToolNames('full',allProviders)},/differ from the core profile/],
  [{listed:[...expectedToolNames('full',allProviders)].reverse()},/order differs/],
  [{healthProfile:'core'},/different tool profiles/],
  [{profile:'everything'},/no valid tool_profile/],
  [{providers:null},/no tool_providers/]
 ];
 for(const [flags,message] of cases)await assert.rejects(checkReadiness({origin,token,request:fixture(flags)}),message,JSON.stringify(flags));
 // EXPECTED_TOOL_PROFILE pins the production profile.
 await assert.rejects(checkReadiness({origin,token,request:fixture({profile:'core'}),expectedProfile:'full'}),/production runs TOOL_PROFILE=core, expected full/);
 await assert.rejects(checkReadiness({origin,token,request:fixture(),expectedProfile:'all'}),/EXPECTED_TOOL_PROFILE must be one of/);
 // REQUIRE_SEC_CONTACT=1 makes a missing SEC_CONTACT_EMAIL a readiness failure.
 assert.equal((await checkReadiness({origin,token,request:fixture({secContact:false})})).sec_contact_configured,false);
 await assert.rejects(checkReadiness({origin,token,request:fixture({secContact:false}),requireSecContact:true}),/SEC_CONTACT_EMAIL is not configured/);
 assert.equal((await checkReadiness({origin,token,request:fixture(),requireSecContact:true})).sec_contact_configured,true);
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
  if(path==='/health')return Response.json({...base,tools:TOOL_NAMES,tool_profile:'full'});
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
