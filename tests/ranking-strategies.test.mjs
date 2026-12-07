// D03/D07 benchmark-only ranking strategies and their offline comparison
// (scripts/benchmarks/ranking-strategies.mjs, strategy-comparison.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,mkdirSync,symlinkSync,linkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mergeEvidence,canonicalSource} from '../src/providers/aggregate.js';
import {seededRandom} from '../scripts/lib/paired-stats.mjs';
import {fuse,rrfScore,rrfOrder,preserveOrder,pureRrf,lexicalTieBreak,tieBlocks,queryIntents,authorityPrior,authorityIntent,rerankPool,baselineOrder,strategiesFrom,RRF_K} from '../scripts/benchmarks/ranking-strategies.mjs';
import {loadDevJson,loadRegistration,evaluatePool,simulatedSecondList,equivalenceItems,inputEquivalent,committedInputVsCurrent,runComparison,comparisonMarkdown,validationAvailability,validateOutputPaths,REGISTRATION_PATH,
 CONSUMED_SAMPLES,CONFIRMATION_SET,CONFIRMATION_LEDGER,confirmationRefusal,claimConfirmationSet,runConfirmation,independentPool,evaluateGates} from '../scripts/benchmarks/strategy-comparison.mjs';

const row=(host,i,title='',content='')=>({url:'https://'+host+'.example.org/doc/'+i,title,content});
const list=(provider,query,rows)=>({provider,query,results:rows});
const u=(host,i)=>canonicalSource('https://'+host+'.example.org/doc/'+i);

test('RRF sums 1/(k+rank+1) over provider lists and orders by it',()=>{
 const q='alpha beta';
 const groups=[list('one',q,[row('a',0),row('b',0),row('c',0)]),list('two',q,[row('c',0),row('a',0)])];
 const byUrl=new Map(fuse(groups).entries.map(e=>[e.url,e]));
 assert.equal(rrfScore(byUrl.get(u('a',0))),1/61+1/62);
 assert.equal(rrfScore(byUrl.get(u('c',0))),1/63+1/61);
 assert.equal(rrfScore(byUrl.get(u('b',0))),1/62);
 assert.deepEqual(pureRrf({query:q,groups}),[u('a',0),u('c',0),u('b',0)]);
 assert.equal(RRF_K,60);
});

test('RRF ties fall back to the best single-list rank, then the round-robin order',()=>{
 const q='x';
 // d is second in both lists (2/62); a and b are first in one list each and tie at 1/61.
 const groups=[list('one',q,[row('a',0),row('d',0)]),list('two',q,[row('b',0),row('d',0)])];
 assert.deepEqual(pureRrf({query:q,groups}),[u('d',0),u('a',0),u('b',0)]);
});

test('preserve and RRF keep a single provider list exactly as returned',()=>{
 const q='health statistics report';
 const rows=Array.from({length:16},(_,i)=>row('h'+i,i,i===15?'health statistics report':'',i===15?'health statistics report':'other'));
 const item={query:q,groups:[list('only',q,rows)]},input=rows.map(r=>canonicalSource(r.url));
 assert.deepEqual(preserveOrder(item),input);
 assert.deepEqual(pureRrf(item),input);
 assert.deepEqual(lexicalTieBreak(item,{eps:0}),input);
 assert.deepEqual(lexicalTieBreak(item,{eps:0.005}),input);
 // The production order does reorder this list: lexical overlap lifts the last row.
 assert.notDeepEqual(baselineOrder(item),input);
});

test('preserve interleaves provider lists round-robin and keeps the first occurrence',()=>{
 const q='x';
 const groups=[list('one',q,[row('a',0),row('b',0)]),list('two',q,[row('c',0),row('a',0),row('d',0)])];
 assert.deepEqual(preserveOrder({query:q,groups}),[u('a',0),u('c',0),u('b',0),u('d',0)]);
});

