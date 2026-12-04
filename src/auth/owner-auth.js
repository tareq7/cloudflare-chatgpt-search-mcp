// OAuth identifies the client; this module separately authenticates the owner.
const encoder = new TextEncoder();
const COOKIE = '__Host-search-owner';
const SESSION_SECONDS = 900;
const HEADERS = {
  'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; base-uri 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
};
const reply = (message, status, extra) => new Response(message, { status, headers: { ...HEADERS, ...extra } });
function configured(env) {
  return /^[a-f0-9]{64}$/.test(env.OWNER_CREDENTIAL_SHA256 || '') && /^[a-f0-9]{64}$/.test(env.OWNER_SESSION_KEY || '') &&
    typeof env.OWNER_ID === 'string' && env.OWNER_ID.length > 0 && env.OWNER_ID.length <= 100 &&
    Number.isSafeInteger(Number(env.AUTH_EPOCH)) && Number(env.AUTH_EPOCH) >= 2 && Boolean(env.PUBLIC_ORIGIN) && Boolean(env.SEARCH_COORDINATOR);
}
export function isOwnerContext(props, env) {
  return typeof env.OWNER_ID === 'string' && env.OWNER_ID.length > 0 && Number(env.AUTH_EPOCH) >= 2 &&
    Number.isSafeInteger(Number(env.AUTH_EPOCH)) && props?.role === 'owner' &&
    props.ownerId === env.OWNER_ID && props.authEpoch === Number(env.AUTH_EPOCH);
}
export function withOwnerGuard(next) {
  return async (request, env, ctx) => {
    if (!isOwnerContext(ctx?.props, env)) return reply('Owner authentication required. Reconnect this app.', 401, {
      'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    });
    return next(request, env, ctx);
  };
}
export function isChatGPTClient(clientId) {
  try {
    const u = new URL(clientId);
    return u.protocol === 'https:' && u.hostname === 'chatgpt.com' && !u.port && !u.search && !u.hash && !u.username && !u.password &&
      (u.pathname === '/oauth/client.json' || /^\/oauth\/[A-Za-z0-9._~-]+\/client\.json$/.test(u.pathname));
  } catch { return false; }
}
function allowedRequest(parsed) {
  return isChatGPTClient(parsed.clientId) && Array.isArray(parsed.scope) && parsed.scope.includes('search:read') &&
    parsed.scope.every(s => ['search:read', 'offline_access'].includes(s));
}
// Session payloads are UTF-8 then base64. ASCII payloads encode exactly as the
// previous btoa(JSON) form, so existing owner sessions remain valid.
const toBase64 = text => btoa(Array.from(encoder.encode(text), b => String.fromCharCode(b)).join(''));
// LEGACY COMPATIBILITY (explicit, security-reviewed): sessions minted before
// UTF-8 encoding used btoa(JSON), i.e. Latin-1 bytes, and carry no marker. New
// sessions sign `sessionEncoding: 'utf-8'` inside the payload. Guessing the
// encoding from the bytes is ambiguous (Latin-1 "Ã©" is also UTF-8 "é"), so the
// signed marker alone decides it: the payload is first read as Latin-1 (always
// succeeds; JSON structure is ASCII) to find the marker. Unmarked payloads are
// legacy and stay Latin-1, never re-read as UTF-8; marked payloads are strictly
// re-decoded as UTF-8; any other marker is rejected. ASCII payloads are
// identical either way. This runs only AFTER the HMAC check has passed, so
// unauthenticated bytes are never decoded or parsed. Legacy UNBOUND sessions
// still fail the clientId check and require reauthentication, and every
// session is still compared with the approved request's clientId.
const SESSION_ENCODING = 'utf-8';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseSessionPayload = data => {
  const latin1 = atob(data);
  const legacy = JSON.parse(latin1);
  if (!isObject(legacy)) return null;
  if (!Object.hasOwn(legacy, 'sessionEncoding')) return legacy;
  if (legacy.sessionEncoding !== SESSION_ENCODING) return null;
  const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(latin1, c => c.charCodeAt(0))));
  return isObject(payload) && payload.sessionEncoding === SESSION_ENCODING ? payload : null;
};
const FORM_TIMEOUT_MS = 5000;
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
async function credentialMatches(value, digest) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return false;
  const actual = hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  let difference = 0;
  for (let i = 0; i < 64; i++) difference |= actual.charCodeAt(i) ^ digest.charCodeAt(i);
  return difference === 0;
}
async function sessionKey(env) {
  const bytes = Uint8Array.from(env.OWNER_SESSION_KEY.match(/../g), x => parseInt(x, 16));
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function makeSession(env, clientId) {
  const data = toBase64(JSON.stringify({ role: 'owner', ownerId: env.OWNER_ID, authEpoch: Number(env.AUTH_EPOCH), clientId, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS, sessionEncoding: SESSION_ENCODING }));
  const signature = hex(await crypto.subtle.sign('HMAC', await sessionKey(env), encoder.encode(data)));
  return `${COOKIE}=${data}.${signature}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`;
}
async function ownerSessionClientId(request, env) {
  try {
    const value = (request.headers.get('cookie') || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
    if (!value || value.length > 1500) return null;
    const [data, signature, extra] = value.split('.');
    if (extra || !/^[a-f0-9]{64}$/.test(signature || '')) return null;
    if (!await crypto.subtle.verify('HMAC', await sessionKey(env), Uint8Array.from(signature.match(/../g), x => parseInt(x, 16)), encoder.encode(data))) return null;
    const payload = parseSessionPayload(data); const now = Math.floor(Date.now() / 1000);
    if (!payload || !isOwnerContext(payload, env) || !Number.isInteger(payload.exp) || payload.exp <= now || payload.exp > now + SESSION_SECONDS) return null;
    return typeof payload.clientId === 'string' && isChatGPTClient(payload.clientId) ? payload.clientId : null;
  } catch { return null; }
}
async function hasOwnerSession(request, env, clientId) {
  const bound = await ownerSessionClientId(request, env);
  return Boolean(bound && clientId && bound === clientId);
}
async function boundedForm(request) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get('content-type') || '')) throw new Error('Invalid form');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Missing form');
  const chunks = []; let size = 0, timer;
  // A stalled consent body must not hold the request open indefinitely.
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Form timeout')), FORM_TIMEOUT_MS); });
  expired.catch(() => {});
  try {
    while (true) { const { value, done } = await Promise.race([reader.read(), expired]); if (done) break; size += value.byteLength; if (size > 8192) throw new Error('Form too large'); chunks.push(value); }
  } finally { clearTimeout(timer); reader.cancel().catch(() => {}); }
  const all = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new URLSearchParams(new TextDecoder().decode(all));
}
function consentPage(details, handle, hasSession) {
  const escape = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const escaped = escape(handle);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Search MCP</title><style>body{font:17px system-ui;max-width:540px;margin:10vh auto;padding:24px;line-height:1.5}input{display:block;width:95%;padding:12px;margin:16px 0}button{padding:12px 20px}</style><h1>Connect Search MCP</h1><p>Allow ${escape(details.clientName)} from <strong>${escape(details.clientDomain)}</strong> to search and read public sources.</p><p>Access goes to <strong>${escape(details.redirectHost)}</strong>.</p><p>Permissions: ${details.scope.map(escape).join(", ")}</p><form method="post" action="/authorize"><input type="hidden" name="handle" value="${escaped}">${hasSession ? '<p>Owner session verified.</p>' : '<label>Owner credential<input type="password" name="credential" autocomplete="current-password" required maxlength="64"></label>'}<button type="submit">Authorize ChatGPT</button></form></html>`;
}
export async function authorizeOwner(request, env) {
  if (!configured(env)) return reply('Owner authentication is not configured.', 503);
  const oauth = env.OAUTH_PROVIDER;
  const coordinator = env.SEARCH_COORDINATOR.getByName(env.OWNER_ID);
  const storeCall = async (method, ...args) => { try { return await coordinator[method](...args); } catch { const error = new Error('Owner authentication storage unavailable'); error.code = 'AUTH_STORE'; throw error; } };
  const hash = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  try {
    if (request.method === 'GET') {
      const bucket = await hash(env.OWNER_SESSION_KEY + ':' + (request.headers.get('cf-connecting-ip') || 'unknown'));
      if (!await storeCall('allowAuthAttempt', bucket, 'start')) return reply('Too many connection attempts. Try again later.', 429, { 'Retry-After': '600' });
      const parsed = await oauth.parseAuthRequest(request);
      if (!allowedRequest(parsed)) return reply('Client or scope is not allowed.', 403);
      const details = await oauth.describeConsent(parsed);
      const transaction = await oauth.beginConsent(parsed);
      await storeCall('issueConsent', await hash(transaction.handle));
      const headers = new Headers(HEADERS);
      for (const [key, value] of transaction.headers) headers.append(key, value);
      return new Response(consentPage(details, transaction.handle, await hasOwnerSession(request, env, parsed.clientId)), { headers });
    }
    if (request.method !== 'POST') return reply('Method not allowed', 405, { Allow: 'GET, POST' });
    if (request.headers.get('origin') !== env.PUBLIC_ORIGIN) return reply('Invalid consent origin.', 403);
    if (!request.headers.get('cookie')) return reply('Consent browser binding is required.', 400);
    const bucket = await hash(env.OWNER_SESSION_KEY + ':' + (request.headers.get('cf-connecting-ip') || 'unknown'));
    if (!await storeCall('allowAuthAttempt', bucket, 'verify')) return reply('Too many owner login attempts. Try again later.', 429, { 'Retry-After': '600' });
    const form = await boundedForm(request);
    const credentialVerified = await credentialMatches(form.get('credential'), env.OWNER_CREDENTIAL_SHA256);
    const sessionClientId = credentialVerified ? null : await ownerSessionClientId(request, env);
    if (!credentialVerified && !sessionClientId) return reply('Owner authentication failed. Start the connection again.', 403);
    const handle = form.get('handle');
    if (!handle || handle.length > 1024) return reply('Invalid consent.', 400);
    if (!await storeCall('consumeConsent', await hash(handle))) return reply('Consent expired or already used.', 400);
    const approved = await oauth.approveConsent(request, handle);
    if (!allowedRequest(approved.request)) return reply('Client or scope is not allowed.', 403);
    if (!credentialVerified && approved.request.clientId !== sessionClientId) return reply('Owner authentication failed. Start the connection again.', 403);
    // Build the owner session before the grant is stored, so a session failure
    // can never leave a completed grant behind an error page.
    const sessionCookie = await makeSession(env, approved.request.clientId);
    const completed = await oauth.completeAuthorization({ request: approved.request, userId: env.OWNER_ID,
      metadata: { clientId: approved.request.clientId }, scope: approved.request.scope,
      props: { role: 'owner', ownerId: env.OWNER_ID, authEpoch: Number(env.AUTH_EPOCH) } });
    const headers = new Headers(HEADERS);
    for (const [key, value] of approved.headers) headers.append(key, value);
    headers.set('Location', completed.redirectTo); headers.append('Set-Cookie', sessionCookie);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error.code === 'AUTH_STORE') return reply('Owner authentication is temporarily unavailable.', 503);
    return reply('Authorization expired or could not be verified. Start the connection again.', 400);
  }
}
