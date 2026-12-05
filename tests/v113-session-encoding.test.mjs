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
const now = () => Math.floor(Date.now() / 1000);
const exp = () => now() + 600;
const cookieFor = async data => `__Host-search-owner=${data}.${await sign(data)}`;
// Legacy mint: btoa(JSON) of a Latin-1 string (what pre-UTF-8 builds produced, no marker).
const legacyCookie = payload => cookieFor(btoa(JSON.stringify(payload)));
// Current mint: UTF-8 bytes then base64, as makeSession produces them.
const utf8Data = payload => Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
const markedCookie = payload => cookieFor(utf8Data({ ...payload, sessionEncoding: 'utf-8' }));
// Arbitrary signed bytes, for payloads that no encoder would produce.
const bytesCookie = bytes => cookieFor(Buffer.from(bytes).toString('base64'));
const owner = (ownerId, extra = {}) => ({ role: 'owner', ownerId, authEpoch: 2, clientId: clientA, exp: exp(), ...extra });

async function setup({ ownerId = 'owner-1', approvedClient = clientA } = {}) {
  const issued = new Set([await sha('h')]); const state = { completions: 0 };
  const binding = { getByName: () => ({ issueConsent: async h => { issued.add(h); return true; }, consumeConsent: async h => issued.delete(h), allowAuthAttempt: async () => true }) };
  const parsed = { clientId: approvedClient, scope: ['search:read'], redirectUri: 'https://chatgpt.com/cb' };
  const oauth = {
    parseAuthRequest: async () => parsed,
    describeConsent: async () => ({ clientName: 'ChatGPT', clientDomain: 'chatgpt.com', redirectHost: 'chatgpt.com', scope: parsed.scope }),
    beginConsent: async () => ({ handle: 'h2', headers: new Headers() }),
    approveConsent: async () => ({ request: parsed, headers: new Headers() }),
    completeAuthorization: async () => { state.completions++; return { redirectTo: 'https://chatgpt.com/cb?code=x' }; },
  };
  return { state, env: { OWNER_ID: ownerId, AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: digest, OWNER_SESSION_KEY: keyHex, PUBLIC_ORIGIN: origin, SEARCH_COORDINATOR: binding, OAUTH_PROVIDER: oauth } };
}

const form = fields => new URLSearchParams({ handle: 'h', ...fields });
const post = (body, cookie = 'c=1') => new Request(origin + '/authorize', { method: 'POST', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body, duplex: 'half' });
const cookieOf = res => res.headers.get('set-cookie').match(/__Host-search-owner=[^;]+/)[0];
const consentGet = (env, cookie) => authorizeOwner(new Request(origin + '/authorize?client_id=x', { headers: { cookie } }), env);
const mint = async ownerId => { const { env } = await setup({ ownerId }); const res = await authorizeOwner(post(form({ credential })), env); assert.equal(res.status, 302); return cookieOf(res); };
const decodeMinted = cookie => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(cookie.match(/=([^.]+)\./)[1], 'base64')));

// Asserts both the consent page and the POST approval path reach the same verdict.
async function assertAccepted(cookie, opts) {
  const { state, env } = await setup(opts);
  assert.match(await (await consentGet(env, cookie)).text(), /Owner session verified/);
  const res = await authorizeOwner(post(form({}), cookie), env);
  assert.equal(res.status, 302);
  assert.equal(state.completions, 1);
}
async function assertRejected(cookie, opts) {
  const { state, env } = await setup(opts);
  const page = await (await consentGet(env, cookie)).text();
  assert.doesNotMatch(page, /Owner session verified/);
  assert.match(page, /name="credential"/);
  const res = await authorizeOwner(post(form({}), cookie), env);
  assert.equal(res.status, 403);
  assert.equal(state.completions, 0);
}

test('a legacy unmarked session for OWNER_ID "Ã©" (bytes C3 A9, valid UTF-8) is accepted as its real owner', async () => {
  const cookie = await legacyCookie(owner('Ã©'));
  await assertAccepted(cookie, { ownerId: 'Ã©' });
});

test('the same legacy "Ã©" session is never re-read as UTF-8 and accepted for OWNER_ID "é"', async () => {
  const cookie = await legacyCookie(owner('Ã©'));
  await assertRejected(cookie, { ownerId: 'é' });
});

