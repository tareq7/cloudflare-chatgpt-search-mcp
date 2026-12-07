/*
Fault-injection and research-orchestration suite (remediation spec §28, §29). Offline: every test
stubs globalThis.fetch or injects a fetcher/executor, uses mocked providers and controlled time,
and an un-mocked request throws. Zero provider credits. See docs/fault-injection.md.

§28 scenario matrix (scenario -> existing coverage; "new" = added here or in
tests/helpers/fault-injection-scenario.mjs, which runs the real coordinator in a child process)
 HTTP 429                 tests/helpers/remediation-d12-d20-scenario.mjs "HTTP 429 (with and without Retry-After) and 503";
                          tests/adaptive-provider.test.mjs "preserves Retry-After"; tests/remediation-official.test.mjs D11 retry;
                          tests/remediation-specialized.test.mjs D08 429; tests/v114-sec-verify.test.mjs (429 not retried).
                          new: coordinator circuit honours Retry-After and sends no request while open.
 HTTP 402                 tests/remediation-specialized.test.mjs D08 402; tests/telemetry.test.mjs Tavily 432/433.
                          new: Tavily 402 and Jina 402 classified auth_or_quota through web_search, no outage circuit.
 HTTP 401/403             tests/remediation-specialized.test.mjs D08; tests/jina.test.mjs Reader auth; tests/pr43-review.test.mjs,
                          tests/pr69-reconcile-refusal-challenge.test.mjs (origin 401/403/451). new: Tavily/Jina 401/403 via web_search.
 HTTP 404                 tests/provider-accuracy.test.mjs CC CDX 404; tests/gdelt-ngrams.test.mjs 404 batches.
                          new: 404 opens no circuit, telemetry "failed" not "unavailable", provider still used.
 HTTP 500/503             tests/remediation-official.test.mjs D11 bounded retry; tests/v114-sec-verify.test.mjs;
                          tests/http-admission-timeout.test.mjs 503 stalled body. new: 500/503 single attempt, circuit, not cached.
 HTTP 521                 tests/archive-fallbacks.test.mjs, tests/runtime/coordinator.test.mjs (Common Crawl index 521).
                          new: 521 from a search provider handled as unavailability (circuit, telemetry).
 Slow provider            tests/aggregate-latency-budget.test.mjs; tests/helpers/remediation-d12-d20-scenario.mjs deadline expiry;
                          tests/http-boundary.test.mjs stalled body; tests/v113-search-verify-deadline.test.mjs.
 Malformed JSON           tests/v14-providers.test.mjs Jina rerank; tests/provider-accuracy.test.mjs GitHub JSON guard;
                          tests/v113-verticals-wiki-errors.test.mjs. new: Tavily/Jina HTTP 200 invalid JSON via web_search.
 Malformed XML            tests/specialized.test.mjs GDELT malformed RSS; tests/v113-final-review.test.mjs site discovery;
                          tests/v113-verticals-orchestration.test.mjs XXE. new: arXiv non-Atom / truncated feed (open defect FI-03).
 Empty result             tests/helpers/remediation-d12-d20-scenario.mjs empty cached; tests/remediation-arxiv.test.mjs;
                          tests/v113-verticals-wiki-errors.test.mjs; tests/d21-benchmark-manifest.test.mjs.
 Multiple provider fail   tests/v14-providers.test.mjs degrade gracefully; tests/remediation-d12-d20.test.mjs. new: coordinator path.
 All providers fail       tests/agent-interface.test.mjs (agent search: sources_failed). new: web_search via coordinator,
                          and explicit status (open defect FI-01).
 Circuit open             tests/runtime/coordinator.test.mjs GitHub 403 pause; tests/adaptive-provider.test.mjs. new: coordinator 429/5xx.
 Circuit recovery         tests/adaptive-provider.test.mjs one probe; tests/http-admission-timeout.test.mjs reopen.
                          new: coordinator half-open single probe, success clears, failure reopens.
 Cancelled request        tests/helpers/pr97-review-scenario.mjs; tests/helpers/remediation-d12-d20-scenario.mjs;
                          tests/pr69-reconcile-cancellation.test.mjs; tests/pr97-review.test.mjs. new: cancel releases queue/leases.
 Queue full               tests/network-gate.test.mjs; tests/adaptive-provider.test.mjs. new: coordinator BUSY at 4+32, no dispatch.
 Duplicate request        tests/helpers/pr97-review-scenario.mjs shared work; d12-d20 coalesced waiter. new: one upstream run.
 Cache hit                tests/runtime/coordinator.test.mjs; tests/pr69-reconcile-truncation-cache.test.mjs. new: no provider call.
 Provider budget exhausted tests/http-boundary.test.mjs parallel budget; tests/v114-sec-verify.test.mjs fan-out; tests/telemetry.test.mjs.
                          new: sequential BUDGET_EXHAUSTED before dispatch; disabled provider / kill switch send nothing.
 Invalid input            tests/external-evidence.test.mjs; tests/research-passages.test.mjs private targets; tests/v14-providers.test.mjs.
                          new: invalid date range, private/credentialed URL, unknown tool: no upstream request.
 Oversized response       tests/http-boundary.test.mjs; tests/network-accuracy.test.mjs; tests/pr47-review.test.mjs; tests/common-crawl.test.mjs.
                          new: Tavily oversize via web_search; Jina classification (open defect FI-02).

§29 research orchestration matrix
 Idempotent start         tests/runtime/research-session.test.mjs; tests/research-session-mcp.test.mjs; tests/pr29-evidence-review.test.mjs. new.
 Resumption               new: an abandoned step lease blocks until it expires, then the same step runs.
 Request and round limits tests/research-session-reconcile.test.mjs bounded rounds, max_steps. new: run to budget.
 Source limits            tests/v113-hardening.test.mjs 48-source cap; tests/v114-sec-verify.test.mjs. new: max_sources honoured.
 Duplicate work           tests/research-planner-remaining.test.mjs duplicate objectives; reconcile stale revision. new: URL read once,
                          query never repeated, concurrent advance does not run a second step.
 Evidence pagination      new: offset/limit/evidence_next_offset, limit clamp.
 Objective coverage       tests/research-session-reconcile.test.mjs; tests/research-planner-remaining.test.mjs.
 Source diversity         tests/v113-speed-extraction.test.mjs independenceUnit; tests/research-session-reconcile.test.mjs early stop.
 Counter-evidence         tests/research-session-reconcile.test.mjs; tests/research-planner-remaining.test.mjs truncated counter evidence.
 Deadline exhaustion      tests/v113-search-verify-deadline.test.mjs. new: multi-step advance stops below the step budget.
 Cancellation             tests/research-session-reconcile.test.mjs; tests/helpers/pr97-review-scenario.mjs. new: aborted signal, cancel action.
 State consistency        tests/research-session-reconcile.test.mjs rollback. new: admission failure releases the lease, revision kept.
 Incomplete reporting     new: provider errors and failed searches surface as partial with codes; budget_exhausted confidence.
*/
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {withDeadline} from '../src/core/deadline.js';
import {httpText} from '../src/core/http.js';
import {scholarlySearch} from '../src/providers/verticals.js';
import {initializeResearch,ResearchSessions} from '../src/research/session.js';
import {sqlContext} from './helpers/sql-storage.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const blocked=async url=>{throw new Error('Un-mocked network request: '+url);};
async function offline(fetcher,body){const old=globalThis.fetch;globalThis.fetch=fetcher;try{return await body();}finally{globalThis.fetch=old;}}

