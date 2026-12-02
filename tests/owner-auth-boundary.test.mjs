import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeOwner } from '../src/auth/owner-auth.js';

const origin = 'https://search.example.com';
const credential = 'a'.repeat(64);
const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))).toString('hex');
const parsed = { clientId: 'https://chatgpt.com/oauth/client.json', scope: ['search:read'], redirectUri: 'https://chatgpt.com/cb' };
const sha = async v => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))).toString('hex');
async function setup(ownerId) {
  const issued = new Set([await sha('h')]); const state = { completions: 0 };
  const binding = { getByName: () => ({ issueConsent: async h => { issued.add(h); return true; }, consumeConsent: async h => issued.delete(h), allowAuthAttempt: async () => true }) };
  const oauth = {
    parseAuthRequest: async () => parsed,
    describeConsent: async () => ({ clientName: 'ChatGPT', clientDomain: 'chatgpt.com', redirectHost: 'chatgpt.com', scope: parsed.scope }),
    beginConsent: async () => ({ handle: 'h2', headers: new Headers() }),
    approveConsent: async () => ({ request: parsed, headers: new Headers() }),
    completeAuthorization: async () => { state.completions++; return { redirectTo: 'https://chatgpt.com/cb?code=x' }; },
  };
  return { state, env: { OWNER_ID: ownerId, AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: digest, OWNER_SESSION_KEY: 'b'.repeat(64), PUBLIC_ORIGIN: origin, SEARCH_COORDINATOR: binding, OAUTH_PROVIDER: oauth } };
}
const post = (body, cookie = 'c=1') => new Request(origin + '/authorize', { method: 'POST', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body, duplex: 'half' });

test('non-Latin-1 OWNER_ID completes authorization and its owner session round-trips', async () => {
  const { state, env } = await setup('مالك-1');
  const res = await authorizeOwner(post(new URLSearchParams({ handle: 'h', credential })), env);
  assert.equal(res.status, 302, 'a stored grant must not be reported to the owner as a failure');
  assert.equal(state.completions, 1);
  const session = res.headers.get('set-cookie').match(/__Host-search-owner=[^;]+/)[0];
  const page = await authorizeOwner(new Request(origin + '/authorize?client_id=x', { headers: { cookie: session } }), env);
  assert.match(await page.text(), /Owner session verified/);
});

test('ASCII owner session cookies keep their existing encoding', async () => {
  const { env } = await setup('owner-1');
  const res = await authorizeOwner(post(new URLSearchParams({ handle: 'h', credential })), env);
  const data = res.headers.get('set-cookie').match(/__Host-search-owner=([^.;]+)\./)[1];
  assert.equal(JSON.parse(atob(data)).ownerId, 'owner-1');
});

test('a stalled consent form body is rejected within a deadline without completing consent', async () => {
  const { state, env } = await setup('owner-1');
  let cancelled = false;
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('handle=h&')); }, cancel() { cancelled = true; } });
  const started = Date.now();
  const outcome = await Promise.race([authorizeOwner(post(body), env), new Promise(r => setTimeout(() => r('hung'), 8000))]);
  assert.notEqual(outcome, 'hung', 'consent form read must be bounded');
  assert.equal(outcome.status, 400);
  assert.ok(Date.now() - started < 8000);
  assert.equal(state.completions, 0);
  assert.equal(cancelled, true);
});