test('the lexical tie-break only reorders candidates whose fused scores tie',()=>{
 const q='durable objects storage';
 // a and b tie exactly (rank 0 in one list each); b matches the query, a does not.
 const tied=[list('one',q,[row('a',0,'cloud pricing','unrelated'),row('z',0)]),list('two',q,[row('b',0,'durable objects storage','durable objects storage'),row('y',0)])];
 assert.deepEqual(pureRrf({query:q,groups:tied}).slice(0,2),[u('a',0),u('b',0)]);
 assert.deepEqual(lexicalTieBreak({query:q,groups:tied},{eps:0}).slice(0,2),[u('b',0),u('a',0)]);
 // Not tied: a strong lexical match one position lower never moves up.
 const strict=[list('one',q,[row('a',0,'cloud pricing','unrelated'),row('b',0,'durable objects storage','durable objects storage')])];
 assert.deepEqual(lexicalTieBreak({query:q,groups:strict},{eps:0.005}),[u('a',0),u('b',0)]);
});

test('tie-break output differs from RRF only inside tie blocks (seeded random multi-provider lists)',()=>{
 const random=seededRandom('tiebreak-property');
 const words=['alpha','beta','gamma','delta','epsilon','zeta'];
 for(let n=0;n<200;n++){
  const q=words.slice(0,2+Math.floor(random()*4)).join(' ');
  const groups=['p1','p2','p3'].map(p=>list(p,q,Array.from({length:3+Math.floor(random()*10)},()=>{const i=Math.floor(random()*14);return row('h'+i,i,words.filter(()=>random()<0.4).join(' '),words.filter(()=>random()<0.4).join(' '));})));
  const item={query:q,groups};
  for(const eps of [0,0.005]){
   const ordered=rrfOrder(fuse(groups).entries),blocks=tieBlocks(ordered,e=>rrfScore(e),eps),out=lexicalTieBreak(item,{eps});
   let at=0;
   for(const b of blocks){
    const expected=new Set(b.members.map(e=>e.url)),got=out.slice(at,at+b.members.length);
    assert.deepEqual(new Set(got),expected,'a candidate left its tie block');
    for(const e of b.members)assert.ok(b.head-rrfScore(e)<=(eps>0?eps*b.head:1e-12)+1e-15);
    at+=b.members.length;
   }
   assert.equal(at,out.length);
  }
 }
});

test('query intent rules cover English, French and Arabic and use no entity names',()=>{
 assert.deepEqual(queryIntents('Bank of Canada inflation rate'),['statistics']);
 assert.deepEqual(queryIntents('calendrier de vaccination santé publique'),['health']);
 assert.deepEqual(queryIntents('وزارة الصحة اللقاحات'),['health']);
 assert.deepEqual(queryIntents('معدل التضخم السنوي'),['statistics']);
 assert.deepEqual(queryIntents('Cloudflare Workers API docs'),['software_docs']);
 assert.deepEqual(queryIntents('IANA reserved domains'),[]);
 assert.equal(authorityPrior(['statistics'],'https://www.statcan.gc.ca/en/start'),1);
 assert.equal(authorityPrior(['statistics'],'https://example.com/inflation'),0);
 assert.equal(authorityPrior(['health'],'https://www.harvard.edu/x'),0.5);
 assert.equal(authorityPrior(['software_docs'],'https://docs.python.org/3/'),1);
 // Benchmark URLs never earn a prior, whatever the query.
 assert.equal(authorityPrior(['statistics','health','legal','standards','scholarly','software_docs'],'https://benchmark.example.org/beir/scifact/1'),0);
});

test('authority priors move a candidate up by at most ceil(M*prior)-1 places',()=>{
 const q='national inflation statistics';
 const rows=[...Array.from({length:6},(_,i)=>row('n'+i,i)),{url:'https://www.stats.gov/cpi',title:'',content:''}];
 const item={query:q,groups:[list('only',q,rows)]};
 const gov=canonicalSource('https://www.stats.gov/cpi');
 assert.equal(authorityIntent(item,{maxShift:1}).indexOf(gov),6,'M=1: a full prior ties with the candidate above and keeps its place');
 assert.equal(authorityIntent(item,{maxShift:3}).indexOf(gov),4);
 const noIntent={query:'gecf annual report',groups:item.groups};
 assert.deepEqual(authorityIntent(noIntent,{maxShift:3}),pureRrf(noIntent));
});

