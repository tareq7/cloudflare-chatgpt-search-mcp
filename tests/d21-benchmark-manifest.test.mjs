// D21 portable benchmark manifest and strict offline replay ingest
// (scripts/lib/benchmark-manifest.mjs, scripts/lib/replay-ingest.mjs,
// scripts/benchmarks/d21-replay-ingest.mjs). Everything here is offline: fetch
// is stubbed to throw for the whole file and every call is counted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const fetchCalls=[];
globalThis.fetch=async input=>{fetchCalls.push(String(input?.url||input));throw new Error('D21 tests must not perform network requests');};

const {validateManifest,manifestHash,queryHash,checkBudgets,D21_BUDGET_CEILINGS,D21_LANGUAGES,D21_SPLITS,PLAN_STATES}=await import('../scripts/lib/benchmark-manifest.mjs');
const {ingestReplay,toAblationItems,BRAVE_AGGREGATE_FIELDS}=await import('../scripts/lib/replay-ingest.mjs');
const {validatePool,evaluatePool,normalizeQuery}=await import('../scripts/lib/judgments.mjs');
const {offlineEvaluate}=await import('../scripts/benchmarks/ranking-ablation.mjs');

const root=fileURLToPath(new URL('..',import.meta.url));
const MANIFEST_PATH=join(root,'scripts/benchmarks/d21-manifest.json');
const REPLAY_PATH=join(root,'tests/fixtures/d21-replay.synthetic.json');
const json=p=>JSON.parse(readFileSync(p,'utf8'));
const clone=x=>JSON.parse(JSON.stringify(x));
const manifest=json(MANIFEST_PATH),replayFixture=json(REPLAY_PATH);
// Recompute every hash after a deliberate mutation, so a test reaches the rule it targets.
const rehash=m=>{for(const q of m.queries)q.sha256=queryHash(q);m.content_sha256=manifestHash(m);return m;};
const mutateManifest=f=>{const m=clone(manifest);f(m);return rehash(m);};
const mutateReplay=f=>{const r=clone(replayFixture);f(r);return r;};
const sum=(r,key)=>r.records.reduce((s,x)=>s+x.usage[key],0);
// Set a usage total by adjusting the first record that may carry that counter.
const OWNER={upstream_searches:'brave',tavily_credits:'tavily',jina_reranks:'jina',cost_usd:'brave'};
const withTotal=(r,key,total)=>{const rec=r.records.find(x=>x.provider===OWNER[key]);rec.usage[key]+=total-sum(r,key);assert.equal(sum(r,key),total);return r;};

test('the committed D21 manifest is valid: 30 queries, EN/AR/FR x dev/holdout, 5 per cell, verified hashes',()=>{
 const {queries}=validateManifest(manifest);
 assert.equal(manifest.queries.length,30);assert.equal(queries.size,30);
 assert.deepEqual([...D21_LANGUAGES].sort(),['ar','en','fr']);assert.deepEqual([...D21_SPLITS].sort(),['dev','holdout']);
 for(const l of D21_LANGUAGES){
  assert.equal(manifest.queries.filter(q=>q.language===l).length,10,l);
  for(const s of D21_SPLITS)assert.equal(manifest.queries.filter(q=>q.language===l&&q.split===s).length,5,l+' '+s);
 }
 assert.equal(manifest.queries.filter(q=>q.split==='dev').length,15);assert.equal(manifest.queries.filter(q=>q.split==='holdout').length,15);
 for(const q of manifest.queries){assert.match(q.id,/^d21-(en|ar|fr)-(dev|holdout)-\d{2}$/);assert.equal(q.id.split('-')[1],q.language);assert.equal(q.id.split('-')[2],q.split);assert.equal(q.sha256,queryHash(q));}
 assert.equal(manifest.content_sha256,manifestHash(manifest));
 assert.ok(Number.isInteger(manifest.version)&&manifest.version>=1);
 assert.deepEqual(manifest.budgets,{max_upstream_searches:100,max_tavily_credits:30,max_jina_reranks:30,max_cost_usd:0});
 assert.deepEqual(D21_BUDGET_CEILINGS,manifest.budgets);
 assert.deepEqual([...manifest.providers].sort(),['brave','jina','tavily']);
 // Dev and holdout are disjoint by ID and by normalized text.
 const dev=new Set(manifest.queries.filter(q=>q.split==='dev').map(q=>normalizeQuery(q.query)));
 assert.ok(manifest.queries.filter(q=>q.split==='holdout').every(q=>!dev.has(normalizeQuery(q.query))));
});

