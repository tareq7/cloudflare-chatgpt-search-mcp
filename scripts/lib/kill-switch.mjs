// GLOBAL_KILL_SWITCH release semantics, shared by the guarded release and the
// post-release readiness check.
//
// The Worker disables tools only when the binding is exactly the string "1"
// (src/server.js, src/coordinator.js). Everything else, including a missing
// binding, runs the service. A release gate therefore cannot read "not '1'" as
// "off": it distinguishes an explicit declaration from an ambiguous one.
//   off      plain_text "0": explicitly enabled.
//   engaged  plain_text "1": deliberate maintenance, declared by the operator.
//   invalid  any other value or type: malformed or unknown, so a release cannot
//            tell whether the service is meant to be enabled. Defect.
//   missing  no binding, or one whose value cannot be read: unverifiable. Defect.
export const KILL_SWITCH_VAR='GLOBAL_KILL_SWITCH';
export const EXIT_OK=0,EXIT_FAILURE=1,EXIT_MAINTENANCE=3;
export const MAINTENANCE_CODE='RELEASE_MAINTENANCE_MODE';
export function killSwitchState(binding){
 if(!binding||typeof binding!=='object'||binding.name!==undefined&&binding.name!==KILL_SWITCH_VAR)return {state:'missing',reason:'no '+KILL_SWITCH_VAR+' binding was found'};
 if(typeof binding.type!=='string')return {state:'missing',reason:KILL_SWITCH_VAR+' has no readable binding type'};
 if(binding.type!=='plain_text')return {state:'invalid',reason:KILL_SWITCH_VAR+' must be a plain_text binding (found '+binding.type+'); its value cannot be verified'};
 if(typeof binding.text!=='string')return {state:'missing',reason:KILL_SWITCH_VAR+' has no readable value'};
 if(binding.text==='0')return {state:'off',reason:KILL_SWITCH_VAR+' is explicitly "0"'};
 if(binding.text==='1')return {state:'engaged',reason:KILL_SWITCH_VAR+' is explicitly "1"'};
 return {state:'invalid',reason:KILL_SWITCH_VAR+' is not exactly "0" or "1" (value not shown); the Worker would treat it as enabled'};
}
// A declared local value must be exactly "0" or "1".
export function localKillSwitchState(config){
 const vars=config&&typeof config==='object'?config.vars:undefined;
 if(!vars||typeof vars!=='object'||!(KILL_SWITCH_VAR in vars))return {state:'undeclared'};
 const v=vars[KILL_SWITCH_VAR];
 if(v==='0')return {state:'off'};
 if(v==='1')return {state:'engaged'};
 return {state:'invalid',reason:'wrangler.jsonc declares '+KILL_SWITCH_VAR+' as something other than exactly "0" or "1"'};
}
// Deliberate maintenance: not a failure of the release machinery, but never a
// readiness pass either. Distinct code and exit status.
export class MaintenanceModeError extends Error{
 constructor(message,options){super(message,options);this.name='MaintenanceModeError';this.code=MAINTENANCE_CODE;this.exitCode=EXIT_MAINTENANCE;}
}
// Throws unless production is explicitly "0". Fail closed on every ambiguity.
export function assertKillSwitchReleasable(productionBinding,localConfig){
 const local=localKillSwitchState(localConfig),prod=killSwitchState(productionBinding);
 if(local.state==='invalid')throw Error('Kill switch state is malformed: '+local.reason+'. No production changes made.');
 if(prod.state==='missing'||prod.state==='invalid')throw Error('Kill switch state cannot be verified: '+prod.reason+'. A release fails closed on a missing, malformed or unverifiable '+KILL_SWITCH_VAR+'. No production changes made.');
 if(prod.state==='engaged')throw new MaintenanceModeError('Production kill switch is deliberately engaged ('+KILL_SWITCH_VAR+'="1", maintenance mode). This is intentional, not a defect, and it is not a readiness pass: the release is not performed and a disabled service is never reported release-ready. Disengage it through a reviewed production change first. No production changes made.');
 return {state:'off'};
}
// Only a directly raised maintenance error maps to its own status; everything
// else, including an error that merely wraps one, is a plain failure.
export function exitCodeFor(error){
 return error instanceof MaintenanceModeError&&error.exitCode===EXIT_MAINTENANCE?EXIT_MAINTENANCE:EXIT_FAILURE;
}
