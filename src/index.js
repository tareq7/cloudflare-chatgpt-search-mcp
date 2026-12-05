import OAuthProvider, { OAuthError } from '@cloudflare/workers-oauth-provider';
import { authorizeOwner, isOwnerContext, withOwnerGuard } from './auth/owner-auth.js';

export { SearchCoordinator } from './coordinator.js';

import {VERSION,TOOL_NAMES,toolProfile} from './catalog.js';
import {catalogState} from './tool-profiles.js';
import {releaseReadiness} from './release-readiness.js';
import {SCHEMA_HASH,SCHEMA_VERSION,TOOL_SCHEMA} from './generated/tool-schema.js';
export {VERSION};
export function createProvider(origin) {
  const resource = origin + '/mcp';
  const host = new URL(origin).hostname;
  const apiHandler = { fetch: withOwnerGuard(async (request, env, ctx) => {
    // The schemas of the tools this deployment lists (TOOL_PROFILE and configured providers).
    if(request.method==='GET'&&new URL(request.url).pathname==='/mcp/schema'){
      const catalog=catalogState(env);
      return Response.json({version:VERSION,schema_sha256:SCHEMA_HASH,...catalog,tools:catalog.listed_tools.map(name=>TOOL_SCHEMA.find(t=>t.name===name)).filter(Boolean)},{headers:{'Cache-Control':'no-store'}});
    }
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
        let snapshot;
        try{snapshot=await env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).snapshot();}catch{return new Response(null,{status:503,headers});}
        const {status,body}=releaseReadiness({snapshot,env,version:VERSION,schemaHash:SCHEMA_HASH,toolCount:TOOL_NAMES.length,catalog:catalogState(env)});
        return body?Response.json(body,{status,headers}):new Response(null,{status,headers});
      }
      if (request.method === 'GET' && (path === '/' || path === '/health')) return Response.json({
        ok: true, service: 'Search MCP', version: VERSION, source_commit:env.RELEASE_COMMIT||null, schema_version:SCHEMA_VERSION,schema_sha256:SCHEMA_HASH, mcp: '/mcp',
        authentication: 'Owner credential + OAuth 2.1 + PKCE',
        // tools: the core tools every profile lists. The exact list for this
        // deployment is in the owner-authenticated /mcp/schema and /mcp/readiness.
        tools: TOOL_NAMES,
        tool_profile: toolProfile(env),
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
