import {VERSION,TOOL_NAMES} from '../src/catalog.js';
import {SCHEMA_HASH} from '../src/generated/tool-schema.js';
import {pathToFileURL} from 'node:url';
import {MaintenanceModeError,exitCodeFor,EXIT_MAINTENANCE} from './lib/kill-switch.mjs';
import {catalogProblems} from './lib/catalog-check.mjs';
export async function checkReadiness({origin,token,request=fetch,expectedProfile,requireSecContact=false}){
 if(origin!=='https://tareq-search-mcp.najetareqz.workers.dev')throw Error('Unexpected deployment origin; no readiness credential sent');
 if(!/^[a-f0-9]{64}$/.test(token||''))throw Error('Missing or invalid readiness credential');
 const opts={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)};
 const auth={...opts,headers:{Authorization:'Bearer '+token}};
 const [health,ready,...denials]=await Promise.all([
  request(origin+'/health',opts),request(origin+'/release/readiness',auth),
  request(origin+'/release/readiness',opts),request(origin+'/mcp/readiness',opts),
  request(origin+'/mcp/schema',auth),request(origin+'/mcp/readiness',auth),
  request(origin+'/mcp',{...auth,method:'POST',headers:{...auth.headers,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})})
 ]);
 // A deliberately disabled service answers with its own body. That is
 // reported as intentional maintenance with its own exit status, never as a pass.
 if(health.ok&&ready.status===503){
  const body=await ready.json().catch(()=>({}));
  if(body?.status==='maintenance'&&body.code==='SERVICE_DISABLED')throw new MaintenanceModeError('Production kill switch is deliberately engaged (maintenance mode); the service is intentionally disabled and is not release-ready. This is not a readiness pass.');
 }
 if(!health.ok||!ready.ok)throw Error('Readiness check failed: '+health.status+'/'+ready.status);
 if(!denials.every(r=>r.status===401))throw Error('Expected authorization denials: '+denials.map(r=>r.status).join(','));
 const h=await health.json(),r=await ready.json();
 if(h.version!==VERSION||r.version!==VERSION||h.schema_sha256!==SCHEMA_HASH||r.schema_sha256!==SCHEMA_HASH||JSON.stringify([...h.tools||[]].sort())!==JSON.stringify([...TOOL_NAMES].sort())||r.tool_count!==TOOL_NAMES.length||!h.source_commit||h.source_commit!==r.source_commit||r.ok!==true)throw Error('Live release version/schema mismatch');
 const catalog=catalogProblems(h,r,expectedProfile,{requireSecContact});
 if(catalog.length)throw Error('Live tool catalog mismatch: '+catalog.join('; '));
 return {ready:true,version:r.version,source_commit:r.source_commit,tool_count:r.tool_count,tool_profile:r.tool_profile,listed_tool_count:r.listed_tools.length,sec_contact_configured:r.sec_contact_configured===true,schema_sha256:r.schema_sha256,authorization_denials:denials.map(x=>x.status),provider_probes:0};
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
 try{console.log(JSON.stringify(await checkReadiness({origin:process.env.CLOUDFLARE_ORIGIN,token:process.env.MCP_RELEASE_READINESS_TOKEN,expectedProfile:process.env.EXPECTED_TOOL_PROFILE||undefined,requireSecContact:process.env.REQUIRE_SEC_CONTACT==='1'}),null,2));}
 catch(e){const code=exitCodeFor(e);console.error((code===EXIT_MAINTENANCE?'Not ready (deliberate maintenance mode): ':'Readiness check failed: ')+e.message);process.exitCode=code;}
}