// ---- §28 module-level scenarios ----
test('provider budget exhausted: a request beyond the operation budget fails before dispatch',async()=>{
 let calls=0;const fetcher=async()=>{calls++;return new Response('ok');};
 await offline(blocked,()=>withDeadline(5000,async()=>{
  await httpText('https://one.example/',{fetcher});
  await assert.rejects(httpText('https://two.example/',{fetcher}),{code:'BUDGET_EXHAUSTED'});
 },1));
 assert.equal(calls,1,'no unauthorized second request');
});

const atom=entries=>'<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv</title>'+entries+'</feed>';
const entry='<entry><id>http://arxiv.org/abs/2401.00001v1</id><published>2024-01-01T00:00:00Z</published><title>Widget throughput</title><summary>About widgets.</summary><link href="http://arxiv.org/abs/2401.00001v1" rel="alternate" type="text/html"/></entry>';
const arxivWith=(body,status=200)=>async url=>{if(new URL(url).hostname!=='export.arxiv.org')throw new Error('Unexpected '+url);return new Response(body,{status,headers:{'content-type':'application/atom+xml'}});};
test('malformed XML guards: a well-formed Atom feed parses, an entity declaration is refused',async()=>{
 const ok=await offline(arxivWith(atom(entry)),()=>scholarlySearch({},{query:'widget throughput',source:'arxiv'}));
 assert.equal(ok.results.length,1);
 await offline(arxivWith('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e "x">]>'+atom(entry)),()=>assert.rejects(scholarlySearch({},{query:'widget throughput',source:'arxiv'}),{code:'INVALID_RESPONSE'}));
});
// Open defect FI-03 (spec §28 "Malformed XML", D04): the arXiv adapter extracts <entry> blocks with a regex and
// never checks for an Atom feed root, so an HTML error page or a truncated feed is reported as a successful empty result.
test('malformed XML: a non-Atom body or truncated feed is a parsing failure, not an empty success',async()=>{
 for(const body of ['<html><body>Service temporarily unavailable</body></html>',atom(entry).slice(0,-('</entry></feed>'.length+5))]){
  await offline(arxivWith(body),()=>assert.rejects(scholarlySearch({},{query:'widget throughput',source:'arxiv'}),{code:'INVALID_RESPONSE'},body.slice(0,40)));
 }
 // A complete empty feed, including the self-closing form, is a successful empty result.
 for(const body of ['<feed/>','<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>']){
  const out=await offline(arxivWith(body),()=>scholarlySearch({},{query:'widget throughput',source:'arxiv'}));
  assert.equal(out.results.length,0,body);
 }
});

