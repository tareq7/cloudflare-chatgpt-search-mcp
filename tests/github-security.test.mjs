import test from 'node:test';
import assert from 'node:assert/strict';
import { githubSearch } from '../src/search.js';
test('private_github_query_is_denied_before_upstream_dispatch', async () => {
  let calls = 0;
  const old = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return Response.json({ items: [], total_count: 0 }); };
  try {
    await assert.rejects(githubSearch({ GITHUB_TOKEN: 'shared-private-capable-token' }, { query: 'is:private secret', kind: 'code' }), /public|private/i);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = old; }
});
test('general_github_token_is_never_sent_for_public_repository_or_issue_search', async () => {
  const old = globalThis.fetch; let authorization;
  globalThis.fetch = async (_url, init) => { authorization = new Headers(init.headers).get('authorization'); return Response.json({ items: [], total_count: 0 }); };
  try { await githubSearch({ GITHUB_TOKEN: 'shared-private-capable-token' }, { query: 'cloudflare', kind: 'repositories' }); assert.equal(authorization, null); }
  finally { globalThis.fetch = old; }
});
