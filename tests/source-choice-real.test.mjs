// The real source-choice set (scripts/benchmarks/source-choice-real/): the
// committed fixtures follow the labeling and split rules, the development split
// passes its baseline, and the holdout is refused unless asked for explicitly.
// Offline: nothing here downloads or searches.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,writeFileSync,copyFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {runSourceChoice,validateFixtures,evaluateSourceChoice} from '../scripts/benchmarks/source-choice.mjs';
import {writeFileAtomic,writeFilesAtomic} from '../scripts/lib/atomic-write.mjs';
import {DEV_PATH,HOLDOUT_PATH,PROVENANCE_PATH,MAX_CANDIDATES,MAX_SNIPPET_WORDS,MAX_SNIPPET_CHARS,TARGET_PER_SPLIT,splitOf,buildCases,readSearches} from '../scripts/benchmarks/source-choice-real/build-fixtures.mjs';
import {parseSuffixList,registrableDomain} from '../scripts/benchmarks/source-choice-real/psl.mjs';
import {sampleEntities,CLASSES,sha256,POOL_PATH,readPool} from '../scripts/benchmarks/source-choice-real/sample-entities.mjs';
import {rankingView} from '../scripts/benchmarks/source-choice-real/ranking-view.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const json=path=>JSON.parse(readFileSync(path,'utf8'));
const DEV_BASELINE=new URL('../scripts/benchmarks/source-choice-real-dev-baseline.json',import.meta.url);
const dev=json(DEV_PATH),holdout=json(HOLDOUT_PATH),provenance=json(PROVENANCE_PATH);
const entities=json(new URL('../scripts/benchmarks/source-choice-real/entities.json',import.meta.url));
const perLanguage=cases=>Object.fromEntries(['en','ar','fr'].map(l=>[l,cases.filter(c=>c.language===l).length]));

test('real source choice: the development split passes its committed baseline',async()=>{
 const {report,comparison}=await runSourceChoice({check:true,fixturesPath:DEV_PATH,baselinePath:DEV_BASELINE});
 assert.equal(report.split,'real-dev');
 assert.equal(report.case_count,dev.cases.length);
 assert.deepEqual(Object.fromEntries(['en','ar','fr'].map(l=>[l,report.metrics[l].cases])),perLanguage(dev.cases));
 assert.deepEqual(comparison.regressions,[],JSON.stringify(comparison.regressions));
 const baseline=json(DEV_BASELINE);
 assert.equal(baseline.split,'real-dev');
 assert.equal(baseline.sample_sha256,createHash('sha256').update(readFileSync(DEV_PATH)).digest('hex'));
 // Intervals resample organisations, not cases.
 assert.equal(report.bootstrap_unit,'entity (qid)');
 assert.ok(comparison.rows.every(r=>r.clusters===new Set(dev.cases.filter(c=>r.group==='all'||c.language===r.group).map(c=>c.qid)).size),'baseline comparison is clustered by QID');
});

test('generated artifacts are replaced atomically',()=>{
 const dir=mkdtempSync(join(tmpdir(),'atomic-'));
 const a=join(dir,'a.json'),b=join(dir,'b.json');
 writeFileSync(a,'old a');writeFileSync(b,'old b');
 writeFilesAtomic([[a,'new a'],[pathToFileURL(b),'new b']]);
 assert.equal(readFileSync(a,'utf8'),'new a');assert.equal(readFileSync(b,'utf8'),'new b');
 // A write that fails part-way replaces nothing and leaves no temporary file.
 assert.throws(()=>writeFilesAtomic([[a,'newer a'],[join(dir,'missing','c.json'),'c']]));
 assert.equal(readFileSync(a,'utf8'),'new a');
 writeFileAtomic(a,'single');assert.equal(readFileSync(a,'utf8'),'single');
 assert.deepEqual(readdirSync(dir).sort(),['a.json','b.json']);
});

test('real source choice: the holdout is refused without --holdout and has no baseline',async()=>{
 await assert.rejects(runSourceChoice({fixturesPath:HOLDOUT_PATH}),/reserved/);
 await assert.rejects(runSourceChoice({check:true,fixturesPath:HOLDOUT_PATH,baselinePath:DEV_BASELINE}),/reserved/);
 await assert.rejects(rankingView(holdout),/reserved/);
 // The evaluator refuses it too, so no caller can score it by accident.
 await assert.rejects(evaluateSourceChoice(holdout,{fixturesSha256:'s'}),/reserved/);
 assert.ok(holdout.reserved&&!dev.reserved);
 assert.ok(!existsSync(new URL('../scripts/benchmarks/source-choice-real-holdout-baseline.json',import.meta.url)));
});