// ---- §29 research orchestration (ResearchSessions with an injected executor and clock) ----
function sessions({execute,clock=()=>Date.now()}={}){
 const {ctx}=sqlContext();initializeResearch(ctx.storage.sql);
 const calls=[];
 const exec=async(tool,args,request)=>{calls.push({tool,args,request});return execute(tool,args,request,calls);};
 return {s:new ResearchSessions(ctx.storage,exec,clock,{rerankAvailable:()=>false}),calls,sql:ctx.storage.sql};
}
let hostSeq=0;
// Every search finds two new hosts; every read verifies a matching passage on a distinct extraction.
const fresh=(tool,args)=>{
 if(tool==='web_search'){const n=++hostSeq;return {results:[{url:'https://h'+n+'a.example/doc',title:'storage latency '+n},{url:'https://h'+n+'b.example/doc',title:'storage latency '+n}]};}
 return {url:args.url,minimum_matching_terms:1,extraction_sha256:'sha-'+args.url,source_flags:[],passages:[{matched_terms:0,untrusted_excerpt:'unrelated text'}]};
};
const start=(s,extra={})=>s.run({action:'start',request_key:'fault-injection-'+(extra.key||'k1'),query:'storage latency',...extra,key:undefined});
const advance=(s,job,revision,extra={},request)=>s.run({action:'advance',job_id:job,expected_revision:revision,...extra},request);
async function drive(s,job,max=40){let v=await s.run({action:'status',job_id:job});for(let i=0;i<max&&!['complete','exhausted','cancelled'].includes(v.status);i++)v=await advance(s,job,v.revision);return v;}

test('research: start is idempotent per request_key and a changed request under the same key is refused',async()=>{
 const {s,calls}=sessions({execute:fresh});
 const a=await start(s),b=await start(s);
 assert.equal(a.job_id,b.job_id);assert.equal(b.revision,0);
 assert.equal(calls.length,0,'start runs no search');
 await assert.rejects(start(s,{query:'different question'}),{code:'IDEMPOTENCY_CONFLICT'});
});

test('research: an interrupted step (abandoned lease) blocks until the lease expires, then the same step resumes',async()=>{
 let now=Date.now();const {s,calls,sql}=sessions({execute:fresh,clock:()=>now});
 const job=(await start(s)).job_id;
 sql.exec('UPDATE research_sessions SET lease=?,lease_until=? WHERE id=?','dead-worker',now+90000,job);
 const blockedStep=await advance(s,job,0);
 assert.equal(blockedStep.in_flight,true);assert.equal(blockedStep.revision,0);assert.equal(calls.length,0,'no duplicate step while a lease is live');
 now+=90001;
 const resumed=await advance(s,job,0);
 assert.equal(resumed.revision,1);assert.equal(calls.length,1);
 assert.equal(calls[0].tool,'web_search');assert.equal(calls[0].args.query,'storage latency','the planned first step runs');
});

