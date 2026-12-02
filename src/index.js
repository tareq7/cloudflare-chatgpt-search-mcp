import OAuthProvider, { OAuthError } from '@cloudflare/workers-oauth-provider';
import { authorizeOwner, isOwnerContext, withOwnerGuard } from './auth/owner-auth.js';

export { SearchCoordinator } from './coordinator.js';

import {VERSION,TOOL_NAMES} from './catalog.js';
import {SCHEMA_HASH,SCHEMA_VERSION,TOOL_SCHEMA} from './generated/tool-schema.js';
export {VERSION};
export function createProvider(origin) {
  const resource = origin + '/mcp';
  const host = new URL(origin).hostname;
  const apiHandler = { fetch: withOwnerGuard(async (request, env, ctx) => {
    if(request.method==='GET'&&new URL(request.url).pathname==='/mcp/schema')return Response.json({version:VERSION,schema_sha256:SCHEMA_HASH,tools:TOOL_SCHEMA},{headers:{'Cache-Control':'no-store'}});
    if(request.method==='GET'&&new URL(request.url).pathname==='/mcp/readiness'){
      try{const snapshot=await env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).snapshot();return Response.json({...snapshot,worker_version:VERSION,worker_source_commit:env.RELEASE_COMMIT||null},{headers:{'Cache-Control':'no-store'}});}
      catch{return Response.json({status:'unavailable',code:'READINESS_UNAVAILABLE'},{status:503,headers:{'Cache-Control':'no-store'}});}
    }
    return env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).handleMcp(request);
  }) };
  return new OAuthProvider({
    apiRoute: '/mcp', apiHandler,
    onError() { /* Expected OAuth denials contain no operational event worth logging. */ },
    defaultHandler: { async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (path === '/authorize') return authorizeOwner(request, env);
      // Separate, read-only release probe. This credential is never accepted
      // by OAuth, MCP tools, owner consent or the token endpoint.
      if (path === '/release/readiness') {
        const headers={'Cache-Control':'no-store','Content-Type':'application/json'};
        if(request.method!=='GET')return new Response(null,{status:405,headers});
        const key=env.RELEASE_READINESS_SHA256;
        const token=request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        if(!/^[a-f0-9]{64}$/.test(key||'')||!token)return new Response(null,{status:401,headers});
        const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));
        const expected=Uint8Array.from(key.match(/../g),x=>parseInt(x,16));
        let different=0;for(let i=0;i<32;i++)different|=digest[i]^expected[i];
        if(different)return new Response(null,{status:401,headers});
        try{
          const snapshot=await env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).snapshot();
          if(snapshot.version!==VERSION||snapshot.source_commit!==(env.RELEASE_COMMIT||null)||snapshot.schema_sha256!==SCHEMA_HASH||snapshot.tools?.length!==TOOL_NAMES.length||snapshot.kill_switch===true)throw Error('Coordinator not ready');
          return Response.json({ok:true,version:VERSION,source_commit:env.RELEASE_COMMIT||null,schema_sha256:SCHEMA_HASH,tool_count:TOOL_NAMES.length},{headers});
        }catch{return new Response(null,{status:503,headers});}
      }
      if (request.method === 'GET' && (path === '/' || path === '/health')) return Response.json({
        ok: true, service: 'Search MCP', version: VERSION, source_commit:env.RELEASE_COMMIT||null, schema_version:SCHEMA_VERSION,schema_sha256:SCHEMA_HASH, mcp: '/mcp',
        authentication: 'Owner credential + OAuth 2.1 + PKCE',
        tools: TOOL_NAMES,
        integration_revision:'v'+VERSION,
      }, { headers: { 'Cache-Control': 'no-store' } });
      return new Response('Not found', { status: 404 });
    } },
    authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token',
    scopesSupported: ['search:read', 'offline_access'],
    resourceMetadata: { resource, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Search MCP' },
    requiredScopes: ['search:read'], clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600, refreshTokenTTL: 2592000,
    tokenExchangeCallback({ props, env }) {
      if (!isOwnerContext(props, env)) throw new OAuthError('invalid_grant', { description: 'Owner authorization has changed. Reconnect this app.' });
    },
    // No external-token or anonymous-agent bypass: every grant is owner-bound.
  });
}
let cachedOrigin, cachedProvider;
export default { async fetch(request, env, ctx) {
  const origin = env.PUBLIC_ORIGIN;
  if (!origin || new URL(request.url).origin !== origin) return new Response('Invalid service origin', { status: 421 });
  if (cachedOrigin !== origin) { cachedProvider = createProvider(origin); cachedOrigin = origin; }
  return cachedProvider.fetch(request, env, ctx);
} };
