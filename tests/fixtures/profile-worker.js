// Test-only Worker: sends MCP requests straight to the owner coordinator (no
// OAuth), so tests/runtime/tool-profiles.test.mjs can list tools per profile.
export {SearchCoordinator} from '../../src/coordinator.js';
export default {async fetch(request,env){
 // Miniflare's socket Host is localhost; Cloudflare supplies the public Host.
 const headers=new Headers(request.headers);headers.set('Host',new URL(request.url).host);
 request=new Request(request,{headers});
 const coordinator=env.SEARCH_COORDINATOR.getByName(env.OWNER_ID);
 if(new URL(request.url).pathname==='/snapshot')return Response.json(await coordinator.snapshot());
 return coordinator.handleMcp(request);
}};
