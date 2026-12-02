import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeOwner } from '../src/auth/owner-auth.js';

const origin = 'https://search.example.com';
const credential = 'a'.repeat(64);
const keyHex = 'b'.repeat(64);
const clientA = 'https://chatgpt.com/oauth/client.json';
const clientB = 'https://chatgpt.com/oauth/other-client/client.json';
const sha = async v => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))).toString('hex');
const digest = await sha(credential);
const hmacKey = await crypto.subtle.importKey('raw', Buffer.from(keyHex, 'hex'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const sign = async data => Buffer.from(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(data))).toString('hex');
const exp = () => Math.floor(Date.now() / 1000) + 600;
// Legacy mint: btoa(JSON) of a Latin-1 string (what pre-UTF-8 builds produced).
const legacyCookie = async payload => { const data = btoa(JSON.stringify(payload)); return `__Host-search-owner=${data}.${await sign(data)}`; };

async function setup({ ownerId = 'owner-1', approvedClient = clientA } = {}) {
  const issued = new Set([await sha('h')]); const state = { completions: 0, signsAtCompletion: null };
  const binding = { getByName: () => ({ issueConsent: async h => { issued.add(h); return true; }, consumeConsent: async h => issued.delete(h), allowAuthAttempt: async () => true }) };
  const parsed = { clientId: approvedClient, scope: ['search:read'], redirectUri: 'https://chatgpt.com/cb' };
  const oauth = {
    parseAuthRequest: async () => parsed,
    describeConsent: async () => ({ clientName: 'ChatGPT', clientDomain: 'chatgpt.com', redirectHost: 'chatgpt.com', scope: parsed.scope }),
    beginConsent: async () => ({ handle: 'h2', headers: new Headers() }),
    approveConsent: async () => ({ request: parsed, headers: new Headers() }),
    completeAuthorization: async () => { state.completions++; state.signsAtCompletion = signCalls; return { redirectTo: 'https://chatgpt.com/cb?code=x' }; },
  };
  return { state, env: { OWNER_ID: ownerId, AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: digest, OWNER_SESSION_KEY: keyHex, PUBLIC_ORIGIN: origin, SEARCH_COORDINATOR: binding, OAUTH_PROVIDER: oauth } };
}
let signCalls = 0;
const realSign = crypto.subtle.sign.bind(crypto.subtle);
crypto.subtle.sign = (...args) => { signCalls++; return realSign(...args); };

const form = fields => new URLSearchParams({ handle: 'h', ...fields });
const post = (body, cookie = 'c=1') => new Request(origin + '/authorize', { method: 'POST', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body, duplex: 'half' });
const cookieOf = res => res.headers.get('set-cookie').match(/__Host-search-owner=[^;]+/)[0];
const consentGet = (env, cookie) => authorizeOwner(new Request(origin + '/authorize?client_id=x', { headers: { cookie } }), env);

test('a session minted for client A never authorizes client B (POST approval)', async () => {
  const a = await setup({ approvedClient: clientA });
  const minted = await authorizeOwner(post(form({ credential })), a.env);
  assert.equal(minted.status, 302);
  const b = await setup({ approvedClient: clientB });
  const res = await authorizeOwner(post(form({}), cookieOf(minted)), b.env);
  assert.equal(res.status, 403);
  assert.equal(b.state.completions, 0);
});

test('a client-A session does not pre-approve client B on the consent page, but does for A', async () => {
  const a = await setup({ approvedClient: clientA });
  const cookie = cookieOf(await authorizeOwner(post(form({ credential })), a.env));
  assert.match(await (await consentGet(a.env, cookie)).text(), /Owner session verified/);
  const b = await setup({ approvedClient: clientB });
  const page = await (await consentGet(b.env, cookie)).text();
  assert.doesNotMatch(page, /Owner session verified/);
  assert.match(page, /name="credential"/);
});

test('legacy Latin-1 client-bound session with a valid signature is accepted after HMAC verification', async () => {
  const { state, env } = await setup({ ownerId: 'José-1' });
  const cookie = await legacyCookie({ role: 'owner', ownerId: 'José-1', authEpoch: 2, clientId: clientA, exp: exp() });
  const res = await authorizeOwner(post(form({}), cookie), env);
  assert.equal(res.status, 302);
  assert.equal(state.completions, 1);
  assert.match(await (await consentGet(env, cookie)).text(), /Owner session verified/);
});

test('a legacy Latin-1 bound session for client A is still rejected for client B', async () => {
  const { state, env } = await setup({ ownerId: 'José-1', approvedClient: clientB });
  const cookie = await legacyCookie({ role: 'owner', ownerId: 'José-1', authEpoch: 2, clientId: clientA, exp: exp() });
  const res = await authorizeOwner(post(form({}), cookie), env);
  assert.equal(res.status, 403);
  assert.equal(state.completions, 0);
});

test('a legacy Latin-1 payload with a tampered signature is rejected without being decoded or parsed', async () => {
  const { state, env } = await setup({ ownerId: 'José-1' });
  const data = btoa(JSON.stringify({ role: 'owner', ownerId: 'José-1', authEpoch: 2, clientId: clientA, exp: exp() }));
  const good = await sign(data);
  const tampered = (good[0] === '0' ? '1' : '0') + good.slice(1);
  const decoded = []; const parsedInputs = [];
  const realAtob = globalThis.atob, realParse = JSON.parse;
  globalThis.atob = value => { decoded.push(value); return realAtob(value); };
  JSON.parse = (text, ...rest) => { parsedInputs.push(String(text)); return realParse(text, ...rest); };
  let res;
  try { res = await authorizeOwner(post(form({}), `__Host-search-owner=${data}.${tampered}`), env); }
  finally { globalThis.atob = realAtob; JSON.parse = realParse; }
  assert.equal(res.status, 403);
  assert.equal(state.completions, 0);
  assert.ok(!decoded.includes(data), 'payload must not be base64-decoded before the HMAC check passes');
  assert.ok(!parsedInputs.some(t => t.includes('José')), 'payload must not be parsed before the HMAC check passes');
});

test('a legacy unbound session (no clientId) is rejected and requires reauthentication', async () => {
  const { state, env } = await setup({ ownerId: 'José-1' });
  const cookie = await legacyCookie({ role: 'owner', ownerId: 'José-1', authEpoch: 2, exp: exp() });
  const rejected = await authorizeOwner(post(form({}), cookie), env);
  assert.equal(rejected.status, 403);
  assert.equal(state.completions, 0);
  const page = await (await consentGet(env, cookie)).text();
  assert.doesNotMatch(page, /Owner session verified/);
  assert.match(page, /name="credential"/);
  const reauth = await authorizeOwner(post(form({ credential }), cookie), env);
  assert.equal(reauth.status, 302);
  assert.equal(state.completions, 1);
});

test('UTF-8 session payloads round-trip non-ASCII content and bind the client', async () => {
  const ownerId = 'مالك-1';
  const { state, env } = await setup({ ownerId });
  const res = await authorizeOwner(post(form({ credential })), env);
  assert.equal(res.status, 302);
  const data = cookieOf(res).match(/=([^.]+)\./)[1];
  const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(data, 'base64')));
  assert.equal(payload.ownerId, ownerId);
  assert.equal(payload.clientId, clientA);
  assert.match(await (await consentGet(env, cookieOf(res))).text(), /Owner session verified/);
  assert.equal(state.completions, 1);
});

