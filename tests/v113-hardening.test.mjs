import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {assertSafePdfSubset} from '../src/research/pdf-safe-subset.js';
import {extractPdfBytes} from '../src/research/pdf-pages.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';
import {classifyError,extractionOutcomes,EXTRACTION_OUTCOMES} from '../src/core/telemetry.js';
import {ResearchSessions,initializeResearch} from '../src/research/session.js';
import {verifyPassages} from '../src/research/passages.js';
import {assertionFeatures} from '../src/core/evidence-analysis.js';
import {authorizeOwner} from '../src/auth/owner-auth.js';
import {buildChildEnv} from '../scripts/cloud-release.mjs';
import {makePdf,makeFlatePdf,makeRawPdf,minimalObjects,rawStream} from './fixtures/make-pdf.mjs';

test('pdf-safe-subset rejects unterminated hex string hiding inline image BI',()=>{
 const pdf=makeRawPdf(minimalObjects(rawStream('','<4142 BI /W 1 /H 1 ID x EI')));
 assert.throws(()=>assertSafePdfSubset(pdf),e=>e.code==='PDF_AMBIGUOUS_STRUCTURE'&&/unterminated hex string/.test(e.message));
});

test('pdf-pages lazy-loads pdfjs only after safe-subset gate and preserves outer run abort reason',async()=>{
 // Gate rejection succeeds before PDF.js is ever touched (Free Worker cold-start invariant).
 const flate=makeFlatePdf(new Uint8Array([0x78,0x9c,0x03,0x00,0x00,0x00,0x00,0x01]));
 await assert.rejects(extractPdfBytes(flate),{code:'PDF_UNSUPPORTED_ENCODING'});

 // Outer caller abort reason beats PDF.js AbortException.
 const pdf=makePdf(['Storage latency benchmark results.']);
 const reason=Object.assign(new Error('Outer tool deadline expired.'),{code:'DEADLINE_EXCEEDED'});
 const ac=new AbortController();
 ac.abort(reason);
 await assert.rejects(extractPdfBytes(pdf,{signal:ac.signal}),e=>e===reason&&e.code==='DEADLINE_EXCEEDED');
});

test('forced child deadline does not race a shorter outer parent deadline under real timers',async()=>{
 for(let i=0;i<10;i++){
  const res=await withDeadline(25,async()=>{
   currentRun().onDeadline=()=>({source:'outer',iter:i});
   await new Promise(r=>setTimeout(r,5));
   return withDeadline(10000,async()=>{
    currentRun().onDeadline=()=>({source:'child',iter:i});
    await new Promise(r=>setTimeout(r,200));
    return {source:'completed'};
   },1,{forceNew:true});
  });
  assert.deepEqual(res,{source:'outer',iter:i},'iteration '+i+' must return outer snapshot, not child race');
 }
 // Shorter child timeout still fires before a longer parent deadline.
 const shortChild=await withDeadline(200,async()=>{
  currentRun().onDeadline=()=>({source:'outer'});
  return withDeadline(15,async()=>{
   currentRun().onDeadline=()=>({source:'child'});
   await new Promise(r=>setTimeout(r,150));
   return {source:'completed'};
  },1,{forceNew:true});
 });
 assert.deepEqual(shortChild,{source:'child'});
});

test('telemetry classifies SOURCE_ACCESS_RESTRICTED as upstream_error, maps PDF codes, and resists prototype keys',()=>{
 assert.equal(classifyError({code:'SOURCE_ACCESS_RESTRICTED',status:403}),'upstream_error');
 assert.equal(classifyError({code:'SOURCE_BLOCKED',status:403}),'upstream_error');
 assert.equal(classifyError({code:'UPSTREAM_HTTP',status:403}),'auth_or_quota');

 const restricted=extractionOutcomes('fetch_page',null,{code:'SOURCE_ACCESS_RESTRICTED',status:403});
 assert.deepEqual(restricted,[{tool:'fetch_page',outcome:'blocked_or_redirect',pages:1,truncated:0}]);

 for(const [code,expected] of [
  ['PDF_CONTENT','unsupported_content'],
  ['PDF_AMBIGUOUS_STRUCTURE','unsupported_content'],
  ['PDF_UNSUPPORTED_ENCODING','unsupported_content'],
  ['PDF_BYTE_LIMIT','too_large'],
  ['PDF_PAGE_LIMIT','too_large'],
  ['PDF_TIME_LIMIT','timeout'],
  ['PDF_NO_TEXT_LAYER','no_readable_text'],
 ]){
  const out=extractionOutcomes('fetch_page',null,{code});
  assert.equal(out.length,1,code);
  assert.equal(out[0].outcome,expected,code);
  assert.ok(EXTRACTION_OUTCOMES.includes(out[0].outcome),code);
 }

 for(const poison of ['constructor','toString','valueOf','__proto__']){
  const out=extractionOutcomes('fetch_page',null,{code:poison});
  assert.deepEqual(out,[{tool:'fetch_page',outcome:'fetch_failed',pages:1,truncated:0}],poison);
 }
});