test('real source choice: the CLI takes fixture and baseline paths',()=>{
 const run=args=>spawnSync(process.execPath,['scripts/benchmarks/source-choice.mjs',...args],{cwd:root,encoding:'utf8'});
 const ok=run(['--fixtures','scripts/benchmarks/source-choice-real-dev.json','--baseline','scripts/benchmarks/source-choice-real-dev-baseline.json','--check']);
 assert.equal(ok.status,0,ok.stderr);
 assert.match(ok.stdout,new RegExp('^all \\('+dev.cases.length+' cases\\)','m'));
 assert.doesNotMatch(ok.stdout,/REGRESSION/);
 const refused=run(['--fixtures','scripts/benchmarks/source-choice-real-holdout.json']);
 assert.notEqual(refused.status,0);assert.match(refused.stderr,/reserved/);
 const missing=run(['--baseline']);
 assert.notEqual(missing.status,0);assert.match(missing.stderr,/--baseline requires a path/);
});

test('real source choice: both splits are valid, disjoint by entity and follow the SHA-256-of-QID split rule',()=>{
 for(const [file,split] of [[dev,'dev'],[holdout,'holdout']]){
  validateFixtures(file);
  assert.equal(file.split,'real-'+split);
  for(const c of file.cases)assert.equal(splitOf(c.qid),split,c.id);
  for(const [language,n] of Object.entries(perLanguage(file.cases))){
   assert.ok(n>=TARGET_PER_SPLIT,language+' '+split+' has '+n+' cases');
   assert.equal(n,provenance.counts[language][split]);
  }
 }
 const devIds=new Set(dev.cases.map(c=>c.id)),devQids=new Set(dev.cases.map(c=>c.qid));
 assert.deepEqual(holdout.cases.filter(c=>devIds.has(c.id)),[]);
 // No organisation appears in both splits, whatever the language.
 assert.deepEqual(holdout.cases.filter(c=>devQids.has(c.qid)).map(c=>c.id),[]);
 assert.throws(()=>splitOf('Q1-en'),/needs a QID/);
 // Excluded cases are counted, not silently dropped.
 const excluded=new Set(provenance.excluded.map(x=>x.id));
 assert.equal(dev.cases.length+holdout.cases.length+excluded.size,provenance.counts.all.searched);
 for(const c of [...dev.cases,...holdout.cases])assert.ok(!excluded.has(c.id),c.id);
});

test('real source choice: candidates are capped and labels follow the registrable-domain rule',()=>{
 const byQid=new Map(entities.entities.map(e=>[e.qid,e]));
 const domainOf=url=>provenance.host_registrable_domains[new URL(url).hostname.toLowerCase()];
 for(const c of [...dev.cases,...holdout.cases]){
  assert.ok(c.candidates.length>=2&&c.candidates.length<=MAX_CANDIDATES,c.id);
  const entity=byQid.get(c.qid);
  const official=new Set(entity.p856.map(domainOf));
  assert.deepEqual([...official].sort(),entity.registrable_domains,c.id);
  for(const r of c.candidates){
   for(const text of [r.content,r.title])assert.ok(text.split(/\s+/).filter(Boolean).length<=MAX_SNIPPET_WORDS&&[...text].length<=MAX_SNIPPET_CHARS,c.id+' '+r.url);
   assert.ok(domainOf(r.url),'no recorded registrable domain for '+r.url);
   assert.equal(r.label,official.has(domainOf(r.url))?'primary':'secondary',c.id+' '+r.url);
  }
  assert.ok(c.candidates.some(r=>r.label==='primary'),c.id);
 }
});

test('registrable domains follow the Public Suffix List, wildcards and exceptions included',()=>{
 const list=parseSuffixList('// comment\ncom\nuk\nco.uk\n*.ck\n!www.ck\n');
 assert.equal(registrableDomain('a.b.example.com',list),'example.com');
 assert.equal(registrableDomain('www.bbc.co.uk',list),'bbc.co.uk');
 assert.equal(registrableDomain('co.uk',list),null);
 assert.equal(registrableDomain('x.a.b.ck',list),'a.b.ck');
 assert.equal(registrableDomain('b.ck',list),null);
 assert.equal(registrableDomain('www.ck',list),'www.ck');
 assert.equal(registrableDomain('foo.unlisted',list),'foo.unlisted');
 assert.equal(registrableDomain('192.0.2.1',list),null);
});