test('rerank pool reorders only pool members and keeps the rest in RRF order',()=>{
 const q='durable objects storage';
 const rows=[row('a',0,'x','unrelated'),row('b',0,'y','unrelated'),row('c',0,'durable objects storage','durable objects storage'),row('d',0,'durable objects storage','durable objects storage'),row('e',0)];
 const item={query:q,groups:[list('only',q,rows)]};
 assert.deepEqual(rerankPool(item,{policy:'global',size:3}),[u('c',0),u('a',0),u('b',0),u('d',0),u('e',0)]);
 const two={query:q,groups:[list('one',q,rows.slice(0,3)),list('two',q,[rows[4],rows[3]])]};
 const pooled=rerankPool(two,{policy:'per_provider',size:1});
 assert.deepEqual(new Set(pooled.slice(0,2)),new Set([u('a',0),u('e',0)]));
 assert.throws(()=>rerankPool(item,{policy:'other'}),/Unknown pool policy/);
});

test('the baseline is the read-only production order and leaves its input unchanged',()=>{
 const q='durable objects storage';
 const groups=[list('one',q,[row('a',0,'x','unrelated'),row('c',0,'durable objects storage','durable objects storage')]),list('two',q,[row('b',0)])];
 const before=JSON.stringify(groups);
 assert.deepEqual(baselineOrder({query:q,groups}),mergeEvidence(groups,3,3,1500).map(r=>r.url));
 assert.equal(JSON.stringify(groups),before);
});

test('every registered strategy builds, and unknown families are refused',()=>{
 const reg=loadRegistration().data,strategies=strategiesFrom(reg.strategies);
 assert.deepEqual(strategies.map(s=>s.id),reg.strategies.map(s=>s.id));
 assert.equal(strategies[0].id,'baseline');
 assert.throws(()=>strategiesFrom([{id:'cap',family:'cap',params:{}}]),/Unknown strategy family/);
});

test('evaluation runs without network: a strategy that calls fetch fails the run',async()=>{
 const realFetch=globalThis.fetch;
 const item={id:'q',query:'x',groups:[list('one','x',[row('a',0),row('b',0)])],grades:{[u('a',0)]:1}};
 const calls={id:'net',rank:async()=>{await fetch('https://api.example.com/search');return [u('a',0),u('b',0)];}};
 await assert.rejects(evaluatePool([item],[{id:'baseline',rank:baselineOrder},calls]),/Offline benchmark tried to reach the network/);
 assert.equal(globalThis.fetch,realFetch,'fetch is restored');
 await assert.rejects(evaluatePool([item],[{id:'baseline',rank:baselineOrder},{id:'drop',rank:()=>[u('a',0)]}]),/different candidate set/);
});

test('holdout and reserved data are refused; the registration lists dev data only',()=>{
 for(const p of ['scripts/benchmarks/source-choice-real-holdout.json','scripts/benchmarks/beir-holdout-baseline.json','scripts/benchmarks/miracl-holdout-baseline.json'])assert.throws(()=>loadDevJson(p),/Refusing/);
 const reg=loadRegistration().data;
 for(const p of reg.pools)assert.doesNotMatch(p.path,/holdout|fresh/i,p.id);
 for(const r of committedInputVsCurrent())assert.ok(['BEIR dev','MIRACL dev'].includes(r.benchmark));
});

test('the simulated second provider list is seeded and deterministic',()=>{
 const rows=Array.from({length:8},(_,i)=>row('s'+i,i));
 const a=simulatedSecondList(rows,{seed:1,id:'c',sd:2,drop:0.25}),b=simulatedSecondList(rows,{seed:1,id:'c',sd:2,drop:0.25}),c=simulatedSecondList(rows,{seed:2,id:'c',sd:2,drop:0.25});
 assert.deepEqual(a,b);
 assert.notDeepEqual(a.map(r=>r.url),c.map(r=>r.url));
 assert.ok(a.every(r=>rows.includes(r)));
});

