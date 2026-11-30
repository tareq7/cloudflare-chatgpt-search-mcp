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
      try{const snapshot=await env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).snapshot();return Response.json({...snapshot,version:VERSION,source_commit:env.RELEASE_COMMIT||null},{headers:{'Cache-Control':'no-store'}});}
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
