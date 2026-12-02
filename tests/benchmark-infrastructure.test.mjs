import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,existsSync,mkdirSync,copyFileSync,symlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validatePool,evaluatePool,splitContamination,normalizeQuery,qrels,scoreJudged} from '../scripts/lib/judgments.mjs';
import {replay,validateFixture,assertNoRawEvidence,stableJson,sha256} from '../scripts/lib/replay.mjs';

const read=p=>JSON.parse(readFileSync(new URL(p,import.meta.url),'utf8'));
const pool=read('./fixtures/judged-pool.synthetic.json');
const clone=x=>JSON.parse(JSON.stringify(x));
const byId=r=>q=>r[q.id];

test('synthetic pool is never reported as human-judged',async()=>{
 const report=await evaluatePool(pool,byId(pool.rankings));
 assert.equal(report.judgment_origin,'synthetic_fixture');assert.equal(report.human_judged,false);
 assert.match(report.notes[0],/NOT independent human judgments/);
});
test('independent_human pools reject automated, self-declared or non-human assessors',()=>{
 const human=clone(pool);human.judgment_origin='independent_human';
 assert.throws(()=>validatePool(human),/independent_human pools accept only/);
 for(const a of [{id:'llm-judge',kind:'human',independent:true},{id:'search-mcp',kind:'human',independent:true},{id:'annotator-1',kind:'model',independent:true},{id:'annotator-1',kind:'human',independent:false}]){
  const p=clone(human);p.assessors=[a];p.judgments=p.judgments.map(j=>({...j,assessor:a.id}));
  const seen=new Set();p.judgments=p.judgments.filter(j=>{const k=j.query_id+j.document;if(seen.has(k))return false;seen.add(k);return true;});
  assert.throws(()=>validatePool(p),/independent_human pools accept only/,JSON.stringify(a));
 }
 const ok=clone(human);ok.assessors=[{id:'annotator-1',kind:'human',independent:true},{id:'annotator-2',kind:'human',independent:true}];
 ok.judgments=ok.judgments.map(j=>({...j,assessor:j.assessor==='fixture-assessor-a'?'annotator-1':'annotator-2'}));
 assert.doesNotThrow(()=>validatePool(ok));
});
test('labels are never defaulted: unknown assessors, grades, queries and missing origins fail',()=>{
 const mutate=f=>{const p=clone(pool);f(p);return p;};
 assert.throws(()=>validatePool(mutate(p=>{p.judgments[0].assessor='ghost';})),/undeclared assessor/);
 assert.throws(()=>validatePool(mutate(p=>{p.judgments[0].grade=4;})),/0\.\.3/);
 assert.throws(()=>validatePool(mutate(p=>{p.judgments[0].grade=undefined;})),/0\.\.3/);
 assert.throws(()=>validatePool(mutate(p=>{p.judgments[0].query_id='nope';})),/unknown query/);
 assert.throws(()=>validatePool(mutate(p=>{delete p.judgment_origin;})),/judgment_origin/);
 assert.throws(()=>validatePool(mutate(p=>{p.limitations=[];})),/limitations/);
 assert.throws(()=>validatePool(mutate(p=>{delete p.license;})),/license/);
 assert.throws(()=>validatePool(mutate(p=>{p.queries[0].split='train';})),/split/);
 assert.throws(()=>validatePool(mutate(p=>{p.judgments.push({...p.judgments[0]});})),/duplicate judgment/);
});
test('unjudged documents are reported separately and never counted as judged',async()=>{
 const report=await evaluatePool(pool,byId(pool.rankings));
 assert.equal(report.counts.unjudged_documents_in_top_k,2);assert.equal(report.counts.judged_documents_in_top_k,5);
 const dev=report.queries.find(q=>q.id==='fr-dev-1');
 assert.equal(dev.judged,2);assert.equal(dev.unjudged_in_top_k,1);assert.equal(dev.judged_coverage,2/3);
 assert.ok(dev.condensed_ndcg_at_k>=dev.ndcg_at_k,'condensed drops unjudged instead of scoring them');
 const allUnjudged=scoreJudged(['https://x.example.org/u1','https://x.example.org/u2'],{'https://a.example.org/g':3},3);
 assert.equal(allUnjudged.judged,0);assert.equal(allUnjudged.judged_coverage,0);assert.equal(allUnjudged.ndcg_at_k,0);assert.equal(allUnjudged.condensed_ndcg_at_k,0);
});
test('queries without a judged relevant document are excluded and listed, not scored',async()=>{
 const report=await evaluatePool(pool,byId(pool.rankings));
 assert.deepEqual(report.excluded,[{id:'fr-fresh-2',split:'fresh',reason:'no_relevant_judgment'}]);
 assert.equal(report.counts.scored_queries,3);assert.ok(!report.queries.some(q=>q.id==='fr-fresh-2'));
 const p=clone(pool);p.queries.push({id:'fr-fresh-3',split:'fresh',language:'fr',query:'nouvelle requête sans jugement'});
 const r2=await evaluatePool(p,q=>p.rankings[q.id]||[]);
 assert.ok(r2.excluded.some(e=>e.id==='fr-fresh-3'&&e.reason==='no_judgments'));
});
test('assessor disagreement is reported with lower-median aggregation, never hidden',()=>{
 const {byQuery,agreement}=qrels(validatePool(pool));
 assert.equal(byQuery.get('fr-dev-1')['https://a.example.org/fr-dev-1/good'],2,'lower median of [2,3]');
 assert.equal(agreement.multiply_judged_pairs,1);assert.equal(agreement.disagreement_pairs,1);assert.equal(agreement.exact_agreement_rate,0);
});
test('split contamination by normalized query text fails evaluation',async()=>{
 assert.equal(normalizeQuery('  Congé   PARENTAL, durée ! '),'congé parental durée');
 assert.equal(normalizeQuery('ｃｏｎｇé'),'congé','NFKC folds full-width forms');
 const p=clone(pool);p.queries.push({id:'fr-dev-dup',split:'dev',language:'fr',query:'Congé parental — durée?'});
 const findings=splitContamination(p.queries);
 assert.equal(findings.length,1);assert.deepEqual(findings[0].splits,['dev','fresh']);
 await assert.rejects(evaluatePool(p,q=>p.rankings[q.id]||[]),/Split contamination/);
 const sameSplit=clone(pool);sameSplit.queries.push({id:'fr-fresh-dup',split:'fresh',language:'fr',query:'congé parental durée'});
 assert.equal(splitContamination(sameSplit.queries).length,0,'duplicates within one split are not cross-split leakage');
 const otherLang=clone(pool);otherLang.queries.push({id:'en-x',split:'dev',language:'en',query:'congé parental durée'});
 assert.equal(splitContamination(otherLang.queries).length,0);
});
test('split filter scores only the requested split',async()=>{
 const r=await evaluatePool(pool,byId(pool.rankings),{splits:['fresh']});
 assert.deepEqual(Object.keys(r.by_split),['fresh']);assert.ok(r.queries.every(q=>q.split==='fresh'));
});

