// One cancellation vocabulary, shared by runs, providers, the coordinator and telemetry.
// Any abort reason (a DOMException AbortError, the MCP SDK's string reason or coded
// SdkError on a closed connection, a TimeoutError, a deadline error) becomes one of two
// coded errors: DEADLINE_EXCEEDED for timeouts, CANCELLED for everything else. The
// original reason is kept as a non-enumerable `cause`, so it never reaches results or
// telemetry. Pure: no runtime imports.
const TIMEOUT_CODES=new Set(['DEADLINE_EXCEEDED']);
export function abortError(reason){
 if(reason?.code==='CANCELLED'||TIMEOUT_CODES.has(reason?.code))return reason;
 const timeout=reason?.name==='TimeoutError';
 const error=Object.assign(new Error(timeout?'Tool deadline exceeded.':'Request cancelled.'),{code:timeout?'DEADLINE_EXCEEDED':'CANCELLED'});
 if(reason!==undefined)Object.defineProperty(error,'cause',{value:reason,enumerable:false});
 return error;
}
// A caller's cancellation: a CANCELLED code, or an uncoded AbortError (fetch, AbortController.abort()).
export const isCancellation=error=>error?.code==='CANCELLED'||(typeof error?.code!=='string'&&error?.name==='AbortError');
// Throws the normalized reason when the signal has already been aborted.
export function throwIfAborted(signal){if(signal?.aborted)throw abortError(signal.reason);}
// Why a run ended early: the code that labels its unfinished work in partial snapshots.
export const endCode=run=>run?.signal?.aborted&&abortError(run.signal.reason).code==='CANCELLED'?'CANCELLED':'DEADLINE_EXCEEDED';