test('manifest hashes are content hashes: any edit without a re-hash is rejected',()=>{
 const q=clone(manifest);q.queries[0].query+=' extra';assert.throws(()=>validateManifest(q),/hash/);
 const c=clone(manifest);c.budgets.max_tavily_credits=29;assert.throws(()=>validateManifest(c),/content_sha256/);
 const v=clone(manifest);v.version+=1;assert.throws(()=>validateManifest(v),/content_sha256/);
 assert.doesNotThrow(()=>validateManifest(mutateManifest(m=>{m.budgets.max_tavily_credits=29;})),'a lower declared budget is allowed once re-hashed');
});

test('manifest validator rejects wrong counts, language/split imbalance, duplicates and split overlap',()=>{
 const byId=(m,id)=>m.queries.find(q=>q.id===id);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.queries.pop();})),/exactly 30/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.queries.push({...clone(m.queries[0]),id:'d21-en-dev-99',query:'an additional thirty-first query'});})),/exactly 30/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-en-dev-01').split='holdout';})),/balance|imbalance/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-en-dev-01').language='ar';})),/balance|imbalance/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-en-dev-01').language='de';})),/language/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-en-dev-01').split='fresh';})),/split/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-en-dev-02').id='d21-en-dev-01';})),/duplicate query id/);
 // Same split, same normalized text (case and punctuation differ).
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-fr-dev-02').query=byId(m,'d21-fr-dev-01').query.toUpperCase()+' ?';})),/duplicate query/);
 // Across splits: overlap between dev and holdout.
 assert.throws(()=>validateManifest(mutateManifest(m=>{byId(m,'d21-ar-holdout-01').query='  '+byId(m,'d21-ar-dev-01').query+'!';})),/overlap/);
 // IDs must say which language and split they belong to, so a moved query cannot keep its old ID.
 assert.throws(()=>validateManifest(mutateManifest(m=>{const a=byId(m,'d21-en-dev-01'),b=byId(m,'d21-en-holdout-01');[a.split,b.split]=[b.split,a.split];})),/id/);
});

test('manifest validator is strict about keys, providers and declared budgets',()=>{
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.notes='x';})),/unknown key/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.queries[0].tags=['x'];})),/unknown key/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.budgets.max_brave_searches=10;})),/unknown key/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.providers.push('serpapi');})),/provider/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.providers=['brave','brave','jina'];})),/provider/);
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.schema=2;})),/schema/);
 for(const [key,ceiling] of Object.entries(D21_BUDGET_CEILINGS)){
  assert.doesNotThrow(()=>validateManifest(mutateManifest(m=>{m.budgets[key]=ceiling;})),key+' at the ceiling');
  assert.throws(()=>validateManifest(mutateManifest(m=>{m.budgets[key]=ceiling+1;})),/budget/,key+' above the ceiling');
  assert.throws(()=>validateManifest(mutateManifest(m=>{delete m.budgets[key];})),/budget/,key+' missing');
  for(const bad of [String(ceiling),null,-1,Number.NaN,Number.POSITIVE_INFINITY])assert.throws(()=>validateManifest(mutateManifest(m=>{m.budgets[key]=bad;})),/budget/,key+' = '+bad);
 }
 assert.throws(()=>validateManifest(null),/Invalid D21 manifest/);
});

