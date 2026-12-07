// D21 collection orchestration (scripts/lib/d21-collection.mjs,
// scripts/lib/d21-report.mjs, scripts/lib/d21-synthetic-transport.mjs,
// scripts/benchmarks/d21-collect.mjs). Offline: fetch is stubbed to throw for
// the whole file and every call is counted. Every transport here is a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const fetchCalls=[];
globalThis.fetch=async input=>{fetchCalls.push(String(input?.url||input));throw new Error('D21 tests must not perform network requests');};

const {buildRequestPlan,verifyPlan,createBudgetLedger,createDirectBackend,createRemoteMcpBackend,collect,validateCollection,exportReplay,DIRECT_ADAPTERS,REMOTE_MCP_TOOLS,BACKEND_KINDS}=await import('../scripts/lib/d21-collection.mjs');
const {buildReport,renderReportMarkdown,REPORT_TABLES}=await import('../scripts/lib/d21-report.mjs');
const {createSyntheticTransport,createFakeClock,SYNTHETIC_RECORDED_AT}=await import('../scripts/lib/d21-synthetic-transport.mjs');
const {ingestReplay}=await import('../scripts/lib/replay-ingest.mjs');
const {stableJson}=await import('../scripts/lib/replay.mjs');
const {openBudgetJournal}=await import('../scripts/lib/d21-budget-journal.mjs');

const root=fileURLToPath(new URL('..',import.meta.url));
const json=p=>JSON.parse(readFileSync(join(root,p),'utf8'));
const clone=x=>JSON.parse(JSON.stringify(x));
const manifest=json('scripts/benchmarks/d21-manifest.json');
const config=json('tests/fixtures/d21-provider-config.mock.json');
const replayFixture=json('tests/fixtures/d21-replay.synthetic.json');
const ZERO={upstream_searches:0,tavily_credits:0,jina_reranks:0,cost_usd:0};
const FREE=()=>({plan:'free',paygo:false});
const mutateConfig=f=>{const c=clone(config);f(c);return c;};
const providerOf=(c,p)=>c.providers.find(x=>x.provider===p);
const devQueries=manifest.queries.filter(q=>q.split==='dev');
const byText=new Map(manifest.queries.map(q=>[q.query,q]));
// Judgments from the existing synthetic replay fixture: the only allowed label source used here.
const fixtureJudgments={manifest:replayFixture.manifest,license:replayFixture.license,records:replayFixture.records,judgment_origin:replayFixture.judgment_origin,assessors:replayFixture.assessors,judgments:replayFixture.judgments,limitations:replayFixture.limitations};

const SECRET_URL='https://secret-brave.example.net/raw-result';
const SECRET_TITLE='SECRET raw Brave title';
const SECRET_SNIPPET='SECRET raw Brave snippet';
const SECRET_EXTRA='SECRET raw Brave extra snippet';
// A fake transport implementing both interfaces. Every call is counted, and the
// handler decides the response. Brave responses carry raw result text on purpose.
function spyTransport(handler=defaultResponse){
 const calls=[];
 const record=async(kind,req)=>{calls.push({kind,provider:req.provider??toolProvider(req.name),query:req.params?.q??req.params?.query??req.arguments?.query});return handler(kind,req,calls.length);};
 return {calls,send:req=>record('direct',req),callTool:req=>record('remote_mcp',req)};
}
const toolProvider=name=>Object.entries(REMOTE_MCP_TOOLS).find(([,t])=>t.tool===name)?.[0];
const METER={brave:{...ZERO,upstream_searches:1},tavily:{...ZERO,upstream_searches:1,tavily_credits:1},jina:{...ZERO,jina_reranks:1}};
function defaultResponse(kind,req){
 const provider=req.provider??toolProvider(req.name),usage={...METER[provider]};
 const query=req.params?.q??req.params?.query??req.arguments?.query,q=byText.get(query);
 const urls=['good','partial','off','other'].map((s,i)=>'https://'+'abcd'[i]+'.example.org/'+q.id+'/'+s);
 if(provider==='brave'){
  const raw=[{url:SECRET_URL,title:SECRET_TITLE,description:SECRET_SNIPPET,extra_snippets:[SECRET_EXTRA]},{url:'https://secret-brave.example.net/two',title:SECRET_TITLE+' 2',description:SECRET_SNIPPET},{url:'https://other-brave.example.com/x',title:SECRET_TITLE+' 3'}];
  return kind==='direct'?{status:200,body:{web:{results:raw}},usage}:{result:{structuredContent:{results:raw.map(r=>({url:r.url,title:r.title,content:r.description??''}))}},usage};
 }
 if(provider==='tavily'){
  const rows=urls.map(u=>({url:u,title:'Tavily title '+u,content:'Tavily content '+u}));
  return kind==='direct'?{status:200,body:{results:rows},usage}:{result:{structuredContent:{results:rows}},usage};
 }
 const docs=req.params?.documents??req.arguments?.documents;
 const rows=docs.map((_,i)=>({index:i,relevance_score:i===1?0.9:0.1*(docs.length-i)}));
 return kind==='direct'?{status:200,body:{results:rows},usage}:{result:{structuredContent:{provider:'jina',model:'fake',results:rows}},usage};
}
function backendsFor(plan,transport){
 return Object.fromEntries(plan.providers.map(p=>[p.provider,p.backend==='direct'?createDirectBackend(p.provider,transport):createRemoteMcpBackend(p.provider,transport)]));
}
const tickClock=()=>{let t=0;return {now:()=>(t+=7)};};
// Every collect needs a budget journal; each run gets a fresh one unless the test shares one.
const journalRoot=mkdtempSync(join(tmpdir(),'d21-run-journals-'));
test.after(()=>rmSync(journalRoot,{recursive:true,force:true}));
let journals=0;
const freshJournal=()=>join(journalRoot,'journal-'+(++journals)+'.json');
const run=(plan,transport,opts={})=>collect(manifest,plan,{backends:backendsFor(plan,transport),entitlement:FREE,priorUsage:{...ZERO},clock:tickClock(),origin:'synthetic_fixture',recordedAt:'2026-12-06T00:00:00Z',journalPath:freshJournal(),...opts});
const remoteConfig=()=>mutateConfig(c=>{for(const p of c.providers)p.backend='remote_mcp';});