test('research: round and source limits bound the work; an unmet goal ends exhausted with budget_exhausted confidence',async()=>{
 const {s,calls}=sessions({execute:fresh});
 const job=(await start(s,{max_rounds:4,max_sources:3,min_domains:3})).job_id;
 const v=await drive(s,job);
 assert.equal(v.status,'exhausted');
 const searches=calls.filter(c=>c.tool==='web_search').length,reads=calls.filter(c=>c.tool==='verify_passages').length;
 assert.ok(searches<=4,'rounds: '+searches);assert.ok(reads<=3,'sources: '+reads);
 assert.ok(v.stop_criteria.limits.rounds_used<=4&&v.stop_criteria.limits.sources_checked<=3);
 assert.equal(v.stop_criteria.completion_confidence,'budget_exhausted');
 assert.equal(v.stop_criteria.sufficient,false);
 assert.equal(v.next_action,null);
 const after=calls.length;await advance(s,job,v.revision);assert.equal(calls.length,after,'a settled session runs nothing more');
});

test('research: duplicate work is prevented: a URL is read once and a query is never repeated',async()=>{
 const same=(tool,args)=>tool==='web_search'?{results:[{url:'https://dup.example/a',title:'storage latency'},{url:'https://dup.example/a#frag',title:'storage latency'},{url:'https://other.example/b',title:'storage latency'}]}:fresh(tool,args);
 const {s,calls}=sessions({execute:same});
 const job=(await start(s,{max_rounds:5,max_sources:6})).job_id;
 const v=await drive(s,job);
 const reads=calls.filter(c=>c.tool==='verify_passages').map(c=>c.args.url),queries=calls.filter(c=>c.tool==='web_search').map(c=>c.args.query);
 assert.equal(new Set(reads).size,reads.length,'each URL verified once: '+reads);
 assert.equal(new Set(queries).size,queries.length,'no repeated query');
 assert.equal(v.discovered_sources,2,'fragment variants collapse to one source');
});

test('research: a concurrent advance on the same revision does not start a second step',async()=>{
 let release;const hold=new Promise(r=>{release=r;});
 const {s,calls}=sessions({execute:async(tool,args)=>{await hold;return fresh(tool,args);}});
 const job=(await start(s)).job_id;
 const first=advance(s,job,0);
 await new Promise(r=>setTimeout(r,10));
 const second=await advance(s,job,0);
 assert.equal(second.in_flight,true);assert.equal(calls.length,1);
 release();assert.equal((await first).revision,1);
});

test('research: evidence is paginated with offset, limit and evidence_next_offset',async()=>{
 const {s}=sessions({execute:fresh});
 const job=(await start(s,{max_rounds:8,max_sources:6,min_domains:6})).job_id;
 const v=await drive(s,job);
 assert.equal(v.checked_sources,6);
 const p1=await s.run({action:'status',job_id:job,offset:0,limit:4}),p2=await s.run({action:'status',job_id:job,offset:4,limit:4});
 assert.equal(p1.evidence.length,4);assert.equal(p1.evidence_next_offset,4);
 assert.equal(p2.evidence.length,2);assert.equal(p2.evidence_next_offset,null);
 assert.deepEqual(new Set([...p1.evidence,...p2.evidence].map(x=>x.url)).size,6,'pages do not overlap');
 assert.equal((await s.run({action:'status',job_id:job,limit:50})).evidence.length,4,'limit is clamped');
});