test('research_session admits counter_evidence under 48-source cap and passes semantic_rerank=false when keyless',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(q,...a){if(/^\s*CREATE/.test(q)){db.exec(q);return {toArray:()=>[]};}const rows=db.prepare(q).all(...a);return {toArray:()=>rows,one:()=>rows[0]};}};
 const storage={sql,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
 initializeResearch(sql);

 const verifyCalls=[];
 const sessions=new ResearchSessions(storage,async(tool,args)=>{
  if(tool==='web_search'){
   if(/conflicting|criticism|counter/i.test(args.query)){
    return {results:Array.from({length:6},(_,i)=>({url:`https://counter${i}.example/article`,title:'Counter '+i}))};
   }
   // Saturate primary pool with 48 distinct hosts on the very first search.
   return {results:Array.from({length:48},(_,i)=>({url:`https://primary${i}.example/doc`,title:'Primary '+i}))};
  }
  if(tool==='verify_passages'){
   verifyCalls.push(args);
   return {url:args.url,title:'Doc',extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,semantic_rerank:{requested:false,applied:false,status:'not_requested'},passages:[{matched_terms:2,untrusted_excerpt:'storage latency p99 measurements verified'}]};
  }
  throw new Error('Unexpected tool '+tool);
 },()=>1000,{rerankAvailable:()=>false});

 let v=await sessions.run({action:'start',request_key:'hardening-cap-0001',query:'storage latency',min_domains:2,max_rounds:6,max_sources:6,stop_when_sufficient:true});
 for(let step=0;step<12&&v.status!=='complete'&&v.status!=='exhausted';step++){
  v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
 }
 assert.equal(v.status,'complete','opt-in session must admit counter candidates under 48-source cap and complete');
 assert.equal(v.stop_criteria.early_stop_gates.counter_evidence_results,true);
 assert.ok(verifyCalls.length>=2);
 assert.ok(verifyCalls.every(c=>c.semantic_rerank===false),'keyless research_session must not request Jina rerank');
 assert.ok(verifyCalls.some(c=>c.url.includes('counter')),'at least one counter-evidence candidate was verified');
});

test('verify_passages falls back to Reader on per-request timeout while tool run is active, but aborts if tool run expired',async()=>{
 const url='https://slow-origin.example/page';
 let readerCalls=0;
 const ok=await withDeadline(10000,()=>verifyPassages({},{url,query:'storage latency'},{
  direct:async()=>{throw Object.assign(new Error('Upstream timeout'),{code:'DEADLINE_EXCEEDED'});},
  reader:async()=>{readerCalls++;return {url,title:'Reader copy',content:'The storage latency benchmark was 14 ms under steady load across production clusters.'};},
 }));
 assert.equal(readerCalls,1);
 assert.equal(ok.extraction,'jina_reader');
 assert.equal(ok.extraction_provenance.selected_method,'jina_reader');
 assert.equal(ok.extraction_provenance.attempts[0].outcome,'failed');

 // When the outer tool deadline itself has aborted, DEADLINE_EXCEEDED is terminal (no Reader call).
 let abortedReaderCalls=0;
 await assert.rejects(withDeadline(30,async()=>{
  await new Promise(r=>setTimeout(r,50));
  return verifyPassages({},{url,query:'storage latency'},{
   direct:async()=>{throw Object.assign(new Error('Run expired'),{code:'DEADLINE_EXCEEDED'});},
   reader:async()=>{abortedReaderCalls++;return {url,title:'Should not run',content:'unused'};},
  });
 }),{code:'DEADLINE_EXCEEDED'});
 assert.equal(abortedReaderCalls,0);
});

test('evidence-analysis handles German quotes, parenthetical approximations, contracted forecasts, and parenthesized years',()=>{
 const de=assertionFeatures('The report stated „12%; but expected“ in 2025.','12%','2025');
 assert.equal(de.plain_assertion,false,'semicolon inside German „…“ quotes must not split hedge out of value clause');
 assert.ok(de.flags.includes('hedging_or_forecast_cue'));

 const approx=assertionFeatures('Acme revenue was 100 USD (approximately) in 2025.','100','2025');
 assert.ok(approx.flags.includes('comparison_or_approximation_cue'));
 assert.equal(approx.plain_assertion,false);

 const wont=assertionFeatures("Acme revenue won't reach 100 USD in 2026.",'100','2026');
 assert.ok(wont.flags.includes('hedging_or_forecast_cue'),'won\'t must flag forecast cue');
 assert.ok(wont.flags.includes('negation_cue'),'won\'t must also flag negation');

 const shant=assertionFeatures("Acme revenue shan't exceed 100 USD in 2026.",'100','2026');
 assert.ok(shant.flags.includes('hedging_or_forecast_cue'));

 const parenYear=assertionFeatures('Acme revenue was 100 USD (2025).','100','2025');
 assert.equal(parenYear.temporal.resolution,'explicit_claim_time');
 assert.ok(parenYear.temporal.explicit_years.includes('2025'));
});