test('plan: default is the dev split only, ordered by manifest query then provider, with verified hashes and declared costs',()=>{
 const plan=buildRequestPlan(manifest,config);
 assert.equal(plan.kind,'d21-request-plan');
 assert.deepEqual(plan.splits,['dev']);
 assert.deepEqual(plan.manifest,{benchmark:manifest.benchmark,version:manifest.version,content_sha256:manifest.content_sha256});
 assert.deepEqual(plan.budgets,manifest.budgets);
 assert.equal(plan.requests.length,devQueries.length*3);
 assert.ok(plan.requests.every(r=>r.split==='dev'),'no holdout query is planned by default');
 const order=config.providers.map(p=>p.provider);
 for(const [i,r] of plan.requests.entries()){
  const q=devQueries[Math.floor(i/3)];
  assert.equal(r.seq,i+1);assert.equal(r.query_id,q.id);assert.equal(r.query_sha256,q.sha256);assert.equal(r.language,q.language);
  assert.equal(r.provider,order[i%3]);assert.ok(BACKEND_KINDS.includes(r.backend));assert.equal(r.max_results,10);
  assert.deepEqual(r.reserve,providerOf(config,r.provider).cost_per_request);
  assert.equal('query' in r,false,'the plan names queries by id and hash, not by text');
 }
 assert.deepEqual(plan.planned_totals,{upstream_searches:30,tavily_credits:15,jina_reranks:15,cost_usd:0});
 assert.equal(plan.requests.find(r=>r.provider==='jina').candidates_from,'tavily');
});

test('plan: byte-stable and self-hashed; holdout only by explicit opt-in',()=>{
 const a=JSON.stringify(buildRequestPlan(manifest,config)),b=JSON.stringify(buildRequestPlan(clone(manifest),clone(config)));
 assert.equal(a,b);
 const plan=JSON.parse(a);assert.match(plan.plan_sha256,/^[0-9a-f]{64}$/);
 assert.doesNotThrow(()=>verifyPlan(manifest,plan));
 assert.deepEqual(buildRequestPlan(manifest,config,{splits:['dev']}),plan);
 const both=buildRequestPlan(manifest,config,{splits:['holdout','dev']});
 assert.deepEqual(both.splits,['dev','holdout']);assert.equal(both.requests.length,90);
 assert.deepEqual(both.planned_totals,{upstream_searches:60,tavily_credits:30,jina_reranks:30,cost_usd:0},'the full set fits the budgets exactly');
 assert.throws(()=>buildRequestPlan(manifest,config,{splits:['fresh']}),/split/);
 assert.throws(()=>buildRequestPlan(manifest,config,{splits:[]}),/split/);
});

test('plan: the manifest is verified before planning',()=>{
 const m=clone(manifest);m.queries[0].query+=' edited';
 assert.throws(()=>buildRequestPlan(m,config),/Invalid D21 manifest/);
 const h=clone(manifest);h.content_sha256='0'.repeat(64);
 assert.throws(()=>buildRequestPlan(h,config),/content_sha256/);
});

test('plan: entitlement, cost and backend declarations fail closed',()=>{
 const bads=[
  [c=>{providerOf(c,'tavily').entitlement.paygo=true;},/pay-as-you-go/],
  [c=>{providerOf(c,'tavily').entitlement.paygo='false';},/paygo/],
  [c=>{delete providerOf(c,'tavily').entitlement.paygo;},/paygo/],
  [c=>{providerOf(c,'brave').entitlement.plan='paid';},/plan state/],
  [c=>{providerOf(c,'brave').entitlement.plan='unknown';},/plan state/],
  [c=>{delete providerOf(c,'brave').entitlement;},/entitlement|plan/],
  [c=>{delete providerOf(c,'jina').cost_per_request.jina_reranks;},/missing jina_reranks/],
  [c=>{delete providerOf(c,'brave').cost_per_request;},/usage|cost/],
  [c=>{providerOf(c,'brave').cost_per_request.cost_usd=null;},/cost_usd/],
  [c=>{providerOf(c,'brave').cost_per_request.cost_usd=0.001;},/budget/],
  [c=>{providerOf(c,'brave').cost_per_request.upstream_searches=0;},/undeclared|metered/],
  [c=>{providerOf(c,'tavily').cost_per_request.tavily_credits=0;},/undeclared|metered/],
  [c=>{providerOf(c,'brave').cost_per_request.tavily_credits=1;},/tavily_credits/],
  [c=>{providerOf(c,'tavily').cost_per_request.tavily_credits=3;},/budget/],
  [c=>{providerOf(c,'brave').backend='live_fetch';},/backend/],
  [c=>{providerOf(c,'brave').max_results=21;},/max_results/],
  [c=>{providerOf(c,'brave').max_results=0;},/max_results/],
  [c=>{const j=providerOf(c,'jina');j.backend='remote_mcp';j.max_results=17;},/max_results/],
  [c=>{providerOf(c,'jina').candidates_from='brave';},/candidates_from/],
  [c=>{delete providerOf(c,'jina').candidates_from;},/candidates_from/],
  [c=>{providerOf(c,'tavily').candidates_from='brave';},/candidates_from/],
  [c=>{c.providers.reverse();},/candidates_from/],
  [c=>{c.providers=c.providers.filter(p=>p.provider!=='brave');},/provider/],
  [c=>{c.providers.push(clone(c.providers[0]));},/provider/],
  [c=>{c.providers[0].provider='serpapi';},/provider/],
  [c=>{c.providers[0].api_key='x';},/unknown key/],
  [c=>{c.extra=true;},/unknown key/],
  [c=>{c.schema=2;},/schema/],
 ];
 for(const [i,[m,re]] of bads.entries())assert.throws(()=>buildRequestPlan(manifest,mutateConfig(m)),re,'case '+i);
 // A remote MCP config within the tool limits is accepted.
 assert.doesNotThrow(()=>buildRequestPlan(manifest,mutateConfig(c=>{for(const p of c.providers)p.backend='remote_mcp';})));
});

test('plan: verifyPlan refuses any edit, reorder or stale hash',()=>{
 const plan=buildRequestPlan(manifest,config);
 const bads=[
  p=>{p.requests[0].reserve.upstream_searches=0;},
  p=>{p.requests[0].query_sha256='0'.repeat(64);},
  p=>{[p.requests[0],p.requests[1]]=[p.requests[1],p.requests[0]];},
  p=>{p.requests.pop();},
  p=>{p.requests[0].split='holdout';},
  p=>{p.budgets.max_upstream_searches=1000;},
  p=>{p.providers[1].entitlement.paygo=true;},
  p=>{p.plan_sha256='f'.repeat(64);},
  p=>{p.extra=1;},
 ];
 for(const [i,m] of bads.entries()){const p=clone(plan);m(p);assert.throws(()=>verifyPlan(manifest,p),/plan|paygo|pay-as-you-go|unknown/i,'case '+i);}
});