const replayFixture=read('./fixtures/telemetry-replay.json');
const expected=read('./fixtures/telemetry-replay.expected.json');
test('replay is deterministic, network-free and matches the pinned expected report',()=>{
 const old=globalThis.fetch;globalThis.fetch=()=>{throw new Error('Unexpected network');};
 try{
  const a=replay(replayFixture),b=replay(clone(replayFixture));
  assert.equal(stableJson(a),stableJson(b));
  assert.equal(sha256(stableJson(a)),expected.report_sha256);
  assert.equal(a.traffic,'synthetic');assert.equal(a.events,replayFixture.events.length);
  assertNoRawEvidence(a,replayFixture);
  assert.ok(!stableJson(a).includes('example.org'),'no hosts or URLs in replay output');
 }finally{globalThis.fetch=old;}
});
test('replay counts every event once, and classifies outcomes and extraction as recorded',()=>{
 const r=replay(replayFixture);
 assert.equal(r.tools.reduce((s,t)=>s+t.calls,0),replayFixture.events.length);
 for(const t of r.tools){
  assert.equal(Object.values(t.outcomes).reduce((a,b)=>a+b,0),t.calls);
  assert.equal(Object.values(t.latency_histogram).reduce((a,b)=>a+b,0),t.calls);
 }
 const web=r.tools.find(t=>t.tool==='web_search');assert.equal(web.latency.overflow,1);assert.equal(web.latency.p99_le_ms,null);
 const fetch=r.tools.find(t=>t.tool==='fetch_page');assert.equal(fetch.outcomes.unclassified_error,1);assert.equal(fetch.outcomes.invalid_request,1);
 assert.ok(!r.extraction.some(x=>x.tool==='fetch_page'&&x.pages>1&&x.outcome==='fetch_failed'));
 assert.equal(r.extraction.reduce((s,x)=>s+(x.tool==='fetch_page'?x.pages:0),0),8,'invalid request is not an extraction attempt');
 const jinaFr=r.quality.find(q=>q.provider==='jina'&&q.language==='fr');assert.equal(jinaFr.samples,3,'cache hit excluded; direct + aggregate counted');
});
test('replay pins quota, origin-refusal, PDF and deadline-marker outcomes without counting the url-less marker',()=>{
 const r=replay(replayFixture),tool=n=>r.tools.find(t=>t.tool===n),ext=(t,o)=>r.extraction.find(x=>x.tool===t&&x.outcome===o)?.pages||0;
 assert.equal(tool('tavily_search').outcomes.auth_or_quota,1,'TAVILY_HTTP_432');assert.equal(tool('tavily_extract').outcomes.auth_or_quota,1,'TAVILY_HTTP_433');
 assert.equal(tool('fetch_page').outcomes.upstream_error,5,'SOURCE_ACCESS_RESTRICTED (status 403) stays upstream_error: 3 earlier failures + it + PDF_NO_TEXT_LAYER');
 assert.equal(tool('fetch_page').outcomes.auth_or_quota,0);
 assert.equal(ext('tavily_extract','provider_failed'),0,'a whole-call failure is not attributed to pages');
 assert.equal(ext('batch_read','timeout'),0,'the url-less deadline marker is not a timeout page');
 assert.equal(r.extraction.filter(x=>x.tool==='batch_read').reduce((s,x)=>s+x.pages,0),6,'3 earlier pages + 1 success + 2 url-bearing page errors; the marker is excluded');
 assert.equal(ext('batch_read','blocked_or_redirect'),1);assert.equal(ext('batch_read','too_large'),1);
 assert.equal(tool('batch_read').outcomes.partial,2,'the marker still makes the call partial');
 assert.equal(ext('fetch_page','blocked_or_redirect'),1);assert.equal(ext('fetch_page','no_readable_text'),2);
});
test('replay fixtures must be license-safe and record elapsed time instead of reading a clock',()=>{
 const bad=[f=>{f.license='proprietary';},f=>{delete f.license;},f=>{f.origin='production_capture';},f=>{f.origin='public_licensed';},f=>{f.clock='yesterday';},f=>{delete f.events[0].elapsed_ms;},f=>{f.events[0].error={code:'X'};},f=>{f.events=[];}];
 for(const m of bad){const f=clone(replayFixture);m(f);assert.throws(()=>validateFixture(f),/Invalid replay fixture/);}
 const pub=clone(replayFixture);pub.origin='public_licensed';pub.source='https://example.org/dataset';pub.attribution='Example contributors';assert.doesNotThrow(()=>validateFixture(pub));
});
test('replay privacy guard detects raw evidence leakage',()=>{
 assert.throws(()=>assertNoRawEvidence({leak:'Synthetic content alpha'},replayFixture),/raw fixture evidence/);
});