test('owner-auth binds __Host-search-owner cookie to clientId (M1 consent phishing prevention)',async()=>{
 const origin='https://search.example.com';
 const credential='a'.repeat(64);
 const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(credential))).toString('hex');
 const clientA='https://chatgpt.com/oauth/client-a/client.json';
 const clientB='https://chatgpt.com/oauth/client-b/client.json';
 let activeClient=clientA,completions=0;
 const issued=new Set();
 const binding={getByName:()=>({
  issueConsent:async h=>{issued.add(h);return true;},
  consumeConsent:async h=>issued.delete(h),
  allowAuthAttempt:async()=>true,
 })};
 const oauth={
  parseAuthRequest:async()=>({clientId:activeClient,scope:['search:read'],redirectUri:'https://chatgpt.com/connector/oauth/cb'}),
  describeConsent:async p=>({clientName:'ChatGPT',clientDomain:'chatgpt.com',redirectHost:'chatgpt.com',scope:p.scope}),
  beginConsent:async()=>({handle:'h-'+activeClient.slice(-16,-12),headers:new Headers({'Set-Cookie':'__Host-consent=nonce; Secure; HttpOnly; SameSite=Lax; Path=/'})}),
  approveConsent:async(_req,handle)=>({request:{clientId:handle.includes('-a')?clientA:clientB,scope:['search:read'],redirectUri:'https://chatgpt.com/connector/oauth/cb'},headers:new Headers()}),
  completeAuthorization:async()=>{completions++;return {redirectTo:'https://chatgpt.com/connector/oauth/cb?code=ok'};},
 };
 const env={OWNER_ID:'owner-1',AUTH_EPOCH:'2',OWNER_CREDENTIAL_SHA256:digest,OWNER_SESSION_KEY:'b'.repeat(64),PUBLIC_ORIGIN:origin,SEARCH_COORDINATOR:binding,OAUTH_PROVIDER:oauth};
 const sha=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');

 // 1. Authorize clientA with owner credential -> receive clientA-bound session cookie.
 await binding.getByName().issueConsent(await sha('handle-a'));
 const authA=await authorizeOwner(new Request(origin+'/authorize',{method:'POST',headers:{origin,cookie:'__Host-consent=nonce','content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle:'handle-a',credential})}),env);
 assert.equal(authA.status,302);assert.equal(completions,1);
 const sessionCookie=authA.headers.get('set-cookie').split(';')[0];

 // 2. GET /authorize for clientB using clientA's session cookie MUST prompt for password.
 activeClient=clientB;
 const getB=await authorizeOwner(new Request(origin+'/authorize',{headers:{cookie:sessionCookie}}),env);
 assert.equal(getB.status,200);
 const htmlB=await getB.text();
 assert.match(htmlB,/type="password"/,'different clientId must require explicit credential');
 assert.doesNotMatch(htmlB,/Owner session verified/);

 // 3. POST /authorize for clientB without credential using clientA's cookie MUST fail 403.
 await binding.getByName().issueConsent(await sha('handle-b'));
 const postB=await authorizeOwner(new Request(origin+'/authorize',{method:'POST',headers:{origin,cookie:`__Host-consent=nonce; ${sessionCookie}`,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle:'handle-b'})}),env);
 assert.equal(postB.status,403);assert.equal(completions,1,'cross-client session reuse must not mint grant');

 // 4. Same clientA re-authorizing with its own session cookie succeeds without re-entering credential.
 await binding.getByName().issueConsent(await sha('handle-a-2'));
 const postA2=await authorizeOwner(new Request(origin+'/authorize',{method:'POST',headers:{origin,cookie:`__Host-consent=nonce; ${sessionCookie}`,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle:'handle-a-2'})}),env);
 assert.equal(postA2.status,302);assert.equal(completions,2);
});

test('cloud-release buildChildEnv strips deployment credentials from build subprocess',()=>{
 const sanitized=buildChildEnv({
  PATH:'/usr/bin',HOME:'/home/ci',TMPDIR:'/tmp',
  CLOUDFLARE_API_TOKEN:'secret-cf-token',
  MCP_RELEASE_READINESS_TOKEN:'secret-readiness',
  GH_TOKEN:'secret-gh',
  OWNER_SESSION_KEY:'secret-owner',
 });
 assert.deepEqual(sanitized,{PATH:'/usr/bin',HOME:'/home/ci',TMPDIR:'/tmp'});
 assert.equal('CLOUDFLARE_API_TOKEN' in sanitized,false);
 assert.equal('MCP_RELEASE_READINESS_TOKEN' in sanitized,false);
});
