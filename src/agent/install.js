// Connects the agent-facing checks to the MCP SDK (@modelcontextprotocol/server).
//  - validateToolInput: runs prepareArguments before the SDK's own validation,
//    so unknown names are rejected with suggestions instead of silently dropped,
//    and harmless mistakes are fixed and reported.
//  - executeToolHandler: returns the structured error for rejected input, and
//    adds `input_warnings` to successful results.
//  - tools/call for an unknown tool name: a structured error with the closest
//    names instead of a bare protocol error.
// tests/agent-interface.test.mjs exercises all three through a real MCP client,
// so an SDK upgrade that changes these hooks fails loudly.
import {prepareArguments,jsonSchemaFor,issuesToFields,closestNames} from './arguments.js';
import {errorValue} from './errors.js';
import {ALL_TOOL_NAMES,ADMIN_TOOL_NAMES} from '../catalog.js';

const REJECTED=Symbol('rejected_input');
// The listed tool to use instead of a hidden one.
const REPLACEMENT=Object.freeze({research_session:'research_start',validate_citation:'verify_passages',jina_read:'fetch',jina_search:'web_search',tavily_search:'web_search',brave_search:'web_search',you_free_search:'web_search',tavily_extract:'batch_read',tavily_map:'discover_site',tavily_crawl:'discover_site',tavily_research:'research_start',tavily_research_status:'research_status',jina_rerank:'web_search'});
// Error results stay inside the same 128 KiB envelope as tool results: bulky
// guidance is dropped first, then the error is reduced to its essentials.
const MAX_RESULT_BYTES=131072;
const sizeOf=value=>new TextEncoder().encode(JSON.stringify(value)).byteLength*2+64;
export function boundedError(value){
 if(sizeOf(value)<=MAX_RESULT_BYTES)return value;
 const {suggested_call,input_warnings,accepted_arguments,available_tools,...rest}=value;
 const trimmed={...rest,...(Array.isArray(rest.fields)?{fields:rest.fields.slice(0,10)}:{}),truncated:true};
 if(sizeOf(trimmed)<=MAX_RESULT_BYTES)return trimmed;
 return {error:String(value.error||'Tool failed.').slice(0,500),code:value.code,retryable:value.retryable,hint:value.hint,truncated:true};
}
export function toolResult(value,{isError=false}={}){
 const shaped=isError?boundedError(value):value;
 return {...(isError?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(shaped)}],structuredContent:shaped};
}
function invalidArgumentResult(tool,prepared){
 const e=prepared.error;
 const problems=e.fields.map(f=>f.field+': '+f.problem).join('; ');
 const value=errorValue({code:'INVALID_ARGUMENT',message:'Invalid arguments for '+tool+': '+problems,fields:e.fields,accepted_arguments:e.accepted,
  suggested_call:Object.keys(e.suggested_arguments||{}).length&&e.fields.every(f=>f.did_you_mean?.length===1||f.problem.startsWith('unknown argument'))?{tool,arguments:e.suggested_arguments}:undefined},{tool});
 if(prepared.warnings?.length)value.input_warnings=prepared.warnings;
 return toolResult(value,{isError:true});
}
function addWarnings(result,warnings){
 if(!warnings?.length||!result||result.isError||!result.structuredContent||typeof result.structuredContent!=='object')return result;
 const structuredContent={...result.structuredContent,input_warnings:warnings};
 const content=Array.isArray(result.content)&&result.content[0]?.type==='text'?[{type:'text',text:JSON.stringify(structuredContent)},...result.content.slice(1)]:result.content;
 return {...result,structuredContent,content};
}

export function installAgentInterface(mcp,{onRejection,profileOf}={}){
 const validate=mcp.validateToolInput.bind(mcp),execute=mcp.executeToolHandler.bind(mcp);
 const warningsFor=new WeakMap();
 mcp.validateToolInput=async(tool,args,name)=>{
  // The SDK's input element cap (maxToolInputElements) runs first, before any
  // work on the arguments: without an inputSchema the SDK only counts elements.
  await validate({...tool,inputSchema:undefined},args,name);
  const json=jsonSchemaFor(tool.inputSchema);
  let prepared=prepareArguments(name,json,args??{});
  if(!prepared.error&&tool.inputSchema?.safeParse){
   const parsed=tool.inputSchema.safeParse(prepared.args);
   if(!parsed.success)prepared={error:{fields:issuesToFields(parsed.error.issues,json),accepted:Object.keys(json.properties||{}),suggested_arguments:{}},warnings:prepared.warnings};
  }
  if(prepared.error){
   try{await onRejection?.(name);}catch{/* Telemetry is best-effort. */}
   return {[REJECTED]:invalidArgumentResult(name,prepared)};
  }
  const data=await validate(tool,prepared.args,name);
  if(prepared.warnings.length&&data&&typeof data==='object')warningsFor.set(data,prepared.warnings);
  return data;
 };
 mcp.executeToolHandler=async(tool,args,ctx)=>{
  if(args&&args[REJECTED])return args[REJECTED];
  const result=await execute(tool,args,ctx);
  return args&&typeof args==='object'?addWarnings(result,warningsFor.get(args)):result;
 };
 // Unknown tool names get a structured, actionable error. These are SDK internals
 // (@modelcontextprotocol/server 2.3.1, pinned exactly): if they change, fail at
 // startup rather than silently losing the hidden-tool answer.
 const original=mcp.server._getRequestHandler?.('tools/call');
 if(typeof original!=='function'||!(mcp.server._requestHandlers instanceof Map)||typeof mcp.server._wrapHandler!=='function')throw new Error('Unsupported @modelcontextprotocol/server version: the tools/call handler hooks were not found (src/agent/install.js).');
 {
  // The unknown-tool answer goes through the SDK's own tools/call result wrapper.
  const unknown=mcp.server._wrapHandler('tools/call',async request=>{
   const name=String(request?.params?.name||'');
   const available=Object.keys(mcp._registeredTools).filter(n=>mcp._registeredTools[n].enabled!==false).sort();
   const hidden=ALL_TOOL_NAMES.includes(name);
   const near=hidden&&REPLACEMENT[name]?[REPLACEMENT[name]]:closestNames(name,available);
   // Provider tools need TOOL_PROFILE=extended (and the provider configured); admin tools need full.
   const profile=ADMIN_TOOL_NAMES.includes(name)?'full':'extended';
   return toolResult(errorValue({code:'UNKNOWN_TOOL',message:hidden?'Tool '+name+' exists but is not listed with TOOL_PROFILE='+(profileOf?.()||'core')+' on this server.':'There is no tool named '+name+'.',
    hint:hidden?'Use '+(near[0]||'web_search')+' instead. The server owner can list '+name+' with TOOL_PROFILE='+profile+(profile==='extended'?' when its provider is configured':'')+'.':'Call one of the tools in available_tools.',did_you_mean:near,available_tools:available}),{isError:true});
  });
  mcp.server._requestHandlers.set('tools/call',async(request,ctx)=>{
   const name=request?.params?.name;
   return typeof name==='string'&&!mcp._registeredTools[name]?unknown(request,ctx):original(request,ctx);
  });
 }
 return mcp;
}
