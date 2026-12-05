// Release check of the advertised tool catalog. The readiness body reports the
// tool profile, the providers that decide provider-specific tools, and the exact
// listed tool names; the names must equal what this commit's catalog rules give
// for that profile and those providers. EXPECTED_TOOL_PROFILE (a repository
// variable) optionally pins the profile production must run, and
// REQUIRE_SEC_CONTACT=1 requires a configured SEC_CONTACT_EMAIL.
import {TOOL_PROFILES} from '../../src/catalog.js';
import {expectedToolNames} from '../../src/tool-profiles.js';

export function catalogProblems(health,readiness,expectedProfile,{requireSecContact=false}={}){
 const problems=[],profile=readiness?.tool_profile,providers=readiness?.tool_providers;
 if(expectedProfile&&!TOOL_PROFILES.includes(expectedProfile))problems.push('EXPECTED_TOOL_PROFILE must be one of '+TOOL_PROFILES.join(', '));
 if(!TOOL_PROFILES.includes(profile))return [...problems,'readiness reports no valid tool_profile'];
 if(health?.tool_profile!==profile)problems.push('health and readiness report different tool profiles');
 if(!providers||typeof providers!=='object'||Array.isArray(providers))problems.push('readiness reports no tool_providers');
 else{
  const expected=expectedToolNames(profile,providers),listed=Array.isArray(readiness.listed_tools)?readiness.listed_tools:[];
  if(JSON.stringify(listed)!==JSON.stringify(expected)){
   const missing=expected.filter(n=>!listed.includes(n)),extra=listed.filter(n=>!expected.includes(n));
   problems.push('listed tools differ from the '+profile+' profile'+(missing.length?'; missing '+missing.join(','):'')+(extra.length?'; unexpected '+extra.join(','):'')+(!missing.length&&!extra.length?'; order differs':''));
  }
 }
 if(expectedProfile&&TOOL_PROFILES.includes(expectedProfile)&&profile!==expectedProfile)problems.push('production runs TOOL_PROFILE='+profile+', expected '+expectedProfile);
 if(requireSecContact&&readiness.sec_contact_configured!==true)problems.push('SEC_CONTACT_EMAIL is not configured: sec_edgar_search cannot search filings');
 return problems;
}
