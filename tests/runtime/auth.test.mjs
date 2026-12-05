import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {makePdf} from '../fixtures/make-pdf.mjs';

test('actual Workers OAuth: owner login, nonce race, token refresh, audience and legacy grant denial', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'search-mcp-auth-'));
  let mf;
  try {
    await assert.doesNotReject(build({ entryPoints: ['tests/fixtures/auth-worker.js'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:*', 'node:*'], outfile: join(root, 'worker.mjs'), logLevel: 'silent', define: { 'process.env.NODE_ENV': '"test"' } }), 'the owner coordinator must be implemented');
    const origin = 'https://search.example.com';
    const clientId = 'https://chatgpt.com/oauth/client.json';
    const redirect = 'https://chatgpt.com/connector/oauth/test';
    const credential = 'a'.repeat(64);
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))).toString('hex');
    const releaseToken='c'.repeat(64);
    const releaseDigest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(releaseToken))).toString('hex');
    let externalCalls = 0;
    const options = { modules: true, script: await readFile(join(root, 'worker.mjs'), 'utf8'), compatibilityDate: '2026-10-07', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      kvNamespaces: ['OAUTH_KV'], durableObjects: { SEARCH_COORDINATOR: { className: 'SearchCoordinator', useSQLite: true } },
      bindings: { PUBLIC_ORIGIN: origin, OWNER_ID: 'owner-1', AUTH_EPOCH: '2', OWNER_CREDENTIAL_SHA256: digest, RELEASE_READINESS_SHA256:releaseDigest, RELEASE_COMMIT:'fixture-release', GLOBAL_KILL_SWITCH:'0', OWNER_SESSION_KEY: 'b'.repeat(64), JINA_API_KEY: 'fixture-jina-key', TAVILY_API_KEY:'fixture-tavily-key' },
      outboundService: async request => {
        externalCalls++;
        if(request.url==='https://r.jina.ai/'){assert.equal(request.headers.get('authorization'),'Bearer fixture-jina-key');assert.equal((await request.json()).url,'https://example.com/');return Response.json({code:200,data:{url:'https://example.com/',title:'Example',content:'Reader fixture'}});}
        if(request.url==='https://s.jina.ai/example?num=5'){assert.equal(request.headers.get('authorization'),'Bearer fixture-jina-key');return Response.json({code:200,data:[{url:'https://example.com/',title:'Example',content:'Search fixture'}]});}
        if(request.url==='https://example.com/source.pdf')return new Response(makePdf(['Introduction','Storage latency measured at 23 milliseconds.','Conclusion']),{headers:{'content-type':'application/pdf'}});
        if(request.url==='https://example.com/')return new Response('<html><title>Storage latency</title><main><p>Storage latency measurements under load.</p></main></html>',{headers:{'content-type':'text/html'}});
        assert.equal(request.url, clientId, 'only public CIMD metadata may be fetched by these tests');
        return Response.json({ client_id: clientId, client_name: 'ChatGPT', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }, { headers: { 'Cache-Control': 'public,max-age=3600' } });
      },
    };
    mf = new Miniflare(convertV4MiniflareOptions(options));
    const invoke = (path, init) => mf.dispatchFetch(origin + path, { ...init, headers: { Host: 'search.example.com', ...init?.headers }, redirect: 'manual' });
    const verifier = 'x'.repeat(64);
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge, scope: 'search:read offline_access', state: 'test-state', resource: origin + '/mcp' });
    const authPath = '/authorize?' + params;
    const jar = response => response.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
    const token = code => new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirect, code_verifier: verifier, resource: origin + '/mcp' });
    const postForm = body => ({ method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const refresh = value => new URLSearchParams({ grant_type: 'refresh_token', refresh_token: value, client_id: clientId, resource: origin + '/mcp' });
    const toolList = value => invoke('/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + value, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await toolList('invalid')).status, 401);
    assert.equal((await invoke('/release/readiness')).status,401);
    assert.equal((await invoke('/release/readiness',{headers:{Authorization:'Bearer '+'d'.repeat(64)}})).status,401);
    const scoped=await invoke('/release/readiness',{headers:{Authorization:'Bearer '+releaseToken}});
    assert.equal(scoped.status,200);const scopedBody=await scoped.json();
    assert.deepEqual(Object.keys(scopedBody).sort(),['listed_tools','ok','schema_sha256','sec_contact_configured','source_commit','tool_count','tool_profile','tool_providers','version']);
    assert.equal(scopedBody.tool_count,25);assert.equal(scopedBody.source_commit,'fixture-release');
    assert.equal(scopedBody.tool_profile,'core');assert.equal(scopedBody.listed_tools.length,25);assert.deepEqual(scopedBody.tool_providers,{tavily:true,jina:true,brave:false});
    assert.equal((await toolList(releaseToken)).status,401);
    assert.equal((await invoke('/mcp/schema',{headers:{Authorization:'Bearer '+releaseToken}})).status,401);
    assert.equal((await invoke('/mcp/readiness')).status,401,'readiness must require owner OAuth');
    const oldAuth = await invoke(authPath, { headers: { 'x-test-legacy': '1' } });
    assert.equal(oldAuth.status, 302);
    const oldCode = new URL(oldAuth.headers.get('location')).searchParams.get('code');
    const oldTokenResponse = await invoke('/oauth/token', { ...postForm(token(oldCode)), headers: { ...postForm('').headers, 'x-test-legacy': '1' } });
    assert.equal(oldTokenResponse.status, 200);
    const oldToken = await oldTokenResponse.json();
    assert.equal((await toolList(oldToken.access_token)).status, 401, 'legacy access must fail at owner guard');
    const rejectedRefresh = await invoke('/oauth/token', postForm(refresh(oldToken.refresh_token)));
    assert.equal(rejectedRefresh.status, 400);
    assert.equal((await rejectedRefresh.json()).error, 'invalid_grant');
    const anonymous = await invoke(authPath);
    assert.equal(anonymous.status, 200); assert.equal(anonymous.headers.get('location'), null);
    const page = await anonymous.text(); assert.match(page, /type="password"/);
    const handle = page.match(/name="handle" value="([^"]+)"/)[1];
    const cookie = jar(anonymous);
    const consent = value => ({ ...postForm(new URLSearchParams({ handle, credential: value })), headers: { ...postForm('').headers, Origin: origin, Cookie: cookie } });
    assert.equal((await invoke('/authorize', consent('wrong'))).status, 403);
    const submissions = await Promise.all([invoke('/authorize', consent(credential)), invoke('/authorize', consent(credential))]);
    assert.deepEqual(submissions.map(r => r.status).sort(), [302, 400], 'one consent can mint only one grant even concurrently');
    const accepted = submissions.find(r => r.status === 302);
    const code = new URL(accepted.headers.get('location')).searchParams.get('code');
    const exchanged = await invoke('/oauth/token', postForm(token(code)));
    assert.equal(exchanged.status, 200);
    const credentials = await exchanged.json();
    const listing = await toolList(credentials.access_token);
    assert.equal(listing.status, 200, (await listing.clone().text()).slice(0, 400)); const listed=await listing.text(); assert.match(listed, /fetch_page/); assert.match(listed, /github_search/); assert.doesNotMatch(listed, /bright_data_search|olostep_search|groundcheck_claim/); assert.match(listed, /\"name\":\"search\"/); assert.match(listed, /\"name\":\"fetch\"/); assert.match(listed, /\"name\":\"research_start\"/); assert.doesNotMatch(listed, /\"name\":\"(?:jina_read|jina_search|tavily_search|tavily_feedback|research_session|provider_health)\"/, 'provider and admin tools are hidden with the default TOOL_PROFILE'); assert.doesNotMatch(listed, /gemini_free_research|multi_search/);
    const oversize=await invoke('/mcp',{method:'POST',headers:{Authorization:'Bearer '+credentials.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'web_search',arguments:{query:'x'.repeat(40000)}}})});assert.equal(oversize.status,413,'authenticated oversized request is rejected before MCP parsing');
    const excessive=await invoke('/mcp',{method:'POST',headers:{Authorization:'Bearer '+credentials.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:10,method:'tools/call',params:{name:'web_search',arguments:{query:'fixture',ignored:Array(200).fill(0)}}})});assert.equal(excessive.status,200);assert.match(await excessive.text(),/Tool input has 202 elements|maximum.*128|too many.*elements|element.*limit/i,'patched SDK enforces element cap before tool execution');
    const invokeTool=async(name,args)=>{const response=await invoke('/mcp',{method:'POST',headers:{Authorization:'Bearer '+credentials.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:11,method:'tools/call',params:{name,arguments:args}})});const body=await response.text();assert.equal(response.status,200,body);return JSON.parse(body.startsWith('{')?body:body.split(/\r?\n/).find(x=>x.startsWith('data: ')).slice(6)).result;};
    // fetch reads the short fixture page directly, then through the Jina reader (which checks the key).
    const reader=await invokeTool('fetch',{id:'https://example.com/'});assert.equal(reader.isError,undefined,JSON.stringify(reader));assert.equal(reader.structuredContent.id,'https://example.com/');assert.equal(reader.structuredContent.text,'Reader fixture');assert.equal(reader.structuredContent.metadata.untrusted,true);assert.equal(reader.structuredContent.metadata.extraction,'jina_reader');
    // Provider tools are hidden with the default TOOL_PROFILE: a structured error names the replacement and nothing is dispatched.
    const callsBeforeHidden=externalCalls;
    for(const [name,args,replacement] of [['jina_read',{url:'https://example.com/'},'fetch'],['jina_search',{query:'example'},'web_search']]){const hidden=await invokeTool(name,args);assert.equal(hidden.isError,true,name);assert.equal(hidden.structuredContent.code,'UNKNOWN_TOOL',name);assert.deepEqual(hidden.structuredContent.did_you_mean,[replacement],name);}
    assert.equal(externalCalls,callsBeforeHidden,'hidden tools cannot dispatch');
    const authenticatedSchema=await invoke('/mcp/schema',{headers:{Authorization:'Bearer '+credentials.access_token}});
    assert.equal(authenticatedSchema.status,200);const schema=await authenticatedSchema.json();assert.equal(schema.tools.length,25);assert.equal(schema.tool_profile,'core');assert.deepEqual(schema.tools.map(t=>t.name),schema.listed_tools,'schemas of exactly the listed tools, in order');assert.ok(schema.tools.find(t=>t.name==='verify_passages').inputSchema.properties.semantic_rerank);
    const passages=await invokeTool('verify_passages',{url:'https://example.com/',query:'storage latency',quote:'Storage latency measurements under load.'});
    assert.equal(passages.isError,undefined);assert.equal(passages.structuredContent.quote_status,'present_in_extracted_text');assert.ok(passages.structuredContent.passages.length);
    const pdf=await invokeTool('verify_passages',{url:'https://example.com/source.pdf',query:'storage latency',quote:'Storage latency measured at 23 milliseconds.'});
    assert.equal(pdf.isError,undefined,JSON.stringify(pdf));assert.equal(pdf.structuredContent.extraction,'pdf_text_layer',JSON.stringify(pdf));assert.equal(pdf.structuredContent.document_pages,3);assert.equal(pdf.structuredContent.source_page_mapping,'physical_page_index');assert.ok(pdf.structuredContent.passages.some(p=>p.quote_match&&p.page_start<=2&&p.page_end>=2));
    const startArgs={request_key:'oauth-research-fixture',query:'storage latency',max_rounds:1,max_sources:1,min_domains:1};
    const research=await invokeTool('research_start',startArgs);assert.equal(research.isError,undefined,JSON.stringify(research));const id=research.structuredContent.job_id;
    assert.deepEqual(research.structuredContent.next_call,{tool:'research_next',arguments:{job_id:id,expected_revision:research.structuredContent.revision},why:'run the next research step'});
    const status=await invokeTool('research_status',{job_id:id});assert.equal(status.structuredContent.revision,0);
    assert.equal((await invokeTool('research_start',startArgs)).structuredContent.job_id,id);
    assert.equal((await invokeTool('research_stop',{job_id:id})).structuredContent.status,'cancelled');
    assert.equal((await invokeTool('research_stop',{job_id:id,delete:true})).structuredContent.status,'deleted');
    const legacy=await invokeTool('research_session',{action:'status',job_id:id});assert.equal(legacy.structuredContent.code,'UNKNOWN_TOOL');assert.deepEqual(legacy.structuredContent.did_you_mean,['research_start']);
    const callsBeforeReadiness=externalCalls;
    const readinessResponse=await invoke('/mcp/readiness',{headers:{Authorization:'Bearer '+credentials.access_token}});
    assert.equal(readinessResponse.status,200);const readiness=await readinessResponse.json();assert.equal(readiness.providers.serpapi,undefined);assert.deepEqual(readiness.standalone_only,['bright_data','olostep','groundcheck','serpapi']);for(const name of ['bright_data_search','olostep_search','groundcheck_claim','multi_search']){const retired=await invokeTool(name,{});assert.ok(!retired||retired.isError===true);}assert.equal(externalCalls,callsBeforeReadiness,'retired tools cannot dispatch');assert.equal(readiness.providers.jina_search.configured,true);assert.equal(readiness.providers.jina_reader.authenticated,true);assert.equal(readiness.upstream_probes_performed,false);assert.equal(externalCalls,callsBeforeReadiness,'readiness never probes providers');
    const refreshed = await invoke('/oauth/token', postForm(refresh(credentials.refresh_token)));
    assert.equal(refreshed.status, 200); const renewed = await refreshed.json();
    assert.equal((await toolList(renewed.access_token)).status, 200);
    const wrongResource = new URLSearchParams(params); wrongResource.set('resource', 'https://evil.example/mcp');
    assert.notEqual((await invoke('/authorize?' + wrongResource)).status, 200);
    const wrongAudience = refresh(renewed.refresh_token); wrongAudience.set('resource', 'https://evil.example/mcp');
    assert.equal((await invoke('/oauth/token', postForm(wrongAudience))).status, 400);
    await mf.setOptions(convertV4MiniflareOptions({ ...options, bindings: { ...options.bindings, AUTH_EPOCH: '3' } }));
    assert.equal((await toolList(renewed.access_token)).status, 401);
    assert.equal((await invoke('/oauth/token', postForm(refresh(renewed.refresh_token)))).status, 400);
    assert.ok(externalCalls >= 1 && externalCalls <= 9);
  } finally { await mf?.dispose(); await rm(root, { recursive: true, force: true }); }
});