test('only strategies that keep single lists unchanged inherit the committed BEIR/MIRACL input-order results',async()=>{
 const reg=loadRegistration().data,strategies=strategiesFrom(reg.strategies),realDev=loadDevJson(reg.pools[0].path).data;
 const items=equivalenceItems(realDev.cases.map(c=>({query:c.query,groups:[list('search',c.query,c.candidates)]})));
 const verdict=Object.fromEntries(await Promise.all(strategies.map(async s=>[s.id,await inputEquivalent(s,items)])));
 for(const id of ['preserve','rrf:k=60','tiebreak:eps=0','tiebreak:eps=0.005','authority:M=1','authority:M=3'])assert.equal(verdict[id],true,id);
 for(const id of ['baseline','pool:global-N=3','pool:global-N=5','pool:per-provider-n=2','pool:per-provider-n=3'])assert.equal(verdict[id],false,id);
});

test('the comparison is deterministic, matches its registration and cannot promote on proxy labels',async()=>{
 const a=await runComparison(),b=await runComparison();
 assert.deepEqual(a,b);
 assert.equal(a.registration_sha256,createHash('sha256').update(readFileSync(new URL('../'+REGISTRATION_PATH,import.meta.url))).digest('hex'));
 assert.equal(a.decision.promotion,false);
 for(const g of Object.values(a.gates))assert.equal(g.G7.pass,false);
 assert.ok(a.parity_cases>0);
 // Results committed with the report were produced from this registration.
 const committed=JSON.parse(readFileSync(new URL('../scripts/benchmarks/d03-d07-results.json',import.meta.url),'utf8'));
 assert.deepEqual(committed,JSON.parse(JSON.stringify(a)));
 assert.equal(readFileSync(new URL('../docs/d03-d07-results.md',import.meta.url),'utf8'),comparisonMarkdown(a));
});