test('entity sampling applies the eligibility rules and orders by SHA-256 of the QID',()=>{
 const [a,b]=CLASSES.map(c=>c.id);
 const item=(qid,site,en,fr=en+' fr')=>({item:{value:'http://www.wikidata.org/entity/'+qid},site:{value:site},en:{value:en},ar:{value:en+' ar'},fr:{value:fr}});
 const pool={
  [a]:[item('Q1','https://one.example/','One'),item('Q2','https://two.example/deep/page','Two'),
   item('Q3','https://a.shared.example/','Three'),item('Q4','https://b.shared.example/fr/','Four'),
   item('Q5','https://five.example/','Five'),item('Q6','https://six.example/','Six','Même'),item('Q7','https://seven.example/','Seven','même')],
  [b]:[item('Q5','https://five.example/','Five')]
 };
 const languages=[{item:{value:'http://www.wikidata.org/entity/Q1'},lang:{value:'http://www.wikidata.org/entity/Q13955'}}];
 const {samples,counts}=sampleEntities(pool,languages,parseSuffixList('example\n'));
 assert.deepEqual(samples.en.map(s=>s.qid),['Q1','Q5'].sort((x,y)=>sha256(x).localeCompare(sha256(y))));
 assert.deepEqual(samples.ar.map(s=>s.qid),['Q1']);
 assert.deepEqual(samples.fr,[]);
 assert.equal(counts[a].site_not_at_root,1);
 assert.equal(counts[a].shared_registrable_domain,2);
 assert.equal(counts[a].ambiguous_label,2);
 assert.equal(counts[b].duplicate_of_earlier_class,1);
 assert.equal(sampleEntities(pool,languages,parseSuffixList('example\n'),{perClass:1}).samples.en[0].qid,samples.en[0].qid);
});

test('the ranking view covers every development case and keeps every candidate',async()=>{
 const view=await rankingView(dev);
 assert.equal(view.groups.all.cases,dev.cases.length);
 for(const m of Object.values(view.groups)){
  for(const x of [m.mrr_search_order,m.mrr_merge_evidence])assert.ok(x>0&&x<=1);
  assert.ok(m.ci95[0]<=m.change&&m.change<=m.ci95[1]);
 }
});

test('CI checks the real development split',()=>{
 const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 assert.match(ci,/source-choice\.mjs --fixtures scripts\/benchmarks\/source-choice-real-dev\.json --baseline scripts\/benchmarks\/source-choice-real-dev-baseline\.json --check/);
 assert.doesNotMatch(ci,/source-choice-real-holdout/);
});

// ---- review fixes ----
test('a non-default fixture set must name its baseline, and a holdout never gets one',async()=>{
 await assert.rejects(runSourceChoice({fixturesPath:DEV_PATH,writeBaseline:true}),/needs --baseline/);
 await assert.rejects(runSourceChoice({fixturesPath:DEV_PATH,check:true}),/needs --baseline/);
 await assert.rejects(runSourceChoice({fixturesPath:HOLDOUT_PATH,holdout:true,writeBaseline:true,baselinePath:join(tmpdir(),'never.json')}),/never gets a baseline/);
 // A custom baseline path is written and then passes its own check.
 const dir=mkdtempSync(join(tmpdir(),'scr-')),fixtures=join(dir,'dev.json'),baseline=join(dir,'baseline.json');
 copyFileSync(DEV_PATH,fixtures);
 await runSourceChoice({fixturesPath:fixtures,baselinePath:baseline,writeBaseline:true});
 const {comparison}=await runSourceChoice({fixturesPath:fixtures,baselinePath:baseline,check:true});
 assert.deepEqual(comparison.regressions,[]);
 const cli=spawnSync(process.execPath,['scripts/benchmarks/source-choice.mjs','--fixtures','scripts/benchmarks/source-choice-real-dev.json','--write-baseline'],{cwd:root,encoding:'utf8'});
 assert.notEqual(cli.status,0);assert.match(cli.stderr,/needs --baseline/);
});