test('replay fixture ingests into a valid judged pool',()=>{
 const pool=ingestReplay(manifest,replayFixture);
 assert.doesNotThrow(()=>validatePool(pool));
 assert.equal(pool.judgment_origin,'synthetic_fixture');
 assert.equal(pool.manifest.content_sha256,manifest.content_sha256);
 assert.ok(pool.queries.every(q=>q.split==='dev'),'holdout queries are not exposed without opt-in');
 assert.equal(pool.queries.length,15);
 assert.deepEqual(pool.usage.totals,{upstream_searches:sum(replayFixture,'upstream_searches'),tavily_credits:sum(replayFixture,'tavily_credits'),jina_reranks:sum(replayFixture,'jina_reranks'),cost_usd:0});
 assert.deepEqual(pool.usage.budgets,manifest.budgets);
 assert.deepEqual(Object.keys(pool.rankings_by_provider).sort(),['jina','tavily']);
 assert.deepEqual(pool.rankings,pool.rankings_by_provider[replayFixture.ranking_provider]);
});

test('each budget at its limit passes and limit+1 fails closed',()=>{
 for(const [key,budget] of [['upstream_searches','max_upstream_searches'],['tavily_credits','max_tavily_credits'],['jina_reranks','max_jina_reranks']]){
  const limit=manifest.budgets[budget];
  assert.equal(ingestReplay(manifest,withTotal(clone(replayFixture),key,limit)).usage.totals[key],limit,key+' at limit');
  assert.throws(()=>ingestReplay(manifest,withTotal(clone(replayFixture),key,limit+1)),/budget/,key+' at limit+1');
 }
 // Cost budget is zero: no paid usage. Any positive cost fails.
 assert.equal(ingestReplay(manifest,withTotal(clone(replayFixture),'cost_usd',0)).usage.totals.cost_usd,0);
 assert.throws(()=>ingestReplay(manifest,withTotal(clone(replayFixture),'cost_usd',0.01)),/budget/);
 // A lower declared budget is enforced too.
 const tight=mutateManifest(m=>{m.budgets.max_upstream_searches=sum(replayFixture,'upstream_searches')-1;});
 assert.throws(()=>ingestReplay(tight,mutateReplay(r=>{r.manifest.content_sha256=tight.content_sha256;})),/budget/);
 // checkBudgets on its own.
 assert.doesNotThrow(()=>checkBudgets({upstream_searches:100,tavily_credits:30,jina_reranks:30,cost_usd:0},manifest.budgets));
 assert.throws(()=>checkBudgets({upstream_searches:100,tavily_credits:30,jina_reranks:31,cost_usd:0},manifest.budgets),/budget/);
 assert.throws(()=>checkBudgets({upstream_searches:100,tavily_credits:30,cost_usd:0},manifest.budgets),/unknown|missing/);
});

test('unknown, missing or unparseable usage and cost fields fail closed (never treated as zero)',()=>{
 const bads=[
  r=>{delete r.records[0].usage;},
  r=>{r.records[0].usage=null;},
  r=>{delete r.records[0].usage.tavily_credits;},
  r=>{delete r.records[0].usage.upstream_searches;},
  r=>{delete r.records[0].usage.jina_reranks;},
  r=>{delete r.records[0].usage.cost_usd;},
  r=>{r.records[0].usage.upstream_searches='1';},
  r=>{r.records[0].usage.upstream_searches=null;},
  r=>{r.records[0].usage.upstream_searches=-1;},
  r=>{r.records[0].usage.upstream_searches=1.5;},
  r=>{r.records[0].usage.upstream_searches=Number.NaN;},
  r=>{r.records[0].usage.cost_usd='0';},
  r=>{r.records[0].usage.cost_usd=null;},
  r=>{r.records[0].usage.cost_usd=-0.5;},
  r=>{r.records[0].usage.credits_remaining=1000;},
  r=>{r.records[0].usage.paygo=false;},
 ];
 for(const [i,m] of bads.entries())assert.throws(()=>ingestReplay(manifest,mutateReplay(m)),/usage|unknown|missing|cost/,'case '+i);
 // Counters are attributed to the provider that spends them.
 assert.throws(()=>ingestReplay(manifest,mutateReplay(r=>{r.records.find(x=>x.provider==='brave').usage.tavily_credits=1;})),/tavily_credits/);
 assert.throws(()=>ingestReplay(manifest,mutateReplay(r=>{r.records.find(x=>x.provider==='tavily').usage.jina_reranks=1;})),/jina_reranks/);
 assert.throws(()=>ingestReplay(manifest,mutateReplay(r=>{r.records.find(x=>x.provider==='jina').usage.upstream_searches=1;})),/upstream_searches/);
});

