import worker, { createProvider } from '../../src/index.js';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
export { SearchCoordinator } from '../../src/coordinator.js';
let legacy;
export default { async fetch(request, env, ctx) {
  // Miniflare's socket Host is localhost; Cloudflare supplies the public Host.
  const headers = new Headers(request.headers); headers.set('Host', new URL(request.url).host);
  request = new Request(request, { headers });
  if (new URL(request.url).pathname === '/test/coordinator') {
    const { method, args, name = env.OWNER_ID } = await request.json();
    if (!['issueConsent', 'consumeConsent', 'allowAuthAttempt', 'reserve', 'finish', 'snapshot'].includes(method)) return new Response('Forbidden', { status: 403 });
    return Response.json(await env.SEARCH_COORDINATOR.getByName(name)[method](...args));
  }
  if (request.headers.get('x-test-legacy') === '1') {
    legacy ??= new OAuthProvider({ apiRoute: '/mcp', apiHandler: { fetch: () => new Response('legacy') },
      defaultHandler: { async fetch(req, e) {
        const parsed = await e.OAUTH_PROVIDER.parseAuthRequest(req);
        const completed = await e.OAUTH_PROVIDER.completeAuthorization({ request: parsed, userId: 'chatgpt-web', metadata: {}, scope: parsed.scope, props: { role: 'chatgpt' } });
        return Response.redirect(completed.redirectTo, 302);
      } }, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token',
      clientIdMetadataDocumentEnabled: true, scopesSupported: ['search:read', 'offline_access'], requiredScopes: ['search:read'],
      resourceMetadata: { resource: env.PUBLIC_ORIGIN + '/mcp', authorization_servers: [env.PUBLIC_ORIGIN] },
    });
    return legacy.fetch(request, env, ctx);
  }
  return worker.fetch(request, env, ctx);
} };
