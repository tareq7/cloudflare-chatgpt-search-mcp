import {createMcpHandler} from 'agents/mcp/server';
import {createServer} from './server.js';
import {boundedMcpRequest} from './core/request-body.js';
export function createTransport(env){
 const host=new URL(env.PUBLIC_ORIGIN).hostname;
 const handler=createMcpHandler(()=>createServer(env),{route:'/mcp',legacy:'stateless',responseMode:'auto',maxRequestBodySize:32768,allowedHostnames:[host],allowedOriginHostnames:[host,'chatgpt.com'],corsOptions:{origin:'https://chatgpt.com',methods:'GET, POST, OPTIONS',headers:'Content-Type, Authorization, MCP-Protocol-Version'},onerror(){console.error('MCP request failed');}});
 return async(request,bindings,ctx)=>{const bounded=await boundedMcpRequest(request);return bounded instanceof Response?bounded:handler(bounded,bindings,ctx);};
}