test('ledger: reserves before dispatch, refuses past the budget, settles with metered usage and fails closed on overrun',()=>{
 const budgets={max_upstream_searches:2,max_tavily_credits:1,max_jina_reranks:1,max_cost_usd:0};
 assert.throws(()=>createBudgetLedger(budgets),/prior/i,'prior usage must be stated');
 assert.throws(()=>createBudgetLedger(budgets,{upstream_searches:0}),/prior|missing/i);
 const l=createBudgetLedger(budgets,{...ZERO,upstream_searches:1});
 const one={...ZERO,upstream_searches:1};
 const h=l.reserve(one);assert.ok(h,'within budget');
 assert.throws(()=>l.reserve(one),/outstanding/,'one reservation at a time');
 l.settle(h,one);
 assert.deepEqual(l.spent(),one);assert.deepEqual(l.remaining(),{upstream_searches:0,tavily_credits:1,jina_reranks:1,cost_usd:0});
 assert.equal(l.reserve(one),null,'a reservation that would exceed the budget is refused');
 assert.equal(l.reserve({...ZERO,cost_usd:0.01}),null,'paid usage is refused against a zero cost budget');
 assert.throws(()=>l.reserve({...ZERO,upstream_searches:'1'}),/unknown|unparseable/);
 // Actual below the reservation releases the difference; above it fails closed and is still charged.
 const t=l.reserve({...ZERO,tavily_credits:1});l.settle(t,{...ZERO});assert.equal(l.remaining().tavily_credits,1);
 const j=l.reserve({...ZERO,jina_reranks:1});
 assert.throws(()=>l.settle(j,{...ZERO,jina_reranks:2}),/exceeds the reservation/);
 assert.equal(l.spent().jina_reranks,2,'the overrun is recorded, not hidden');
 const k=createBudgetLedger(budgets,{...ZERO});const r=k.reserve(one);
 assert.throws(()=>k.settle(r,{upstream_searches:1}),/missing|unknown/,'unknown actual usage fails closed');
 assert.throws(()=>k.settle(r,one),/no outstanding|not outstanding/,'a reservation settles once');
});