const root=fileURLToPath(new URL('..',import.meta.url));
const run=(script,args)=>spawnSync(process.execPath,[join(root,script),...args],{encoding:'utf8',timeout:20000,cwd:root});
test('replay CLI --check passes on pinned fixture and fails on drift',()=>{
 const ok=run('scripts/benchmarks/telemetry-replay.mjs',['--check']);assert.equal(ok.status,0,ok.stderr);
 const dir=mkdtempSync(join(tmpdir(),'replay-'));
 try{
  const f=clone(replayFixture);f.events[0].elapsed_ms=99999;const fp=join(dir,'f.json');writeFileSync(fp,JSON.stringify(f));
  const ep=join(dir,'e.json');writeFileSync(ep,JSON.stringify({...expected,fixture_sha256:sha256(JSON.stringify(f))}));
  const drift=run('scripts/benchmarks/telemetry-replay.mjs',['--fixture',fp,'--expected',ep,'--check']);
  assert.notEqual(drift.status,0);assert.match(drift.stderr,/drift/);assert.equal(drift.stdout,'');
  const noExpected=run('scripts/benchmarks/telemetry-replay.mjs',['--fixture',fp,'--check']);assert.notEqual(noExpected.status,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('judged-pool CLI refuses non-human pools under --require-human and missing rankings',()=>{
 const p=join(root,'tests/fixtures/judged-pool.synthetic.json');
 const ok=run('scripts/benchmarks/judged-pool.mjs',['--pool',p]);assert.equal(ok.status,0,ok.stderr);assert.equal(JSON.parse(ok.stdout).human_judged,false);
 const human=run('scripts/benchmarks/judged-pool.mjs',['--pool',p,'--require-human']);assert.notEqual(human.status,0);assert.match(human.stderr,/not independent_human/);
 const dir=mkdtempSync(join(tmpdir(),'pool-'));
 try{
  const rp=join(dir,'r.json');writeFileSync(rp,JSON.stringify({'fr-dev-1':[]}));
  const missing=run('scripts/benchmarks/judged-pool.mjs',['--pool',p,'--rankings',rp]);assert.notEqual(missing.status,0);assert.match(missing.stderr,/Missing ranking/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('fresh MIRACL split selection is disjoint from dev/holdout and never tops up from reserved rows',()=>{
 const py=spawnSync('python3',['-c',`
import sys,json,hashlib;sys.path.insert(0,'scripts/benchmarks');import miracl as m
lang='fr'
rows=[('q%d'%i,'requête %d'%i,[],{}) for i in range(200)]
order=sorted(rows,key=lambda r:m.order_key(lang,r[0]))
reserved=order[:m.RESERVED]
# inject a contaminated duplicate of a reserved query's text outside the reserved range
dup=(order[m.RESERVED][0],reserved[3][1].upper()+' !',[],{})
rows2=[dup if r[0]==dup[0] else r for r in rows]
chosen,audit=m.fresh_select(rows2,lang,30)
ids={r[0] for r in chosen}
out={'disjoint':not(ids & {r[0] for r in reserved}),'dropped':audit['dropped_contaminated'],'selected':len(chosen),'excluded_dup':dup[0] not in ids,
 'dev_unchanged':[r[0] for r in order[:70]]==[r[0] for r in sorted(rows,key=lambda r:hashlib.sha256(("search-mcp-miracl-v1:"+lang+":"+r[0]).encode()).digest())][:70]}
try: m.fresh_select(rows,lang,61); out['insufficient']='accepted'
except ValueError as e: out['insufficient']=str(e)
try: m.fresh_select(rows[:100],lang,1); out['short_reserved']='accepted'
except ValueError as e: out['short_reserved']=str(e)
print(json.dumps(out))`],{cwd:root,encoding:'utf8',timeout:20000});
 if(py.error?.code==='ENOENT')return test.skip?.('python3 unavailable');
 assert.equal(py.status,0,py.stderr);
 const r=JSON.parse(py.stdout);
 assert.equal(r.disjoint,true);assert.equal(r.selected,30);assert.equal(r.dropped,1);assert.equal(r.excluded_dup,true);assert.equal(r.dev_unchanged,true);
 assert.match(r.insufficient,/refusing to reuse dev\/holdout/);assert.match(r.short_reserved,/Reserved dev\/holdout positions incomplete/);
});
test('fresh MIRACL ranking requires reserved samples and rejects contamination',()=>{
 const dir=mkdtempSync(join(tmpdir(),'fresh-'));
 try{
  const doc=(i,g)=>({id:'d'+i,text:'passage '+i,grade:g});
  const q=(id,query)=>({id,language:'fr',query,documents:Array.from({length:16},(_,i)=>doc(i,i===2?1:0))});
  const fresh={dataset:'fixture',split:'fresh',languages:['fr'],per_language:2,queries:[q('fr:f1','nouvelle question un'),q('fr:f2','nouvelle question deux')]};
  const dev={queries:[q('fr:d1','Nouvelle question DEUX?')]},holdout={queries:[q('fr:h1','autre')]};
  const w=(n,v)=>{const p=join(dir,n);writeFileSync(p,JSON.stringify(v));return p;};
  const fp=w('fresh.json',fresh),dp=w('dev.json',dev),hp=w('hold.json',holdout),out=join(dir,'out.json');
  const script='scripts/benchmarks/miracl-ranking.mjs';
  const noReserved=run(script,[fp,out]);assert.notEqual(noReserved.status,0);assert.match(noReserved.stderr,/requires --reserved/);
  const leaked=run(script,[fp,out,'--reserved',dp,'--reserved',hp]);assert.notEqual(leaked.status,0);assert.match(leaked.stderr,/contamination/);
  dev.queries[0].query='sans rapport';w('dev.json',dev);
  // Synthetic reserved files are disjoint but are not the pinned samples, so the run is refused before any ranking.
  const unpinned=run(script,[fp,out,'--reserved',dp,'--reserved',hp]);
  assert.notEqual(unpinned.status,0);assert.match(unpinned.stderr,/must include both pinned samples/);assert.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('fresh MIRACL ranking succeeds against real pinned hashes of isolated temporary fixtures',()=>{
 // The pins are the same sidecar JSON files the script reads beside itself. They are written into an isolated
 // temporary copy of the script tree from the real SHA-256 of temporary license-safe fixtures: no production pin,
 // hash constant or verification switch is overridden, and the repository's own pins are untouched.
 const dir=mkdtempSync(join(tmpdir(),'fresh-pinned-'));
 try{
  const bench=join(dir,'scripts','benchmarks');mkdirSync(bench,{recursive:true});
  copyFileSync(join(root,'scripts/benchmarks/miracl-ranking.mjs'),join(bench,'miracl-ranking.mjs'));
  symlinkSync(join(root,'scripts/lib'),join(dir,'scripts','lib'),'dir');symlinkSync(join(root,'src'),join(dir,'src'),'dir');
  // Synthetic placeholder text (CC0-1.0, authored for this test). Grades are arbitrary scaffolding for the sample format,
  // not relevance judgments; assertions below are about hashes and structure only.
  const doc=(i,g)=>({id:'d'+i,text:'synthetic passage '+i,grade:g});
  const q=(id,query)=>({id,language:'fr',query,documents:Array.from({length:16},(_,i)=>doc(i,i===2?1:0))});
  const fresh={dataset:'fixture',split:'fresh',languages:['fr'],per_language:2,queries:[q('fr:f1','nouvelle question un'),q('fr:f2','nouvelle question deux')]};
  const dev={queries:[q('fr:d1','premier sujet synthétique')]},holdout={queries:[q('fr:h1','second sujet synthétique')]};
  const w=(n,v)=>{const p=join(dir,n);writeFileSync(p,JSON.stringify(v));return p;};
  const digest=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
  const fp=w('fresh.json',fresh),dp=w('dev.json',dev),hp=w('hold.json',holdout),out=join(dir,'out.json');
  const devSha=digest(dp),holdSha=digest(hp);
  writeFileSync(join(bench,'miracl-baseline.json'),JSON.stringify({sample_sha256:devSha}));
  writeFileSync(join(bench,'miracl-holdout-baseline.json'),JSON.stringify({sample_sha256:holdSha}));
  const script=join(dir,'scripts/benchmarks/miracl-ranking.mjs');
  const exec=args=>spawnSync(process.execPath,[script,...args],{encoding:'utf8',timeout:20000,cwd:dir});
  const ok=exec([fp,out,'--reserved',dp,'--reserved',hp]);
  assert.equal(ok.status,0,ok.stderr);
  const rep=JSON.parse(readFileSync(out,'utf8'));
  assert.equal(rep.split,'fresh');assert.equal(rep.query_count,2);assert.equal(rep.reserved_samples_checked,2);
  assert.deepEqual(rep.reserved_sample_sha256,[devSha,holdSha].sort());
  assert.equal(rep.sample_sha256,digest(fp));
  assert.match(rep.low_sample_warning,/not statistically reliable/);
  // Negative control: the pin is real. Changing a reserved file after pinning (still disjoint) is refused before ranking.
  rmSync(out);dev.queries[0].query='sujet modifié après épinglage';w('dev.json',dev);
  const mismatch=exec([fp,out,'--reserved',dp,'--reserved',hp]);
  assert.notEqual(mismatch.status,0);assert.match(mismatch.stderr,/must include both pinned samples/);assert.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
 assert.equal(existsSync(dir),false);
});
test('assertFreshDisjoint demands both reserved samples and rejects ID or normalized-text overlap',async()=>{
 const {assertFreshDisjoint}=await import('../scripts/lib/judgments.mjs');
 const fresh={split:'fresh',queries:[{id:'fr:1',language:'fr',query:'Impôt sur le revenu'},{id:'fr:2',language:'fr',query:'TVA intracommunautaire'}]};
 const dev={queries:[{id:'fr:9',language:'fr',query:'autre'}]},hold={queries:[{id:'fr:8',language:'fr',query:'encore autre'}]};
 assert.deepEqual(assertFreshDisjoint(fresh,[dev,hold]),{reserved_samples_checked:2,reserved_queries:2});
 assert.throws(()=>assertFreshDisjoint(fresh,[dev]),/both the development and holdout/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,{queries:[]}]),/no queries/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,{split:'fresh',queries:hold.queries}]),/development or holdout/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,{queries:[{id:'fr:2',language:'fr',query:'x'}]}]),/contamination.*fr:2/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,{queries:[{id:'fr:77',language:'fr',query:'  impôt SUR le revenu.'}]}]),/contamination.*fr:1/);
 assert.throws(()=>assertFreshDisjoint({...fresh,split:'dev'},[dev,hold]),/Not a fresh split/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,dev]),/distinct development and holdout/);
 assert.throws(()=>assertFreshDisjoint(fresh,[dev,{queries:[...hold.queries,dev.queries[0]]}]),/distinct development and holdout/);
});
test('committed fixtures keep the French fresh split isolated from every development fixture and the replay input',()=>{
 const texts=(value,out=[])=>{
  if(Array.isArray(value))value.forEach(v=>texts(v,out));
  else if(value&&typeof value==='object'){for(const [k,v] of Object.entries(value)){if((k==='query'||k==='queries')&&typeof v==='string')out.push(v);else if(k==='queries'&&Array.isArray(v)&&v.every(x=>typeof x==='string'))out.push(...v);else texts(v,out);}}
  return out;
 };
 const key=q=>normalizeQuery(q);
 const fresh=pool.queries.filter(q=>q.split==='fresh'&&q.language==='fr');
 assert.ok(fresh.length>=2,'the committed pool carries French fresh queries');
 const development=new Map([['relevance-judgments',texts(read('./fixtures/relevance-judgments.json'))],['query-corpus',texts(read('./fixtures/query-corpus.json'))],['telemetry-replay',texts(replayFixture)],['pool dev/holdout',pool.queries.filter(q=>q.split!=='fresh').map(q=>q.query)]]);
 for(const [name,list] of development){
  const seen=new Set(list.map(key));
  for(const q of fresh)assert.equal(seen.has(key(q.query)),false,q.id+' leaks into '+name);
 }
 // The guard itself detects an injected overlap, including casing/spacing variants.
 const poisoned=new Set([...development.get('relevance-judgments'),'  Statut   AUTO-entrepreneur plafond '].map(key));
 assert.equal(poisoned.has(key(fresh.find(q=>q.id==='fr-fresh-1').query)),true);
});
