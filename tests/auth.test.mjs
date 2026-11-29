import test from 'node:test';
import assert from 'node:assert/strict';

const auth = await import('../src/auth/owner-auth.js').catch(() => ({}));
const origin = 'https://search.example.com';
const credential = 'a'.repeat(64);
const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))).toString('hex');
const env = { OWNER_ID: 'owner-1', AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: digest, OWNER_SESSION_KEY: 'b'.repeat(64), PUBLIC_ORIGIN: origin };
const parsed = { clientId: 'https://chatgpt.com/oauth/client.json', scope: ['search:read', 'offline_access'], redirectUri: 'https://chatgpt.com/connector/oauth/search' };
function harness() {
  let completions = 0, approvals = 0;
  const issued = new Set();
  const binding = { getByName: () => ({
    issueConsent: async hash => { issued.add(hash); return true; },
    consumeConsent: async hash => issued.delete(hash),
    allowAuthAttempt: async () => true,
  }) };
  const oauth = {
    parseAuthRequest: async () => parsed,
    describeConsent: async () => ({ clientName: 'ChatGPT', clientDomain: 'chatgpt.com', redirectHost: 'chatgpt.com', scope: parsed.scope }),
    beginConsent: async () => ({ handle: 'bound-once', headers: new Headers({ 'Set-Cookie': '__Host-consent=nonce; Secure; HttpOnly; SameSite=Lax; Path=/' }) }),
    approveConsent: async (req, handle) => {
      approvals++;
      assert.equal(req.headers.get('cookie')?.includes('__Host-consent=nonce'), true);
      assert.equal(handle, 'bound-once');
      if (approvals > 1) throw new Error('Consent already used');
      return { request: parsed, headers: new Headers() };
    },
    completeAuthorization: async (grant) => {
      completions++;
      assert.equal(grant.userId, env.OWNER_ID);
      assert.deepEqual(grant.props, { role: 'owner', ownerId: 'owner-1', authEpoch: 2 });
      return { redirectTo: 'https://chatgpt.com/connector/oauth/search?code=opaque' };
    },
  };
  return { oauth, binding, completed: () => completions, approved: () => approvals };
}
async function ownerEnv(h) {
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('bound-once'))).toString('hex');
  await h.binding.getByName().issueConsent(hash);
  return { ...env, SEARCH_COORDINATOR: h.binding, OAUTH_PROVIDER: h.oauth };
}
function post(fields = {}, headers = {}) {
  return new Request(origin + '/authorize', { method: 'POST', headers: { origin, cookie: '__Host-consent=nonce', 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ handle: 'bound-once', credential, ...fields }) });
}
test('anonymous_cimd_cannot_mint_owner_grant', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function', 'owner authentication must exist');
  const h = harness();
  const res = await auth.authorizeOwner(new Request(origin + '/authorize?client_id=x'), await ownerEnv(h));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /type="password"/);
  assert.equal(h.completed(), 0);
  assert.match(res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(res.headers.get('referrer-policy'), 'same-origin', 'form POST must retain its browser Origin header');
  assert.match(res.headers.get('content-security-policy'), /form-action 'self' https:\/\/chatgpt\.com;/, 'Chrome must be able to follow the OAuth return redirect');
});
test('wrong_owner_is_denied_without_completing_consent', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function');
  const h = harness();
  assert.equal((await auth.authorizeOwner(post({ credential: 'wrong' }), await ownerEnv(h))).status, 403);
  assert.equal(h.completed(), 0); assert.equal(h.approved(), 0);
});
test('verified_owner_receives_owner_bound_grant_and_short_secure_session', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function');
  const h = harness();
  const res = await auth.authorizeOwner(post(), await ownerEnv(h));
  assert.equal(res.status, 302); assert.equal(h.completed(), 1);
  assert.match(res.headers.get('set-cookie'), /Secure; HttpOnly; SameSite=Lax/);
  assert.match(res.headers.get('set-cookie'), /Max-Age=900/);
});
test('cross_origin_consent_and_missing_browser_binding_are_denied', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function');
  const h = harness();
  assert.equal((await auth.authorizeOwner(post({}, { origin: 'https://evil.example' }), await ownerEnv(h))).status, 403);
  assert.equal((await auth.authorizeOwner(post({}, { cookie: '' }), await ownerEnv(h))).status, 400);
  assert.equal(h.completed(), 0);
});
test('consent_nonce_is_single_use', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function');
  const h = harness(); const e = await ownerEnv(h);
  assert.equal((await auth.authorizeOwner(post(), e)).status, 302);
  assert.equal((await auth.authorizeOwner(post(), e)).status, 400);
  assert.equal(h.completed(), 1);
});
test('old_access_and_refresh_epoch_and_legacy_external_roles_are_rejected', () => {
  assert.equal(typeof auth.isOwnerContext, 'function');
  for (const props of [null, { role: 'chatgpt' }, { role: 'agent' }, { role: 'owner', ownerId: 'other', authEpoch: 2 }, { role: 'owner', ownerId: 'owner-1', authEpoch: 1 }]) assert.equal(auth.isOwnerContext(props, env), false);
  assert.equal(auth.isOwnerContext({ role: 'owner', ownerId: 'owner-1', authEpoch: 2 }, env), true);
  assert.equal(auth.isOwnerContext({ role: 'owner', ownerId: 'owner-1', authEpoch: 2 }, {}), false);
});
test('owner_guard_rejects_old_token_before_calling_any_tool', async () => {
  assert.equal(typeof auth.withOwnerGuard, 'function');
  let calls = 0;
  const handler = auth.withOwnerGuard(async () => { calls++; return new Response('ok'); });
  const res = await handler(new Request(origin + '/mcp'), env, { props: { role: 'chatgpt' } });
  assert.equal(res.status, 401); assert.equal(calls, 0);
});
test('owner_configuration_is_fail_closed', async () => {
  assert.equal(typeof auth.authorizeOwner, 'function');
  const h = harness();
  const res = await auth.authorizeOwner(new Request(origin + '/authorize'), { OAUTH_PROVIDER: h.oauth });
  assert.equal(res.status, 503); assert.equal(h.completed(), 0);
});
test('atomic_owner_gate_prevents_duplicate_grants_when_KV_consent_reads_race', async () => {
  const h = harness();
  // Model the SDK's documented get/delete race: both KV approvals may succeed.
  h.oauth.approveConsent = async () => ({ request: parsed, headers: new Headers() });
  const e = await ownerEnv(h);
  const results = await Promise.all([auth.authorizeOwner(post(), e), auth.authorizeOwner(post(), e)]);
  assert.deepEqual(results.map(r => r.status).sort(), [302, 400]);
  assert.equal(h.completed(), 1);
});
test('authentication_store_outage_never_mints_a_grant', async () => {
  const h = harness(); const e = await ownerEnv(h);
  e.SEARCH_COORDINATOR = { getByName: () => ({ allowAuthAttempt: async () => { throw new Error('offline'); } }) };
  assert.equal((await auth.authorizeOwner(post(), e)).status, 503);
  assert.equal(h.completed(), 0);
});
