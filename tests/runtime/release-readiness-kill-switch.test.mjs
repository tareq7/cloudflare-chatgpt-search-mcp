import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Actual Worker bundle: /release/readiness must never call a disabled or
// ambiguous service release-ready, and must say why. No provider is contacted.
test('actual Worker: /release/readiness distinguishes deliberate maintenance from an unverifiable kill switch', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'search-mcp-ks-'));
  const instances = [];
  try {
    await build({ entryPoints: ['tests/fixtures/auth-worker.js'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:*', 'node:*'], outfile: join(root, 'worker.mjs'), logLevel: 'silent', define: { 'process.env.NODE_ENV': '"test"' } });
    const script = await readFile(join(root, 'worker.mjs'), 'utf8');
    const origin = 'https://search.example.com';
    const token = 'c'.repeat(64);
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
    let external = 0;
    const probe = async killSwitch => {
      const bindings = { PUBLIC_ORIGIN: origin, OWNER_ID: 'owner-1', AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: 'a'.repeat(64), RELEASE_READINESS_SHA256: digest, RELEASE_COMMIT: 'fixture-release', OWNER_SESSION_KEY: 'b'.repeat(64), ...(killSwitch === undefined ? {} : { GLOBAL_KILL_SWITCH: killSwitch }) };
      const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: '2026-10-07', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], kvNamespaces: ['OAUTH_KV'], durableObjects: { SEARCH_COORDINATOR: { className: 'SearchCoordinator', useSQLite: true } }, bindings, outboundService: async () => { external++; return new Response('no network', { status: 599 }); } }));
      instances.push(mf);
      const r = await mf.dispatchFetch(origin + '/release/readiness', { headers: { Host: 'search.example.com', Authorization: 'Bearer ' + token }, redirect: 'manual' });
      const text = await r.text();
      return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };
    const off = await probe('0');
    assert.equal(off.status, 200);assert.equal(off.body.ok, true);
    assert.deepEqual(Object.keys(off.body).sort(), ['listed_tools', 'ok', 'schema_sha256', 'sec_contact_configured', 'source_commit', 'tool_count', 'tool_profile', 'tool_providers', 'version']);

    const engaged = await probe('1');
    assert.equal(engaged.status, 503, 'deliberate maintenance is never release-ready');
    assert.equal(engaged.body.ok, false);assert.equal(engaged.body.status, 'maintenance');assert.equal(engaged.body.code, 'SERVICE_DISABLED');assert.equal(engaged.body.intentional, true);

    // Ambiguous: never ready, and never labelled as deliberate maintenance.
    for (const value of [undefined, 'true', '', ' 1', 'on']) {
      const r = await probe(value);
      assert.equal(r.status, 503, 'value ' + JSON.stringify(value));
      assert.notEqual(r.body?.status, 'maintenance', 'value ' + JSON.stringify(value));
      assert.equal(r.body?.code, 'KILL_SWITCH_STATE_UNVERIFIABLE', 'value ' + JSON.stringify(value));
      assert.equal(r.body?.ok, false);
    }
    assert.equal(external, 0, 'readiness never calls a provider');
  } finally { await Promise.all(instances.map(m => m.dispose())); await rm(root, { recursive: true, force: true }); }
});