test('newly minted sessions carry the signed utf-8 marker, round-trip and never match the Latin-1 reading', async () => {
  for (const ownerId of ['é', '日本-1']) {
    const cookie = await mint(ownerId);
    const payload = decodeMinted(cookie);
    assert.equal(payload.sessionEncoding, 'utf-8');
    assert.equal(payload.ownerId, ownerId);
    assert.equal(payload.clientId, clientA);
    await assertAccepted(cookie, { ownerId });
  }
  await assertRejected(await mint('é'), { ownerId: 'Ã©' });
});

test('an HMAC-valid session with an unknown or mistyped encoding marker is rejected', async () => {
  // Control: the identical payload is accepted without a marker and with the utf-8 marker.
  await assertAccepted(await legacyCookie(owner('owner-1')), {});
  await assertAccepted(await cookieFor(utf8Data(owner('owner-1', { sessionEncoding: 'utf-8' }))), {});
  for (const sessionEncoding of ['latin1', 'utf8', 'UTF-8', '', null, 1, true, {}, { value: 'utf-8' }, ['utf-8']]) {
    await assertRejected(await cookieFor(utf8Data(owner('owner-1', { sessionEncoding }))), {});
  }
});

test('a utf-8-marked payload whose bytes are not valid UTF-8 is rejected even with a valid HMAC', async () => {
  // 0xFF is never valid UTF-8; read as Latin-1 it is "ÿ", which is set as OWNER_ID so only the decode can fail.
  const json = JSON.stringify(owner('ÿ', { sessionEncoding: 'utf-8' }));
  const bytes = Uint8Array.from(json, c => c.charCodeAt(0));
  assert.ok(bytes.includes(0xff));
  await assertRejected(await bytesCookie(bytes), { ownerId: 'ÿ' });
  // A truncated multi-byte sequence (C3 without continuation) is rejected the same way.
  const truncated = Uint8Array.from(JSON.stringify(owner('Ãx', { sessionEncoding: 'utf-8' })), c => c.charCodeAt(0));
  await assertRejected(await bytesCookie(truncated), { ownerId: 'Ãx' });
  // Control: the same bytes without the marker are a legacy Latin-1 session for that owner.
  await assertAccepted(await legacyCookie(owner('ÿ')), { ownerId: 'ÿ' });
});

test('a legacy unmarked ASCII owner session is still accepted (identical bytes under both decodings)', async () => {
  const payload = owner('owner-1');
  assert.equal(btoa(JSON.stringify(payload)), utf8Data(payload));
  await assertAccepted(await legacyCookie(payload), { ownerId: 'owner-1' });
});

for (const [kind, make, ownerId] of [['marked', markedCookie, 'é'], ['legacy', legacyCookie, 'José-1']]) {
  test(`${kind} sessions keep every binding, epoch and expiry check`, async () => {
    const opts = { ownerId };
    await assertAccepted(await make(owner(ownerId)), opts);
    await assertRejected(await make(owner(ownerId)), { ...opts, approvedClient: clientB });
    const unbound = owner(ownerId); delete unbound.clientId;
    await assertRejected(await make(unbound), opts);
    await assertRejected(await make(owner(ownerId, { clientId: 'https://evil.example/client.json' })), opts);
    await assertRejected(await make(owner(ownerId, { authEpoch: 3 })), opts);
    await assertRejected(await make(owner(ownerId, { authEpoch: '2' })), opts);
    await assertRejected(await make(owner(ownerId, { role: 'user' })), opts);
    await assertRejected(await make(owner(ownerId, { exp: now() - 1 })), opts);
    await assertRejected(await make(owner(ownerId, { exp: now() + 3600 })), opts);
    await assertRejected(await make(owner(ownerId, { exp: exp() + 0.5 })), opts);
    const good = await make(owner(ownerId));
    const signature = good.slice(-64);
    const tampered = good.slice(0, -64) + (signature[0] === '0' ? '1' : '0') + signature.slice(1);
    await assertRejected(tampered, opts);
  });

  test(`a ${kind} payload with a tampered signature is rejected without being decoded or parsed`, async () => {
    const { state, env } = await setup({ ownerId });
    const data = (await make(owner(ownerId))).match(/=([^.]+)\./)[1];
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
    assert.ok(!parsedInputs.some(t => t.includes('authEpoch')), 'payload must not be parsed before the HMAC check passes');
  });
}