test('the owner session cookie is generated before the grant is stored', async () => {
  const { state, env } = await setup();
  signCalls = 0;
  const res = await authorizeOwner(post(form({ credential })), env);
  assert.equal(res.status, 302);
  assert.ok(state.signsAtCompletion >= 1, 'session must be signed before completeAuthorization runs');
});

test('a session-signing failure never leaves a completed grant behind', async () => {
  const { state, env } = await setup();
  crypto.subtle.sign = async () => { throw new Error('sign failed'); };
  try {
    const res = await authorizeOwner(post(form({ credential })), env);
    assert.equal(res.status, 400);
  } finally { crypto.subtle.sign = (...args) => { signCalls++; return realSign(...args); }; }
  assert.equal(state.completions, 0);
});

const hang = new Promise(() => {});
test('a stalled form body is bounded by a deadline, even if cancel() never settles', async () => {
  const { state, env } = await setup();
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('handle=h&')); }, cancel() { return hang; } });
  let timer;
  const outcome = await Promise.race([authorizeOwner(post(body), env), new Promise(r => { timer = setTimeout(() => r('hung'), 8000); })]);
  clearTimeout(timer);
  assert.notEqual(outcome, 'hung', 'form read must be bounded');
  assert.equal(outcome.status, 400);
  assert.equal(state.completions, 0);
});

test('cancelling an oversized form body does not block the response', async () => {
  const { state, env } = await setup();
  let cancelled = false;
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(9000).fill(97)); }, cancel() { cancelled = true; return hang; } });
  let timer;
  const outcome = await Promise.race([authorizeOwner(post(body), env), new Promise(r => { timer = setTimeout(() => r('hung'), 3000); })]);
  clearTimeout(timer);
  assert.notEqual(outcome, 'hung', 'a slow cancel() must not block the request');
  assert.equal(outcome.status, 400);
  assert.equal(cancelled, true);
  assert.equal(state.completions, 0);
});