test('unknown, missing or paid plan state and paygo fail closed',()=>{
 assert.ok(PLAN_STATES.length>0&&!PLAN_STATES.includes('paygo'));
 const bads=[
  r=>{delete r.plans;},
  r=>{r.plans=null;},
  r=>{delete r.plans.tavily;},
  r=>{delete r.plans.brave;},
  r=>{delete r.plans.jina;},
  r=>{delete r.plans.tavily.paygo;},
  r=>{r.plans.tavily.paygo='false';},
  r=>{r.plans.tavily.paygo=null;},
  r=>{r.plans.tavily.paygo=0;},
  r=>{r.plans.tavily.paygo=true;},
  r=>{r.plans.jina.paygo=true;},
  r=>{r.plans.brave.paygo=true;},
  r=>{delete r.plans.brave.plan;},
  r=>{r.plans.brave.plan='enterprise';},
  r=>{r.plans.brave.plan='unknown';},
  r=>{r.plans.brave.plan='';},
  r=>{r.plans.brave.overage='allowed';},
  r=>{r.plans.serpapi={plan:'free',paygo:false};},
 ];
 for(const [i,m] of bads.entries())assert.throws(()=>ingestReplay(manifest,mutateReplay(m)),/plan|paygo|unknown|provider/,'case '+i);
 assert.throws(()=>ingestReplay(manifest,mutateReplay(r=>{r.plans.tavily.paygo=true;})),/pay-as-you-go/);
});

test('Brave records accept aggregate counts only; URLs, titles, snippets and other result text are rejected',()=>{
 const secret='https://secret.example.net/brave-result-page';
 const brave=r=>r.records.find(x=>x.provider==='brave');
 assert.deepEqual([...BRAVE_AGGREGATE_FIELDS].sort(),['distinct_domain_count','result_count']);
 const bads=[
  r=>{brave(r).url=secret;},
  r=>{brave(r).urls=[secret];},
  r=>{brave(r).ranking=[secret];},
  r=>{brave(r).title='Secret result title text';},
  r=>{brave(r).snippet='Secret snippet text';},
  r=>{brave(r).description='Secret description text';},
  r=>{brave(r).extra_snippets=['Secret extra snippet'];},
  r=>{brave(r).results=[{url:secret,title:'Secret result title text',description:'Secret description text'}];},
  r=>{brave(r).aggregate.top_url=secret;},
  r=>{brave(r).aggregate.domains=['secret.example.net'];},
  r=>{brave(r).aggregate.result_count=secret;},
  r=>{brave(r).aggregate.result_count=-1;},
  r=>{delete brave(r).aggregate.result_count;},
  r=>{delete brave(r).aggregate;},
  r=>{brave(r).aggregate.distinct_domain_count=brave(r).aggregate.result_count+1;},
 ];
 for(const [i,m] of bads.entries()){
  let error;try{ingestReplay(manifest,mutateReplay(m));}catch(e){error=e;}
  assert.ok(error,'case '+i+' must be rejected');
  assert.match(error.message,/brave|Brave|aggregate/,'case '+i);
  assert.ok(!error.message.includes(secret)&&!error.message.includes('Secret')&&!error.message.includes('secret.example.net'),'case '+i+': the rejected content is not echoed');
 }
 // A valid pool carries only integer counts for Brave, under fixed keys.
 const pool=ingestReplay(manifest,replayFixture);
 const agg=pool.provider_aggregates.brave;
 assert.ok(Object.keys(agg).length>0);
 for(const [qid,a] of Object.entries(agg)){
  assert.ok(manifest.queries.some(q=>q.id===qid));
  assert.deepEqual(Object.keys(a).sort(),['distinct_domain_count','result_count']);
  assert.ok(Object.values(a).every(Number.isInteger));
 }
 assert.ok(!('brave' in pool.rankings_by_provider));
});