test('comparison refuses duplicate candidates even with an equal union',async()=>{
 const item={id:'q',grades:{a:1},groups:[]};
 await assert.rejects(evaluatePool([item],[{id:'baseline',rank:()=>['a','b']},{id:'duplicate',rank:()=>['a','a']}]),/different candidate set/);
});
test('slash aliases share a candidate and the production citation identity',async()=>{
 const groups=[list('z','alpha beta',[{url:'https://example.org/doc/',title:'Same title'}]),list('a','alpha beta',[{url:'https://example.org/doc',title:'Same title'}])];
 const item={id:'alias',query:'alpha beta',groups,grades:{'https://example.org/doc':1}};
 assert.deepEqual(preserveOrder(item),baselineOrder(item));
 await evaluatePool([item],[{id:'baseline',rank:baselineOrder},{id:'rrf',rank:pureRrf}]);
});
const repoFile=rel=>fileURLToPath(new URL('../'+rel,import.meta.url));
const withTemp=async fn=>{const dir=mkdtempSync(join(tmpdir(),'d03-d07-'));try{return await fn(dir);}finally{rmSync(dir,{recursive:true,force:true});}};
test('consumed holdouts are refused as confirmation, by hash and by declared split',()=>{
 // Committed baselines of consumed holdouts, refused through their declared sample hash.
 for(const [rel,why] of [['scripts/benchmarks/beir-holdout-baseline.json',/consumed sample b21e6d79.*PR #84/],['scripts/benchmarks/miracl-holdout-baseline.json',/consumed sample 1dd3ca31.*PR #84/],['scripts/benchmarks/passages-holdout-baseline.json',/consumed sample aa01a34b.*PR #92/]]){
  const bytes=readFileSync(repoFile(rel));
  assert.match(confirmationRefusal(bytes,JSON.parse(bytes)),why,rel);
  const g8=validationAvailability({path:rel});
  assert.equal(g8.available,false,rel);assert.match(g8.detail,/Refused as confirmation/);
 }
 // The consumed samples themselves (not committed) are refused by the hash of their bytes.
 for(const h of Object.keys(CONSUMED_SAMPLES)){const data={sample_sha256:h};assert.match(confirmationRefusal(Buffer.from('{}'),data),/consumed sample/);}
 assert.deepEqual(Object.keys(CONSUMED_SAMPLES).sort(),['0931a5ebd538e3c145d4bca271af2497e32c5a0ee97e66eaa1f6bd8288694030','1dd3ca31c32e41da7d5d34d1d21cf79da5fd38381a75b655a503e61fc91d4f90','aa01a34ba73b1c790eb8e108c60c9ab271b3278f783b8d702429847440f33564','b21e6d794bfb25ea096d39dbeba2cd703b64aa7815bdd2ac1abd3bb7de09d082']);
 // Regenerated samples with new bytes are still refused by the split they declare.
 const fresh=data=>confirmationRefusal(Buffer.from(JSON.stringify(data)),data);
 assert.match(fresh({benchmark:'beir-fixed-candidates',split:'holdout'}),/BEIR holdout/);
 assert.match(fresh({benchmark:'scifact-passages',split:'holdout'}),/SciFact passage holdout/);
 assert.match(fresh({dataset:'mteb/MIRACLReranking',sample_method:'70 per language; offset 70 for disjoint holdout'}),/MIRACL holdout/);
 assert.match(fresh({dataset:'mteb/MIRACLReranking',split:'fresh',languages:['ar','en','fr']}),/MIRACL fresh split with French/);
 assert.match(fresh({benchmark:'source-choice',split:'real-dev'}),/development/);
 // Development data and any unpinned set are refused too.
 assert.match(confirmationRefusal(readFileSync(repoFile('scripts/benchmarks/source-choice-real-dev.json')),{}),/development sample/);
 assert.match(fresh({benchmark:'source-choice',split:'real-holdout',reserved:'x'}),/not the pinned confirmation set/);
 // The pinned set is the only one accepted, and the comparison still never loads it as a pool.
 const bytes=readFileSync(repoFile(CONFIRMATION_SET.path));
 assert.equal(confirmationRefusal(bytes,JSON.parse(bytes)),null);
 assert.throws(()=>loadDevJson(CONFIRMATION_SET.path),/Refusing/);
});
test('the confirmation set is scored at most once and only for the chosen strategy',async()=>withTemp(async dir=>{
 const ledgerPath=join(dir,'ledger.json');
 assert.equal(validationAvailability({ledgerPath}).available,false,'a missing ledger fails closed');
 writeFileSync(ledgerPath,readFileSync(repoFile(CONFIRMATION_LEDGER)));
 assert.equal(validationAvailability({ledgerPath}).available,true);
 await assert.rejects(runConfirmation('rrf:k=60',{comparison:{decision:{promotion:false}},ledgerPath}),/not the strategy chosen/);
 assert.deepEqual(JSON.parse(readFileSync(ledgerPath,'utf8')).uses,[],'a refused confirmation records no use');
 claimConfirmationSet({strategy:'rrf:k=60'},{ledgerPath});
 assert.equal(JSON.parse(readFileSync(ledgerPath,'utf8')).uses[0].sha256,CONFIRMATION_SET.sha256);
 const g8=validationAvailability({ledgerPath});
 assert.equal(g8.available,false);assert.match(g8.detail,/already scored once/);
 assert.throws(()=>claimConfirmationSet({strategy:'rrf:k=60'},{ledgerPath}),/already scored once/);
 // The committed ledger records no use.
 assert.deepEqual(JSON.parse(readFileSync(repoFile(CONFIRMATION_LEDGER),'utf8')).uses,[]);
}));
const fakeSummary=gain=>{const c={mean:gain,ci95:[gain/2,gain*2],regression:false},row={ndcg_at_10:{vs_baseline:c},mrr_at_10:{vs_baseline:c},recall_at_3:{vs_baseline:c}};return {s:{all:row,en:row,ar:row,fr:row}};};
test('a registered, verified independent pool can pass G7; proxy pools cannot',()=>withTemp(dir=>{
 const q=(id,split)=>({id,query:'inflation statistics '+id,language:'en',split});
 const pool={schema:1,name:'independent',license:'CC0',judgment_origin:'independent_human',limitations:['test'],k:10,
  assessors:[{id:'alice',kind:'human',independent:true}],queries:[q('d1','dev'),q('h1','holdout')],
  judgments:[{query_id:'d1',document:'https://a.example.org/x',assessor:'alice',grade:2},{query_id:'h1',document:'https://a.example.org/y',assessor:'alice',grade:2}],
  rankings_by_provider:{tavily:{d1:['https://b.example.org/x','https://a.example.org/x'],h1:['https://a.example.org/y']},exa:{d1:['https://a.example.org/x']}}};
 const path=join(dir,'pool.json'),bytes=JSON.stringify(pool);writeFileSync(path,bytes);
 const spec={id:'independent-dev',path,independent_judgments:true,real_provider_candidates:true,sha256:createHash('sha256').update(bytes).digest('hex')};
 const built=independentPool(spec);
 assert.equal(built.independent_judgments_verified,true);
 assert.deepEqual(built.items.map(it=>it.id),['d1'],'holdout queries are not scored');
 assert.throws(()=>independentPool({...spec,sha256:'0'.repeat(64)}),/registered SHA-256/);
 assert.throws(()=>independentPool({...spec,real_provider_candidates:false}),/must declare/);
 const synthetic={...pool,judgment_origin:'synthetic_fixture'},sBytes=JSON.stringify(synthetic);writeFileSync(path,sBytes);
 assert.throws(()=>independentPool({...spec,sha256:createHash('sha256').update(sBytes).digest('hex')}),/judgment_origin/);
 // G7 reads the verified pool's own summary.
 const registration={pools:[{id:'independent-dev',independent_judgments:true,real_provider_candidates:true}]};
 const ctx=verified=>({pools:[{id:'source-choice-real-dev',summary:fakeSummary(0.05)},{id:'independent-dev',...(verified?{independent_judgments_verified:true}:{}),summary:fakeSummary(0.05)}],
  beirStyle:{s:{evaluable:true,regressions:[]}},probes:{s:{p1:true,p2:true,p3:true}},registration,validation:{available:true,detail:''}});
 const gates=evaluateGates('s',ctx(true));
 assert.equal(gates.G7.pass,true,gates.G7.detail);
 assert.ok(Object.values(gates).every(g=>g.pass));
 assert.equal(evaluateGates('s',ctx(false)).G7.pass,false,'an unverified pool cannot pass G7');
}));
test('loaded benchmark inputs cannot be output destinations',()=>withTemp(dir=>{
 loadRegistration();validationAvailability();
 for(const rel of [REGISTRATION_PATH,CONFIRMATION_SET.path,CONFIRMATION_LEDGER])assert.throws(()=>validateOutputPaths([repoFile(rel)]),/aliases/,rel);
 // Through a symlink or a hard link to an input, or the same file twice.
 symlinkSync(repoFile(REGISTRATION_PATH),join(dir,'link.json'));
 assert.throws(()=>validateOutputPaths([join(dir,'link.json')]),/aliases/);
 let hard=true;
 try{linkSync(repoFile(REGISTRATION_PATH),join(dir,'hard.json'));}catch(e){if(e.code!=='EXDEV')throw e;hard=false;}
 if(hard)assert.throws(()=>validateOutputPaths([join(dir,'hard.json')]),/aliases/);
 assert.throws(()=>validateOutputPaths([join(dir,'out.json'),join(dir,'out.json')]),/aliases/);
 mkdirSync(join(dir,'out.md'));
 assert.throws(()=>validateOutputPaths([join(dir,'out.json'),join(dir,'out.md')]),/regular file/);
 validateOutputPaths([join(dir,'out.json'),join(dir,'report.md')]);
}));