test('backends: no default transport, adapters for every provider, and no network path',()=>{
 for(const p of ['brave','tavily','jina']){
  assert.ok(DIRECT_ADAPTERS[p]&&REMOTE_MCP_TOOLS[p],p);
  assert.throws(()=>createDirectBackend(p),/transport/);assert.throws(()=>createDirectBackend(p,{}),/transport/);
  assert.throws(()=>createRemoteMcpBackend(p),/transport/);assert.throws(()=>createRemoteMcpBackend(p,{send(){}}),/transport/);
 }
 assert.throws(()=>createDirectBackend('serpapi',{send(){}}),/adapter/);
 assert.deepEqual(Object.fromEntries(Object.entries(REMOTE_MCP_TOOLS).map(([p,t])=>[p,t.tool])),{brave:'brave_search',tavily:'tavily_search',jina:'jina_rerank'});
 for(const f of ['scripts/lib/d21-collection.mjs','scripts/lib/d21-report.mjs','scripts/lib/d21-synthetic-transport.mjs','scripts/benchmarks/d21-collect.mjs']){
  const src=readFileSync(join(root,f),'utf8');
  assert.doesNotMatch(src,/\bfetch\s*\(|node:(?:https?|net|tls|dgram|dns|http2)\b|\bimport\s*\(|https?:\/\/(?!(?:[a-z0-9-]+\.)*example\.(?:org|com|net)\b)/i,f+' has no network path and names no real endpoint');
 }
 assert.match(readFileSync(join(root,'scripts/benchmarks/d21-collect.mjs'),'utf8'),/globalThis\.fetch=/,'the CLI installs a fetch guard');
});

test('collect: every planned request is dispatched once through the injected transport (direct and remote MCP)',async()=>{
 for(const cfg of [config,remoteConfig()]){
  const plan=buildRequestPlan(manifest,cfg),t=spyTransport();
  const c=await run(plan,t);
  assert.equal(c.status,'complete');assert.equal(t.calls.length,plan.requests.length);
  assert.ok(t.calls.every(x=>x.kind===plan.providers[0].backend));
  assert.deepEqual(t.calls.map(x=>[x.provider,x.query]),plan.requests.map(r=>[r.provider,manifest.queries.find(q=>q.id===r.query_id).query]),'each call carries the planned provider and query text');
  assert.deepEqual(c.usage.spent,plan.planned_totals);
  assert.ok(c.requests.every(r=>r.status==='ok'&&r.usage_basis==='metered'&&Number.isFinite(r.latency_ms)));
  assert.doesNotThrow(()=>validateCollection(manifest,c));
  // Jina reranks the Tavily candidates for the same query.
  const tav=c.requests.find(r=>r.provider==='tavily'),jina=c.requests.find(r=>r.provider==='jina'&&r.query_id===tav.query_id);
  assert.deepEqual(jina.ranking,[tav.ranking[1],tav.ranking[0],...tav.ranking.slice(2)]);
 }
});

test('collect: a plan that does not fit the remaining budget is refused before any request reaches the transport',async()=>{
 const plan=buildRequestPlan(manifest,config);
 // The dev plan declares 30 searches, 15 Tavily credits and 15 Jina reranks.
 for(const prior of [
  {...ZERO,upstream_searches:manifest.budgets.max_upstream_searches},
  {...ZERO,upstream_searches:manifest.budgets.max_upstream_searches-29},
  {...ZERO,tavily_credits:manifest.budgets.max_tavily_credits-14},
  {...ZERO,jina_reranks:manifest.budgets.max_jina_reranks-14},
 ]){
  const t=spyTransport(),path=freshJournal();
  await assert.rejects(run(plan,t,{priorUsage:prior,journalPath:path}),e=>e.code==='budget_refused'&&/before dispatch/.test(e.message),JSON.stringify(prior));
  assert.equal(t.calls.length,0,'transport spy count is 0');
  assert.equal(existsSync(path),false,'a refused run leaves no journal entry');
 }
 // Exactly at the caps is allowed: the reservation never goes past them.
 const t=spyTransport();
 const c=await run(plan,t,{priorUsage:{upstream_searches:70,tavily_credits:15,jina_reranks:15,cost_usd:0}});
 assert.equal(c.status,'complete');assert.equal(t.calls.length,plan.requests.length);
});

test('collect: entitlement is checked before each dispatch; a refused provider never reaches the transport',async()=>{
 const plan=buildRequestPlan(manifest,config);
 for(const bad of [{plan:'paid',paygo:false},{plan:'free',paygo:true},{plan:'unknown',paygo:false},{plan:'free'},null,{plan:'free_trial',paygo:false}]){
  const t=spyTransport();
  await assert.rejects(run(plan,t,{entitlement:p=>p==='brave'?bad:FREE()}),e=>e.code==='entitlement_refused'&&e.message.includes('brave'),JSON.stringify(bad));
  assert.equal(t.calls.length,0,JSON.stringify(bad));
  // Every provider is checked before the first dispatch, so a bad last provider refuses the run too.
  const late=spyTransport();
  await assert.rejects(run(plan,late,{entitlement:p=>p==='jina'?bad:FREE()}),e=>e.code==='entitlement_refused'&&e.message.includes('jina'),JSON.stringify(bad));
  assert.equal(late.calls.length,0,JSON.stringify(bad));
 }
 // An entitlement check that throws is refused too, but reported as an
 // unavailable check, not as a confirmed refusal, and without its message.
 let t=spyTransport();
 await assert.rejects(run(plan,t,{entitlement:()=>{throw new Error('quota lookup failed');}}),e=>e.code==='entitlement_check_error'&&/unavailable/.test(e.message)&&!e.message.includes('quota lookup'));
 assert.equal(t.calls.length,0);
 // Pay-as-you-go switched on mid-run: dispatch stops at the next request.
 // The preflight asks once per provider (3), then once per request.
 t=spyTransport();let asked=0;
 let c=await run(plan,t,{entitlement:()=>(++asked>5?{plan:'free',paygo:true}:FREE())});
 assert.equal(t.calls.length,2);assert.deepEqual(c.halt,{seq:3,reason:'entitlement_refused'});
 // An entitlement outage mid-run halts with its own reason.
 t=spyTransport();asked=0;
 c=await run(plan,t,{entitlement:()=>{if(++asked>5)throw new Error('down');return FREE();}});
 assert.equal(t.calls.length,2);assert.deepEqual(c.halt,{seq:3,reason:'entitlement_check_error'});
 // The entitlement callback is required: there is no default.
 await assert.rejects(()=>run(plan,spyTransport(),{entitlement:undefined}),/entitlement/);
});

test('collect: unknown or above-reservation actual usage aborts the run (fail closed)',async()=>{
 const plan=buildRequestPlan(manifest,config);
 for(const [usage,reason] of [[{...METER.brave,upstream_searches:2},'usage_exceeds_reservation'],[undefined,'usage_unknown'],[{upstream_searches:1},'usage_unknown'],[{...METER.brave,cost_usd:0.5},'usage_exceeds_reservation']]){
  const t=spyTransport((kind,req,n)=>{const r=defaultResponse(kind,req);if(n===4)r.usage=usage;return r;});
  const c=await run(plan,t);
  assert.equal(c.status,'aborted');assert.deepEqual(c.halt,{seq:4,reason});
  assert.equal(t.calls.length,4,'nothing is dispatched after the abort');
  const r=c.requests.at(-1);assert.equal(r.status,'aborted');assert.equal('aggregate' in r||'ranking' in r,false,'data from an aborted request is discarded');
  assert.throws(()=>exportReplay(manifest,c,{judgments:fixtureJudgments,allowPartial:true}),/aborted/);
 }
});

test('collect: transport and provider errors are recorded by class only, charged at the reservation, and do not leak messages',async()=>{
 const plan=buildRequestPlan(manifest,config);
 const t=spyTransport((kind,req,n)=>{
  if(n===1)throw new Error('boom '+SECRET_URL);
  if(n===2)return {status:500,body:{error:SECRET_TITLE},usage:{...METER.tavily}};
  if(n===3)return {status:200,body:{unexpected:true},usage:{...METER.brave}};
  return defaultResponse(kind,req);
 });
 const c=await run(plan,t);
 assert.equal(c.status,'complete');assert.equal(t.calls.length,plan.requests.length-1,'jina has no candidates for a failed tavily request');
 assert.deepEqual(c.requests.slice(0,4).map(r=>[r.status,r.reason,r.usage_basis]),[['error','transport_error','reserved_unmetered'],['error','http_status','metered'],['skipped','candidate_failed',null],['error','invalid_response','metered']]);
 assert.deepEqual(c.requests[0].actual,c.requests[0].reserved);
 assert.ok(!stableJson(c).includes('boom')&&!stableJson(c).includes('SECRET'));
 assert.throws(()=>exportReplay(manifest,c,{judgments:fixtureJudgments}),/partial/);
});

test('Brave: raw output (URLs, titles, snippets) is reduced to counts and never retained in memory or files',async()=>{
 for(const cfg of [config,remoteConfig()]){
  const plan=buildRequestPlan(manifest,cfg);
  const c=await run(plan,spyTransport());
  const text=stableJson(c);
  for(const s of [SECRET_URL,'secret-brave.example.net',SECRET_TITLE,SECRET_SNIPPET,SECRET_EXTRA,'other-brave.example.com'])assert.ok(!text.includes(s),cfg.providers[0].backend+': '+s+' is not retained');
  for(const r of c.requests.filter(r=>r.provider==='brave')){
   assert.deepEqual(r.aggregate,{result_count:3,distinct_domain_count:2});
   assert.equal('ranking' in r,false);
  }
  const replay=exportReplay(manifest,c,{judgments:fixtureJudgments});
  assert.ok(!stableJson(replay).includes('SECRET')&&!stableJson(replay).includes('brave.example'));
 }
 // A collection file that carries Brave result content is refused when read back.
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 for(const edit of [r=>{r.ranking=[SECRET_URL];},r=>{r.title=SECRET_TITLE;},r=>{r.aggregate.top_url=SECRET_URL;},r=>{r.aggregate.result_count='3';}]){
  const bad=clone(c);edit(bad.requests.find(r=>r.provider==='brave'));
  assert.throws(()=>validateCollection(manifest,bad),e=>/Brave|aggregate|unknown key/i.test(e.message)&&!e.message.includes('SECRET'));
  assert.throws(()=>exportReplay(manifest,bad,{judgments:fixtureJudgments}),/Brave|aggregate|unknown key/i);
 }
});

test('collector emits no labels; export takes judgments only from an allowed source and refuses self-declared human provenance',async()=>{
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 assert.ok(!('judgments' in c)&&!('assessors' in c)&&!/"grade"/.test(JSON.stringify(c)),'the collection carries no judgments');
 assert.throws(()=>exportReplay(manifest,c,{}),/judgments/);
 const bads=[
  j=>{j.judgment_origin='independent_human';},
  j=>{j.assessors[0].kind='human';},
  j=>{j.assessors[0].independent=true;},
  j=>{j.judgment_origin='model';},
  j=>{j.judgments[0].assessor='undeclared';},
  j=>{j.judgments[0].grade=2.5;},
  j=>{j.judgments[0].note='x';},
  j=>{j.assessors=[];},
 ];
 for(const [i,m] of bads.entries()){const j=clone(fixtureJudgments);m(j);assert.throws(()=>exportReplay(manifest,c,{judgments:j}),/human|provenance|judgment|assessor|grade|unknown key/i,'case '+i);}
});

test('export round-trips through the existing strict ingest unchanged (library and CLI)',async()=>{
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 const replay=exportReplay(manifest,c,{judgments:fixtureJudgments});
 assert.deepEqual(Object.keys(replay),['schema','kind','manifest','origin','license','recorded_at','plans','ranking_provider','k','judgment_origin','limitations','assessors','judgments','records']);
 assert.equal(replay.origin,'synthetic_fixture');assert.equal(replay.ranking_provider,'tavily');assert.equal(replay.k,10);
 assert.equal(replay.records.length,c.requests.length);
 const pool=ingestReplay(manifest,replay);
 assert.deepEqual(pool.usage.totals,c.usage.spent);
 assert.deepEqual(Object.keys(pool.rankings_by_provider).sort(),['jina','tavily']);
 assert.equal(Object.keys(pool.provider_aggregates.brave).length,15);
 // Byte-stable export.
 assert.equal(JSON.stringify(exportReplay(manifest,clone(c),{judgments:clone(fixtureJudgments)})),JSON.stringify(replay));
 // The unchanged ingest CLI accepts the exported file.
 const dir=mkdtempSync(join(tmpdir(),'d21-export-'));
 try{
  const rp=join(dir,'replay.json'),op=join(dir,'pool.json');writeFileSync(rp,JSON.stringify(replay,null,1)+'\n');
  const res=spawnSync(process.execPath,[join(root,'scripts/benchmarks/d21-replay-ingest.mjs'),'--replay',rp,'--output',op],{encoding:'utf8',timeout:20000,cwd:root});
  assert.equal(res.status,0,res.stderr);assert.equal(JSON.parse(readFileSync(op,'utf8')).queries.length,15);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('exported data with disallowed content is rejected by the existing strict ingest',async()=>{
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 const replay=exportReplay(manifest,c,{judgments:fixtureJudgments});
 const brave=r=>r.records.find(x=>x.provider==='brave');
 const bads=[
  [r=>{brave(r).url=SECRET_URL;},/Brave/],
  [r=>{brave(r).title=SECRET_TITLE;},/Brave/],
  [r=>{brave(r).ranking=[SECRET_URL];},/Brave/],
  [r=>{brave(r).aggregate.urls=[SECRET_URL];},/unknown key/],
  [r=>{r.records.find(x=>x.provider==='tavily').snippet='x';},/unknown key/],
  [r=>{delete r.records[0].usage.cost_usd;},/usage/],
  [r=>{r.records[0].usage.cost_usd=1;},/budget/],
  [r=>{r.plans.tavily.paygo=true;},/pay-as-you-go/],
  [r=>{r.judgment_origin='independent_human';},/human/],
  [r=>{r.records[0].query_sha256='0'.repeat(64);},/hash/],
 ];
 for(const [i,[m,re]] of bads.entries()){const r=clone(replay);m(r);assert.throws(()=>ingestReplay(manifest,r),re,'case '+i);}
 // A holdout collection exports, but ingest refuses it without explicit opt-in.
 const h=await run(buildRequestPlan(manifest,config,{splits:['dev','holdout']}),spyTransport());
 assert.throws(()=>exportReplay(manifest,h,{judgments:fixtureJudgments}),/holdout/,'export of holdout records needs explicit opt-in');
 const hr=exportReplay(manifest,h,{judgments:fixtureJudgments,holdout:true});
 assert.throws(()=>ingestReplay(manifest,hr),/holdout/);
});

test('report: separate authority, relevance, latency, reliability and resource tables, an unsupported section, and no composite score',async()=>{
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 const pool=ingestReplay(manifest,exportReplay(manifest,c,{judgments:fixtureJudgments}));
 const report=await buildReport(manifest,c,{pool,judgments:fixtureJudgments});
 assert.deepEqual(REPORT_TABLES,['authority','relevance','latency','reliability','resource_usage']);
 assert.deepEqual(Object.keys(report.tables),REPORT_TABLES);
 for(const t of REPORT_TABLES){assert.ok(Array.isArray(report.tables[t].columns)&&Array.isArray(report.tables[t].rows),t);for(const r of report.tables[t].rows)assert.deepEqual(Object.keys(r),report.tables[t].columns,t);}
 const keys=new Set();const walk=v=>{if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)){keys.add(k);walk(x);}};walk(report);
 for(const k of keys)assert.doesNotMatch(k,/composite|overall|^score$|total_score|weighted/i,'no composite score key: '+k);
 assert.ok(report.unsupported.length>=5&&report.unsupported.every(u=>u.metric&&u.reason));
 const unsupported=report.unsupported.map(u=>u.metric).join('\n');
 for(const m of [/brave.*relevance/i,/brave.*authority/i,/human/i,/composite/i,/live latency/i,/holdout/i])assert.match(unsupported,m);
 // Tables are computed from the recorded data.
 const rel=report.tables.relevance.rows;
 assert.deepEqual([...new Set(rel.map(r=>r.provider))].sort(),['jina','tavily']);assert.ok(!rel.some(r=>r.provider==='brave'));
 assert.equal(rel.find(r=>r.provider==='tavily'&&r.language==='all').scored_queries,3);
 assert.equal(report.tables.authority.rows.find(r=>r.provider==='tavily').results,60);
 assert.ok(!report.tables.authority.rows.some(r=>r.provider==='brave'));
 const lat=report.tables.latency.rows.find(r=>r.provider==='brave');assert.deepEqual([lat.samples,lat.min_ms,lat.max_ms],[15,7,7]);
 const rb=report.tables.reliability.rows.find(r=>r.provider==='brave');assert.deepEqual([rb.planned,rb.dispatched,rb.ok,rb.error,rb.refused],[15,15,15,0,0]);
 const spent=report.tables.resource_usage.rows.find(r=>r.row==='spent');assert.deepEqual({...spent,row:undefined},{row:undefined,...c.usage.spent});
 const remaining=report.tables.resource_usage.rows.find(r=>r.row==='remaining');assert.equal(remaining.upstream_searches,70);
 // Markdown has one section per table and the unsupported section, and is byte-stable.
 const md=renderReportMarkdown(report);
 for(const h of ['## Authority','## Relevance','## Latency','## Reliability','## Resource usage','## Unsupported / not measured'])assert.ok(md.includes(h),h);
 assert.equal(renderReportMarkdown(await buildReport(manifest,clone(c),{pool:clone(pool),judgments:fixtureJudgments})),md);
 // Without a pool, relevance is reported as not measured rather than zero.
 const bare=await buildReport(manifest,c);
 assert.equal(bare.tables.relevance.rows.length,0);assert.match(bare.unsupported.map(u=>u.metric).join(' '),/^relevance|relevance \(no judged pool/im);
 // A pool from different recorded data is refused.
 const other=clone(pool);other.rankings_by_provider.tavily['d21-en-dev-01']=[...other.rankings_by_provider.tavily['d21-en-dev-01']].reverse();
 await assert.rejects(()=>buildReport(manifest,c,{pool:other,judgments:fixtureJudgments}),/pool/);
 // Holdout data is not analysed without an explicit opt-in.
 const h=await run(buildRequestPlan(manifest,config,{splits:['dev','holdout']}),spyTransport());
 await assert.rejects(()=>buildReport(manifest,h),/holdout/);
});

test('synthetic transport: deterministic, exercises the Brave sanitizer, and drives a full offline run',async()=>{
 const plan=buildRequestPlan(manifest,config);
 const go=async()=>{const clock=createFakeClock(),t=createSyntheticTransport({manifest,clock});const c=await collect(manifest,plan,{backends:backendsFor(plan,t),entitlement:FREE,priorUsage:{...ZERO},clock,origin:'synthetic_fixture',recordedAt:SYNTHETIC_RECORDED_AT,journalPath:freshJournal()});return {c,t};};
 const a=await go(),b=await go();
 assert.equal(JSON.stringify(a.c),JSON.stringify(b.c));assert.equal(a.c.status,'complete');assert.equal(a.t.calls,plan.requests.length);
 assert.ok(!JSON.stringify(a.c).includes('Synthetic raw'),'raw synthetic titles and snippets are not retained');
 const pool=ingestReplay(manifest,exportReplay(manifest,a.c,{judgments:fixtureJudgments}));
 const report=await buildReport(manifest,a.c,{pool,judgments:fixtureJudgments});
 assert.ok(report.tables.latency.rows.every(r=>r.samples===15&&r.p50_ms>0));
});

const cli=(args,opts={})=>spawnSync(process.execPath,[join(root,'scripts/benchmarks/d21-collect.mjs'),...args],{encoding:'utf8',timeout:30000,cwd:root,...opts});
test('CLI: plan, mocked collect, export, ingest and report end to end, byte-stable, writing no Brave content',()=>{
 const dir=mkdtempSync(join(tmpdir(),'d21-collect-cli-'));
 try{
  const f=n=>join(dir,n),cfg='tests/fixtures/d21-provider-config.mock.json';
  const p1=cli(['plan','--config',cfg]);assert.equal(p1.status,0,p1.stderr);
  const p2=cli(['plan','--config',cfg,'--output',f('plan.json')]);assert.equal(p2.status,0,p2.stderr);
  assert.equal(p1.stdout,p2.stdout);assert.equal(readFileSync(f('plan.json'),'utf8'),p1.stdout);
  assert.equal(JSON.parse(p1.stdout).requests.length,45);
  assert.equal(JSON.parse(cli(['plan','--config',cfg,'--holdout','--output',f('holdout-plan.json')]).stdout).requests.length,90);
  const ho=cli(['collect','--plan',f('holdout-plan.json'),'--mock','--fresh-budget']);assert.notEqual(ho.status,0);assert.match(ho.stderr,/--holdout/);
  assert.equal(cli(['collect','--plan',f('holdout-plan.json'),'--mock','--fresh-budget','--holdout','--output',f('holdout.json')]).status,0);
  assert.notEqual(cli(['report','--collection',f('holdout.json')]).status,0,'holdout is not analysed without --holdout');
  // No live transport is shipped: collect without --mock is refused.
  const live=cli(['collect','--plan',f('plan.json'),'--fresh-budget']);assert.notEqual(live.status,0);assert.match(live.stderr,/--mock/);
  assert.notEqual(cli(['collect','--plan',f('plan.json'),'--mock']).status,0,'prior usage must be declared');
  const c=cli(['collect','--plan',f('plan.json'),'--mock','--fresh-budget','--output',f('collection.json')]);assert.equal(c.status,0,c.stderr);
  const c2=cli(['collect','--plan',f('plan.json'),'--mock','--fresh-budget']);assert.equal(c2.stdout,readFileSync(f('collection.json'),'utf8'),'mocked collect is byte-stable');
  writeFileSync(f('prior.json'),JSON.stringify({...ZERO,upstream_searches:100}));
  const refused=cli(['collect','--plan',f('plan.json'),'--mock','--prior-usage',f('prior.json'),'--output',f('refused.json')]);
  assert.notEqual(refused.status,0);assert.match(refused.stderr,/before dispatch/);assert.equal(existsSync(f('refused.json')),false,'a run refused before dispatch writes nothing');
  // An existing output is refused before the run, never replaced.
  const before=readFileSync(f('collection.json'),'utf8');
  const clash=cli(['collect','--plan',f('plan.json'),'--mock','--fresh-budget','--output',f('collection.json')]);
  assert.notEqual(clash.status,0);assert.match(clash.stderr,/already exists/);assert.equal(readFileSync(f('collection.json'),'utf8'),before);
  assert.notEqual(cli(['export','--collection',f('collection.json')]).status,0,'export needs a judgments source');
  const e=cli(['export','--collection',f('collection.json'),'--judgments','tests/fixtures/d21-replay.synthetic.json','--output',f('replay.json')]);assert.equal(e.status,0,e.stderr);
  const i=spawnSync(process.execPath,[join(root,'scripts/benchmarks/d21-replay-ingest.mjs'),'--replay',f('replay.json'),'--output',f('pool.json')],{encoding:'utf8',timeout:20000,cwd:root});assert.equal(i.status,0,i.stderr);
  const r=cli(['report','--collection',f('collection.json'),'--pool',f('pool.json'),'--judgments','tests/fixtures/d21-replay.synthetic.json']);assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/## Unsupported \/ not measured/);assert.doesNotMatch(r.stdout,/composite score:/i);
  const rj=cli(['report','--collection',f('collection.json'),'--pool',f('pool.json'),'--judgments','tests/fixtures/d21-replay.synthetic.json','--format','json']);assert.equal(rj.status,0,rj.stderr);assert.deepEqual(Object.keys(JSON.parse(rj.stdout).tables),REPORT_TABLES);
  for(const n of ['plan.json','collection.json','replay.json','pool.json'])assert.ok(!readFileSync(f(n),'utf8').includes('Synthetic raw'),n+' carries no raw result text');
  // Inputs are never overwritten, and unknown options are refused.
  const raw=readFileSync(f('plan.json'),'utf8');
  assert.notEqual(cli(['collect','--plan',f('plan.json'),'--mock','--fresh-budget','--output',f('plan.json')]).status,0);assert.equal(readFileSync(f('plan.json'),'utf8'),raw);
  assert.notEqual(cli(['plan','--config',cfg,'--live']).status,0);assert.notEqual(cli(['frobnicate']).status,0);
  // A tampered plan is refused before anything runs.
  const bad=JSON.parse(raw);bad.requests[0].reserve.upstream_searches=0;writeFileSync(f('bad-plan.json'),JSON.stringify(bad));
  const bp=cli(['collect','--plan',f('bad-plan.json'),'--mock','--fresh-budget','--output',f('bad.json')]);assert.notEqual(bp.status,0);assert.equal(existsSync(f('bad.json')),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('D21 collection tests never invoked fetch',()=>{assert.deepEqual(fetchCalls,[]);});

test('recorded run requires a durable journal and concurrent runs cannot dispatch against the same budget',async()=>{
 const plan=buildRequestPlan(manifest,config),dir=mkdtempSync(join(tmpdir(),'d21-journal-')),path=join(dir,'ledger.json');
 try{
  const blocked=spyTransport();
  for(const origin of ['recorded','synthetic_fixture'])await assert.rejects(run(plan,blocked,{origin,journalPath:undefined}),/journal/);
  assert.equal(blocked.calls.length,0);
  let release,entered;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
  const first=spyTransport(async(kind,req,n)=>{if(n===1){const state=JSON.parse(readFileSync(path,'utf8'));assert.equal(state.pending.seq,1);assert.equal(state.committed.upstream_searches,1);entered();await gate;}return defaultResponse(kind,req);});
  const running=run(plan,first,{journalPath:path});await started;
  const second=spyTransport();await assert.rejects(run(plan,second,{journalPath:path}),e=>e.code==='journal_locked');assert.equal(second.calls.length,0);
  release();const c=await running;assert.equal(c.status,'complete');
  const persisted=JSON.parse(readFileSync(path,'utf8'));assert.deepEqual(persisted.committed,c.usage.spent);assert.deepEqual(persisted.runs[0].collection,c);
  await assert.rejects(run(plan,second,{journalPath:path}),/prior usage/);
  await assert.rejects(run(plan,second,{journalPath:path,priorUsage:c.usage.spent}),/replay/);
  assert.equal(second.calls.length,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('timeout aborts the transport, charges the reservation and blocks restart until reconciliation',async()=>{
 const plan=buildRequestPlan(manifest,config),dir=mkdtempSync(join(tmpdir(),'d21-timeout-')),path=join(dir,'ledger.json');
 try{
  let signal;const t=spyTransport((kind,req)=>{signal=req.signal;return new Promise(()=>{});});
  const c=await run(plan,t,{journalPath:path,requestTimeoutMs:20});
  assert.equal(t.calls.length,1);assert.equal(signal.aborted,true);assert.equal(c.halt.reason,'request_timeout');
  assert.deepEqual(c.usage.spent,c.requests[0].reserved);
  assert.doesNotThrow(()=>validateCollection(manifest,c));
  const state=JSON.parse(readFileSync(path,'utf8'));assert.equal(state.active,plan.plan_sha256);
  await assert.rejects(run(plan,spyTransport(),{journalPath:path,priorUsage:state.committed}),/reconciliation/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('interrupted reservation is persisted and a subsequent invocation cannot repeat it',()=>{
 const plan=buildRequestPlan(manifest,config),dir=mkdtempSync(join(tmpdir(),'d21-interrupted-')),path=join(dir,'ledger.json');
 try{
  const journal=openBudgetJournal(path,plan,ZERO);journal.reserve(plan.requests[0]);journal.close();
  const state=JSON.parse(readFileSync(path,'utf8'));assert.equal(state.pending.seq,1);assert.deepEqual(state.committed,plan.requests[0].reserve);
  assert.throws(()=>openBudgetJournal(path,plan,state.committed),/reconciliation/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('partial export drops only uncovered judgments and reports the excluded query',async()=>{
 const plan=buildRequestPlan(manifest,config);
 const c=await run(plan,spyTransport((kind,req,n)=>n===2?{status:500,body:{},usage:METER.tavily}:defaultResponse(kind,req)));
 const r=exportReplay(manifest,c,{judgments:fixtureJudgments,allowPartial:true});
 assert.ok(r.limitations.some(x=>x.includes('Excluded judged queries')&&x.includes(plan.requests[1].query_id)));
 assert.ok(!r.judgments.some(j=>j.query_id===plan.requests[1].query_id));
 assert.doesNotThrow(()=>ingestReplay(manifest,r));
 const bad=clone(c);const last=bad.requests.pop();for(const k of Object.keys(ZERO))bad.usage.spent[k]-=last.actual?.[k]||0;
 assert.throws(()=>validateCollection(manifest,bad),/missing planned/);
});
test('Brave failure does not erase an earlier Tavily candidate list',async()=>{
 const cfg=mutateConfig(c=>{c.providers.sort((a,b)=>['tavily','brave','jina'].indexOf(a.provider)-['tavily','brave','jina'].indexOf(b.provider));});
 const plan=buildRequestPlan(manifest,cfg),c=await run(plan,spyTransport((kind,req,n)=>n===2?{status:500,body:{},usage:METER.brave}:defaultResponse(kind,req)));
 assert.deepEqual(c.requests.slice(0,3).map(r=>r.status),['ok','error','ok']);
 assert.deepEqual(c.requests[2].ranking,[c.requests[0].ranking[1],c.requests[0].ranking[0],...c.requests[0].ranking.slice(2)]);
});
test('judgment provenance, source license and exact report pool are enforced',async()=>{
 const c=await run(buildRequestPlan(manifest,config),spyTransport());
 const source={...fixtureJudgments,license:'CC-BY-4.0'};
 const replay=exportReplay(manifest,c,{judgments:source});assert.equal(replay.license,'CC-BY-4.0');
 assert.throws(()=>exportReplay(manifest,c,{judgments:source,license:'CC0-1.0'}),/license/);
 assert.throws(()=>exportReplay(manifest,c,{judgments:{...source,manifest:{...source.manifest,content_sha256:'0'.repeat(64)}}}),/manifest/);
 const bad=clone(source);bad.records[0].query_sha256='0'.repeat(64);assert.throws(()=>exportReplay(manifest,c,{judgments:bad}),/hash/);
 const pool=ingestReplay(manifest,replay);
 const report=await buildReport(manifest,c,{pool,judgments:source});
 // Each of the 3 judged queries: Tavily ranks good(2), partial(1), off(0), unjudged; Jina puts partial first.
 const rows=report.tables.relevance.rows,ideal=3+1/Math.log2(3);
 for(const [p,ndcg] of [['tavily',1],['jina',(1+3/Math.log2(3))/ideal]])for(const l of ['all','ar','en','fr']){
  const rel=rows.find(r=>r.provider===p&&r.language===l);
  assert.equal(rel.scored_queries,l==='all'?3:1,p+' '+l);
  assert.ok(Math.abs(rel.ndcg_at_k-ndcg)<1e-12,p+' '+l+' ndcg');
  assert.equal(rel.mrr_at_k,1);assert.ok(Math.abs(rel.precision_at_k-0.2)<1e-12);assert.ok(Math.abs(rel.judged_coverage-0.75)<1e-12);
 }
 for(const p of ['tavily','jina'])assert.deepEqual(report.tables.authority.rows.find(r=>r.provider===p),{provider:p,results:60,government_domain:0,intergovernmental_domain:0,academic_domain:0,scholarly_metadata_domain:0,repository_platform:0,other_domain:60,institutional_share:0});
 const changed=clone(pool);changed.judgments[0].grade=changed.judgments[0].grade===0?3:0;
 await assert.rejects(buildReport(manifest,c,{pool:changed,judgments:source}),/pool/);
 const missing=clone(pool);delete missing.rankings_by_provider.tavily[Object.keys(missing.rankings_by_provider.tavily)[0]];
 await assert.rejects(buildReport(manifest,c,{pool:missing,judgments:source}),/pool/);
});
test('budget caps hold across two concurrent runs and retries: each excess run is refused before any fetch',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'d21-caps-')),path=join(dir,'ledger.json');
 const dev=buildRequestPlan(manifest,config),all=buildRequestPlan(manifest,config,{splits:['dev','holdout']});
 const caps={upstream_searches:manifest.budgets.max_upstream_searches,tavily_credits:manifest.budgets.max_tavily_credits,jina_reranks:manifest.budgets.max_jina_reranks,cost_usd:manifest.budgets.max_cost_usd};
 assert.deepEqual(caps,{upstream_searches:100,tavily_credits:30,jina_reranks:30,cost_usd:0},'the owner caps');
 const withinCaps=()=>{const s=JSON.parse(readFileSync(path,'utf8'));for(const k of Object.keys(caps))assert.ok(s.committed[k]<=caps[k],k+' never goes past its cap');return s;};
 try{
  // Run A holds the journal while its first request is in flight; its reservation is already on disk.
  let release,entered;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
  const keys=[];
  const a=spyTransport(async(kind,req,n)=>{keys.push(req.idempotency_key);if(n===1){assert.equal(withinCaps().pending.seq,1);entered();await gate;}return defaultResponse(kind,req);});
  const running=run(dev,a,{journalPath:path});await started;
  // Run B starts concurrently from the same prior snapshot: refused before any fetch.
  const b=spyTransport();
  await assert.rejects(run(all,b,{journalPath:path}),e=>e.code==='journal_locked');
  assert.equal(b.calls.length,0);
  release();const done=await running;
  assert.equal(done.status,'complete');assert.equal(new Set(keys).size,keys.length,'no request was sent twice');
  const after=withinCaps();assert.deepEqual(after.committed,{upstream_searches:30,tavily_credits:15,jina_reranks:15,cost_usd:0});
  // A retry of run A would send charged requests again: refused before any fetch.
  const retry=spyTransport();
  await assert.rejects(run(dev,retry,{journalPath:path,priorUsage:after.committed}),e=>e.code==='journal_replay');
  // Run B again, now alone: 30+60 searches fit, but 15+30 Tavily credits and 15+30 reranks do not.
  await assert.rejects(run(all,b,{journalPath:path,priorUsage:after.committed}),e=>e.code==='budget_refused'&&/tavily_credits/.test(e.message));
  // A stale prior-usage snapshot is refused rather than trusted.
  await assert.rejects(run(all,b,{journalPath:path,priorUsage:{...ZERO}}),e=>e.code==='journal_prior_mismatch');
  assert.equal(retry.calls.length+b.calls.length,0,'no refused run reached a transport');
  assert.deepEqual(withinCaps().committed,after.committed,'refused runs reserved nothing');
  // Past 100 searches: 80 already spent, a 30-search plan is refused before any fetch.
  const p80=join(dir,'ledger-80.json'),c=spyTransport();
  await assert.rejects(run(dev,c,{journalPath:p80,priorUsage:{...ZERO,upstream_searches:80}}),e=>e.code==='budget_refused'&&/upstream_searches/.test(e.message));
  assert.equal(c.calls.length,0);assert.equal(existsSync(p80),false);
  // A request that may have been charged (timed out) is never retried: every later run is refused.
  const pt=join(dir,'ledger-timeout.json'),hung=spyTransport(()=>new Promise(()=>{}));
  const t=await run(dev,hung,{journalPath:pt,requestTimeoutMs:20});
  assert.equal(hung.calls.length,1);assert.equal(t.halt.reason,'request_timeout');
  const committed=JSON.parse(readFileSync(pt,'utf8')).committed,again=spyTransport();
  for(const plan of [dev,all])await assert.rejects(run(plan,again,{journalPath:pt,priorUsage:committed}),e=>e.code==='journal_reconciliation');
  assert.equal(again.calls.length,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('a transport error is charged at its reservation and never retried',async()=>{
 const keys=[];
 const t=spyTransport((kind,req,n)=>{keys.push(req.idempotency_key);if(n===2)throw new Error('connection reset');return defaultResponse(kind,req);});
 const plan=buildRequestPlan(manifest,config),c=await run(plan,t);
 assert.equal(new Set(keys).size,keys.length,'each idempotency key is sent once');
 assert.equal(keys.length,plan.requests.length-1,'only the dependent rerank is skipped');
 assert.deepEqual([c.requests[1].status,c.requests[1].reason,c.requests[1].usage_basis],['error','transport_error','reserved_unmetered']);
 assert.deepEqual(c.requests[1].actual,plan.requests[1].reserve);
});