test('Brave result text is never persisted: the CLI writes nothing when a record carries it',()=>{
 const dir=mkdtempSync(join(tmpdir(),'d21-brave-'));
 try{
  const secret='https://secret.example.net/never-persisted',title='Never persisted Brave title';
  const r=mutateReplay(x=>{const b=x.records.find(y=>y.provider==='brave');b.results=[{url:secret,title}];});
  const rp=join(dir,'replay.json'),out=join(dir,'pool.json');writeFileSync(rp,JSON.stringify(r));
  const res=run(['--replay',rp,'--output',out]);
  assert.notEqual(res.status,0);assert.equal(existsSync(out),false);assert.equal(res.stdout,'');
  assert.ok(!res.stderr.includes(secret)&&!res.stderr.includes(title),'stderr does not echo Brave content');
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('records are validated against the manifest: query id, query hash, provider allowlist, duplicates, strict keys',()=>{
 const bads=[
  [r=>{r.records[0].query_id='d21-en-dev-77';},/unknown query/],
  [r=>{r.records[0].query_sha256='0'.repeat(64);},/hash/],
  [r=>{delete r.records[0].query_sha256;},/hash/],
  [r=>{r.records[0].provider='serpapi';},/provider/],
  [r=>{r.records[0].provider='Brave';},/provider/],
  [r=>{r.records.push(clone(r.records[0]));},/duplicate/],
  [r=>{r.records.find(x=>x.provider==='tavily').title='extra';},/unknown key/],
  [r=>{r.records.find(x=>x.provider==='tavily').ranking.push('not a url');},/URL/],
  [r=>{const t=r.records.find(x=>x.provider==='tavily');t.ranking.push(t.ranking[0]);},/duplicate/],
  [r=>{r.records.find(x=>x.provider==='tavily').aggregate={result_count:1,distinct_domain_count:1};},/unknown key/],
  [r=>{r.extra=true;},/unknown key/],
  [r=>{r.manifest.content_sha256='f'.repeat(64);},/manifest/],
  [r=>{r.manifest.version=99;},/manifest/],
  [r=>{r.manifest.benchmark='other';},/manifest/],
  [r=>{r.schema=2;},/schema/],
  [r=>{r.records=[];},/records/],
  [r=>{r.ranking_provider='brave';},/ranking_provider/],
  [r=>{r.assessors[0].email='a@example.org';},/unknown key/],
  [r=>{r.judgments[0].note='x';},/unknown key/],
  [r=>{r.judgments[0].query_id='d21-en-dev-77';},/unknown query/],
  [r=>{r.recorded_at='yesterday';},/recorded_at/],
  [r=>{r.origin='live';},/origin/],
 ];
 for(const [i,[m,re]] of bads.entries())assert.throws(()=>ingestReplay(manifest,mutateReplay(m)),re,'case '+i);
 // A provider that the manifest does not allow is refused even when it is a known provider.
 const noJina=mutateManifest(m=>{m.providers=['brave','tavily'];});
 assert.throws(()=>ingestReplay(noJina,mutateReplay(r=>{r.manifest.content_sha256=noJina.content_sha256;})),/provider/);
 // The manifest itself is validated before any record.
 assert.throws(()=>ingestReplay({...manifest,queries:[]},replayFixture),/Invalid D21 manifest/);
});

test('holdout records are refused unless the holdout split is requested explicitly',()=>{
 const holdout=manifest.queries.find(q=>q.split==='holdout');
 const r=mutateReplay(x=>{const rec=clone(x.records.find(y=>y.provider==='brave'));rec.query_id=holdout.id;rec.query_sha256=holdout.sha256;x.records.push(rec);});
 assert.throws(()=>ingestReplay(manifest,r),/holdout/);
 const pool=ingestReplay(manifest,r,{splits:['dev','holdout']});
 assert.equal(pool.queries.length,30);assert.ok(pool.provider_aggregates.brave[holdout.id]);
 assert.throws(()=>ingestReplay(manifest,r,{splits:['fresh']}),/split/);
});

test('ingest output is compatible with judged-pool scoring and ranking-ablation offline evaluation',async()=>{
 const pool=ingestReplay(manifest,replayFixture);
 const report=await evaluatePool(pool,q=>pool.rankings[q.id]);
 assert.equal(report.human_judged,false);assert.equal(report.judgment_origin,'synthetic_fixture');
 assert.ok(report.counts.scored_queries>=3);assert.ok(report.excluded.every(e=>e.reason==='no_judgments'));
 for(const l of ['en','ar','fr'])assert.ok(report.by_language[l],l);
 const items=toAblationItems(pool);
 assert.ok(items.length===report.counts.scored_queries);
 for(const it of items){assert.ok(it.id&&it.group&&it.grades&&it.rankings);assert.ok(Object.values(it.grades).some(g=>g>0));}
 const variants=Object.keys(pool.rankings_by_provider).map(p=>({id:p,rank:it=>it.rankings[p]}));
 const scored=await offlineEvaluate(items,variants);
 assert.deepEqual(Object.keys(scored).sort(),['jina','tavily']);
 for(const pq of Object.values(scored))for(const it of items){assert.equal(pq[it.id].length,3);assert.ok(pq[it.id].every(x=>x>=0&&x<=1));}
 // Same numbers as the judged-pool path for the ranking provider.
 const byId=Object.fromEntries(report.queries.map(q=>[q.id,q]));
 for(const it of items)assert.ok(Math.abs(scored[replayFixture.ranking_provider][it.id][0]-byId[it.id].ndcg_at_k)<1e-12,it.id);
});

const run=args=>spawnSync(process.execPath,[join(root,'scripts/benchmarks/d21-replay-ingest.mjs'),...args],{encoding:'utf8',timeout:20000,cwd:root});
test('CLI ingests the fixture atomically and its output scores with judged-pool.mjs',()=>{
 const dir=mkdtempSync(join(tmpdir(),'d21-cli-'));
 try{
  const out=join(dir,'pool.json');
  const ok=run(['--replay',REPLAY_PATH,'--output',out]);assert.equal(ok.status,0,ok.stderr);
  const pool=json(out);assert.deepEqual(JSON.parse(ok.stdout),pool);
  assert.equal(pool.replay_sha256,createHash('sha256').update(readFileSync(REPLAY_PATH)).digest('hex'));
  const scored=spawnSync(process.execPath,[join(root,'scripts/benchmarks/judged-pool.mjs'),'--pool',out],{encoding:'utf8',timeout:20000,cwd:root});
  assert.equal(scored.status,0,scored.stderr);assert.equal(JSON.parse(scored.stdout).human_judged,false);
  const check=run(['--check-manifest']);assert.equal(check.status,0,check.stderr);assert.match(check.stdout,/30 queries/);
  // Budget overrun: non-zero exit, nothing written.
  const over=join(dir,'over.json'),op=join(dir,'over-pool.json');writeFileSync(over,JSON.stringify(withTotal(clone(replayFixture),'tavily_credits',31)));
  const bad=run(['--replay',over,'--output',op]);assert.notEqual(bad.status,0);assert.match(bad.stderr,/budget/);assert.equal(existsSync(op),false);
  assert.notEqual(run([]).status,0,'--replay is required');
  assert.notEqual(run(['--replay',REPLAY_PATH,'--unknown']).status,0,'unknown options are refused');
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('D21 queries are disjoint from every committed query set, including the existing holdouts',()=>{
 const texts=(value,out=[])=>{
  if(Array.isArray(value))value.forEach(v=>texts(v,out));
  else if(value&&typeof value==='object'){for(const [k,v] of Object.entries(value)){if(k==='query'&&typeof v==='string')out.push(v);else texts(v,out);}}
  return out;
 };
 const sets=['scripts/benchmarks/source-choice-real/queries.json','scripts/benchmarks/source-choice-real-holdout.json','scripts/benchmarks/source-choice-real-dev.json','scripts/benchmarks/source-choice-fixtures.json','tests/fixtures/relevance-judgments.json','tests/fixtures/query-corpus.json','tests/fixtures/judged-pool.synthetic.json','tests/fixtures/telemetry-replay.json'];
 for(const f of sets){
  const seen=new Set(texts(json(join(root,f))).map(normalizeQuery));
  assert.ok(seen.size>0,f);
  for(const q of manifest.queries)assert.equal(seen.has(normalizeQuery(q.query)),false,q.id+' overlaps '+f);
 }
});

// Pinned at base commit 2c07939674a6874acb1d5917bba6f777df97babe. The reserved holdout
// file is pinned byte for byte; holdout baselines are pinned by the sample they
// were computed on (sample_sha256), which a metric re-baseline does not change.
const HOLDOUT_FILE_SHA256={'scripts/benchmarks/source-choice-real-holdout.json':'e7f0cc5385a2b439dbfc29ded46467dde1816d28e958a4b35d9882d207357c04'};
const HOLDOUT_SAMPLE_SHA256={
 'scripts/benchmarks/beir-holdout-baseline.json':'b21e6d794bfb25ea096d39dbeba2cd703b64aa7815bdd2ac1abd3bb7de09d082',
 'scripts/benchmarks/miracl-holdout-baseline.json':'1dd3ca31c32e41da7d5d34d1d21cf79da5fd38381a75b655a503e61fc91d4f90',
 'scripts/benchmarks/passages-holdout-baseline.json':'aa01a34ba73b1c790eb8e108c60c9ab271b3278f783b8d702429847440f33564',
};
test('existing holdout sets are unchanged',()=>{
 for(const [f,sha] of Object.entries(HOLDOUT_FILE_SHA256))assert.equal(createHash('sha256').update(readFileSync(join(root,f))).digest('hex'),sha,f);
 for(const [f,sha] of Object.entries(HOLDOUT_SAMPLE_SHA256))assert.equal(json(join(root,f)).sample_sha256,sha,f);
});

test('D21 code has no network path, and fetch was never invoked',()=>{
 for(const f of ['scripts/lib/benchmark-manifest.mjs','scripts/lib/replay-ingest.mjs','scripts/benchmarks/d21-replay-ingest.mjs']){
  const src=readFileSync(join(root,f),'utf8');
  assert.doesNotMatch(src,/\bfetch\s*\(|node:(?:https?|net|tls|dgram|dns)\b|\bimport\s*\(/,f);
 }
 assert.match(readFileSync(join(root,'scripts/benchmarks/d21-replay-ingest.mjs'),'utf8'),/globalThis\.fetch=/,'the CLI installs a fetch guard');
 assert.deepEqual(fetchCalls,[]);
});

test('D21: both documented scorers agree at every accepted cutoff',async()=>{
 for(const k of [1,3,10,100]){
  const pool=ingestReplay(manifest,mutateReplay(r=>{r.k=k;}));
  const report=await evaluatePool(pool,q=>pool.rankings[q.id]);
  const scores=await offlineEvaluate(toAblationItems(pool),[{id:'selected',rank:it=>it.rankings[pool.ranking_provider]}]);
  for(const q of report.queries)assert.ok(Math.abs(scores.selected[q.id][0]-q.ndcg_at_k)<1e-12,'k='+k+' '+q.id);
 }
});
test('D21: ingest rejects a missing ranking for a positively judged query',()=>{
 const r=mutateReplay(r=>{r.records=r.records.filter(x=>!(x.provider===r.ranking_provider&&x.query_id==='d21-en-dev-01'));});
 assert.throws(()=>ingestReplay(manifest,r),/Missing ranking/);
});

test('D21: unknown keys cannot leak retained Brave content into validation errors',()=>{
 const secret='https://secret.example.net/result-content';
 for(const edit of [
  r=>{r.records.find(x=>x.provider==='brave')[secret]=true;},
  r=>{r.records.find(x=>x.provider==='brave').aggregate[secret]=true;},
 ]){
  assert.throws(()=>ingestReplay(manifest,mutateReplay(edit)),e=>!e.message.includes(secret)&&/unknown|aggregate/i.test(e.message));
 }
});
test('D21: unverified human provenance is refused regardless of declared replay origin',()=>{
 for(const origin of ['synthetic_fixture','recorded']){
  const r=mutateReplay(r=>{r.origin=origin;r.judgment_origin='independent_human';r.assessors.forEach(a=>{a.kind='human';a.independent=true;});});
  assert.throws(()=>ingestReplay(manifest,r),/provenance|human/i);
 }
});
test('D21: ranked providers must all cover positively judged queries',()=>{
 const r=mutateReplay(r=>{r.records=r.records.filter(x=>!(x.provider==='jina'&&x.query_id==='d21-en-dev-01'));});
 assert.throws(()=>ingestReplay(manifest,r),/Missing ranking/);
});
test('D21: empty rankings represent valid zero-result responses',async()=>{
 const r=mutateReplay(r=>{r.records.find(x=>x.provider==='tavily'&&x.query_id==='d21-en-dev-01').ranking=[];});
 const p=ingestReplay(manifest,r);const report=await evaluatePool(p,q=>p.rankings[q.id]);
 assert.equal(report.queries.find(q=>q.id==='d21-en-dev-01').ndcg_at_k,0);
});
test('D21: query versions bind to the approved query set even after rehashing',()=>{
 assert.throws(()=>validateManifest(mutateManifest(m=>{m.queries[0].query+=' genuinely different content';})),/version|approved query/i);
});
test('D21: judgments require valid canonical HTTP URLs, not object keys or prose',()=>{
 for(const value of ['__proto__','the relevant page','https://USER:PASS@example.org/x','https://example.org']){
  const r=mutateReplay(r=>{r.judgments[0].document=value;});
  assert.throws(()=>ingestReplay(manifest,r),/URL/);
 }
});
test('D21: CLI cannot overwrite either input through a direct or aliased output path',()=>{
 const dir=mkdtempSync(join(tmpdir(),'d21-input-'));
 try{
  const rp=join(dir,'replay.json'),mp=join(dir,'manifest.json');
  const raw=JSON.stringify(replayFixture),mraw=JSON.stringify(manifest);
  writeFileSync(rp,raw);writeFileSync(mp,mraw);
  for(const op of [rp,mp,join(dir,'.','replay.json')]){
   const res=run(['--replay',rp,'--manifest',mp,'--output',op]);
   assert.notEqual(res.status,0);assert.equal(readFileSync(rp,'utf8'),raw);assert.equal(readFileSync(mp,'utf8'),mraw);
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