test('the committed Wikidata response is the one entities.json was sampled from',()=>{
 const pool=readPool(POOL_PATH);
 assert.equal(sha256(JSON.stringify(pool.pool)),entities.pool_sha256);
 assert.equal(sha256(JSON.stringify(pool.languages)),entities.languages_sha256);
 assert.equal(pool.retrieved,entities.retrieved);
});

test('buildCases: deduplicates URLs, caps text, excludes short and primary-less lists',()=>{
 const suffixList=parseSuffixList('org\ncom\n');
 const entitiesIn={entities:[{qid:'Q1',p856:['https://www.official.org/']}]};
 const queriesIn={queries:['a','b','c'].map(x=>({id:'Q1-'+x,qid:'Q1',language:'en',class:'test',query:'q '+x}))};
 const long=Array.from({length:40},(_,i)=>'w'+i).join(' ');
 const records=new Map([
  ['Q1-a',{results:[{url:'https://news.com/1',title:long,snippet:long},{url:'https://news.com/1',title:'dup',snippet:'dup'},{url:'https://docs.official.org/x',title:'Official',snippet:'text'}]}],
  ['Q1-b',{results:[{url:'https://www.official.org/',title:'Only',snippet:'one'}]}],
  ['Q1-c',{results:[{url:'https://a.com/',title:'A',snippet:'a'},{url:'https://b.com/',title:'B',snippet:'b'}]}]
 ]);
 const {included,excluded}=buildCases({entities:entitiesIn,queries:queriesIn,records,suffixList});
 assert.equal(included.length,1);
 assert.deepEqual(included[0].candidates.map(c=>[c.url,c.label]),[['https://news.com/1','secondary'],['https://docs.official.org/x','primary']]);
 for(const k of ['title','content'])assert.equal(included[0].candidates[0][k].split(' ').length,MAX_SNIPPET_WORDS);
 assert.deepEqual(excluded.map(x=>[x.id,x.reason]),[['Q1-b','fewer_than_two_results'],['Q1-c','no_primary_result']]);
 assert.throws(()=>buildCases({entities:entitiesIn,queries:queriesIn,records:new Map([['Q9-en',{results:[]}]]),suffixList}),/not in queries\.json/);
});

test('readSearches refuses a case recorded twice and malformed files',()=>{
 const dir=mkdtempSync(join(tmpdir(),'searches-'));
 const file=(name,results)=>writeFileSync(join(dir,name),JSON.stringify({search_date:'2026-12-06',source:'test',results}));
 file('a.json',{'Q1-en':[]});
 assert.equal(readSearches(pathToFileURL(dir+'/')).records.size,1);
 file('b.json',{'Q1-en':[]});
 assert.throws(()=>readSearches(pathToFileURL(dir+'/')),/recorded twice/);
 const bad=mkdtempSync(join(tmpdir(),'searches-'));writeFileSync(join(bad,'x.json'),JSON.stringify({results:{}}));
 assert.throws(()=>readSearches(pathToFileURL(bad+'/')),/needs search_date/);
});

test('registrable domains of recorded hosts match independent Public Suffix List rules',()=>{
 // Relevant lines of the public suffix list, written out here rather than taken from the build.
 const list=parseSuffixList('com\nfr\ngouv.fr\nsa\ncom.sa\ngov.sa\nedu.sa\nkr\nac.kr\ndz\nedu.dz\nat\nac.at\n');
 const expected={'assets.kuehne-nagel.com':'kuehne-nagel.com','dev.data.gouv.fr':'data.gouv.fr','cma.gov.sa':'cma.gov.sa','admissions.kfupm.edu.sa':'kfupm.edu.sa','anb.com.sa':'anb.com.sa','admission.snu.ac.kr':'snu.ac.kr','fac.umc.edu.dz':'umc.edu.dz','aufnahmeverfahren.univie.ac.at':'univie.ac.at'};
 for(const [host,domain] of Object.entries(expected)){
  assert.equal(registrableDomain(host,list),domain,host);
  assert.equal(provenance.host_registrable_domains[host],domain,'recorded '+host);
 }
});

test('the ranking view reports how often mergeEvidence changes the first result',async()=>{
 const view=await rankingView(dev);
 assert.equal(view.groups.all.cases_with_first_result_changed,view.rows.filter(r=>r.first_result_changed).length);
 assert.ok(view.groups.all.cases_with_first_result_changed>0);
});
