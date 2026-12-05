// Decision for the release-scoped readiness endpoint (/release/readiness).
//
// GLOBAL_KILL_SWITCH only disables tools when it is exactly "1". The release
// gate must not read "not 1" as "enabled": it requires an explicit "0" (ready)
// or an explicit "1" (deliberate maintenance, never ready), and the Durable
// Object snapshot has to agree with the Worker binding. Anything else is
// unverifiable and fails closed.
// catalog (src/tool-profiles.js catalogState) is what this Worker lists; the
// Durable Object snapshot must report the same profile and tools.
export function releaseReadiness({snapshot,env,version,schemaHash,toolCount,catalog}){
 const value=env.GLOBAL_KILL_SWITCH;
 const state=value==='0'?'off':value==='1'?'engaged':'invalid';
 const agrees=state==='engaged'?snapshot?.kill_switch===true:state==='off'&&snapshot?.kill_switch===false;
 if(!agrees)return {status:503,body:{ok:false,status:'unverifiable',code:'KILL_SWITCH_STATE_UNVERIFIABLE',release_ready:false}};
 if(state==='engaged')return {status:503,body:{ok:false,status:'maintenance',code:'SERVICE_DISABLED',intentional:true,release_ready:false}};
 if(snapshot.version!==version||snapshot.source_commit!==(env.RELEASE_COMMIT||null)||snapshot.schema_sha256!==schemaHash||snapshot.tools?.length!==toolCount)return {status:503,body:null};
 if(catalog&&(snapshot.tool_profile!==catalog.tool_profile||JSON.stringify(snapshot.listed_tools)!==JSON.stringify(catalog.listed_tools)))return {status:503,body:null};
 return {status:200,body:{ok:true,version,source_commit:env.RELEASE_COMMIT||null,schema_sha256:schemaHash,tool_count:toolCount,...(catalog?{tool_profile:catalog.tool_profile,tool_providers:catalog.tool_providers,listed_tools:catalog.listed_tools,sec_contact_configured:catalog.sec_contact_configured===true}:{})}};
}