test('research: a multi-step advance stops starting steps when the request deadline is nearly spent',async()=>{
 const {s,calls}=sessions({execute:fresh});
 const job=(await start(s)).job_id;
 // The default plan opens with three searches; at most one search runs per advance call, so read steps follow.
 let v={revision:0};for(let i=0;i<3;i++)v=await advance(s,job,v.revision);
 assert.equal(calls.length,3);
 const short=await advance(s,job,v.revision,{max_steps:3},{deadlineAt:Date.now()+5000});
 assert.equal(short.steps_run,1,'below the per-step budget no further step starts');
 assert.equal(calls.length,4);assert.ok(Number.isFinite(calls[3].request.deadlineAt),'the nested call receives the deadline');
 const long=await advance(s,job,short.revision,{max_steps:3},{deadlineAt:Date.now()+120000});
 assert.ok(long.steps_run>1,'with time left several steps run: '+long.steps_run);
});

test('research: cancellation: an aborted request runs nothing; a cancelled session never advances',async()=>{
 const {s,calls}=sessions({execute:fresh});
 const job=(await start(s)).job_id;
 const controller=new AbortController();controller.abort();
 await assert.rejects(advance(s,job,0,{},{signal:controller.signal}),{code:'CANCELLED'});
 assert.equal(calls.length,0);
 const cancelled=await s.run({action:'cancel',job_id:job});
 assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.next_action,null);
 const after=await advance(s,job,cancelled.revision);
 assert.equal(after.status,'cancelled');assert.equal(after.revision,cancelled.revision);assert.equal(calls.length,0);
});

test('research: an admission failure is retryable, releases the lease and leaves the revision unchanged',async()=>{
 let busy=true;
 const {s,calls,sql}=sessions({execute:(tool,args)=>{if(busy)throw Object.assign(new Error('busy'),{code:'BUSY'});return fresh(tool,args);}});
 const job=(await start(s)).job_id;
 const r=await advance(s,job,0);
 assert.equal(r.retryable,true);assert.equal(r.step_error.code,'BUSY');assert.equal(r.revision,0);
 assert.equal(sql.exec('SELECT lease FROM research_sessions WHERE id=?',job).toArray()[0].lease,null,'lease released');
 assert.deepEqual(r.searches,[],'nothing committed');
 busy=false;
 const retried=await advance(s,job,0);
 assert.equal(retried.revision,1);assert.equal(calls.length,2);assert.equal(calls[1].args.query,calls[0].args.query,'the same step is retried');
});

test('research: provider errors and failed searches are reported as incomplete with their codes',async()=>{
 let n=0;
 const {s}=sessions({execute:(tool,args)=>{
  if(tool!=='web_search')return fresh(tool,args);
  if(++n===1)return {results:[{url:'https://p1.example/a',title:'storage latency'}],partial:true,errors:[{provider:'tavily',code:'TAVILY_HTTP_503',http_status:503}]};
  throw Object.assign(new Error('down'),{code:'UPSTREAM_HTTP'});
 }});
 const job=(await start(s)).job_id;
 const a=await advance(s,job,0);
 assert.equal(a.partial,true);assert.equal(a.searches[0].partial,true);
 assert.deepEqual(a.searches[0].errors,[{provider:'tavily',code:'TAVILY_HTTP_503'}]);
 const b=await advance(s,job,a.revision);
 assert.equal(b.searches[1].error.code,'UPSTREAM_HTTP');assert.equal(b.searches[1].partial,true);
 assert.ok(b.errors.some(e=>e.code==='UPSTREAM_HTTP'),'the failed step is listed in errors');
 assert.equal(b.revision,a.revision+1,'a failed search is committed once, not retried forever');
});

// ---- §28 coordinator scenarios (child process: Workers-only packages stubbed, real SQLite) ----
const BOUND_MS=120000;
test('coordinator fault injection: HTTP classes, circuit, recovery, queue, cache, coalescing, invalid input, oversize',async()=>{
 const {NODE_TEST_CONTEXT,...env}=process.env;
 const r=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['--no-warnings','--import','./tests/helpers/coordinator-stub-register.mjs','--test','--test-reporter=spec','tests/helpers/fault-injection-scenario.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',d=>{stdout+=d;});child.stderr.setEncoding('utf8').on('data',d=>{stderr+=d;});
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('scenario exceeded '+BOUND_MS+' ms\nstdout: '+stdout+'\nstderr: '+stderr));},BOUND_MS);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
 });
 assert.equal(r.status,0,r.stdout+'\n'+r.stderr);
 assert.match(r.stdout,/todo 0/,'FI-01 and FI-02 are fixed: no todo remains');
});
