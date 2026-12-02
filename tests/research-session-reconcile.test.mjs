import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initialState,nextAction,evidenceGaps,stopCriteria,initializeResearch,ResearchSessions} from '../src/research/session.js';

// Reconciliation of PR66 (06b19e3) into the v1.13 bundle. Every opt-in behavior
// here sits behind stop_when_sufficient / batch_reads; default sessions are
// asserted unchanged.
function storage(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(query,...args){
  if(query.startsWith('CREATE TABLE')){db.exec(query);return {toArray:()=>[]};}
  const rows=db.prepare(query).all(...args);return {toArray:()=>rows,one:()=>rows[0]};
 }};
 const value={sql,db,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
 initializeResearch(sql);return value;
}
const verified=(domain,excerpt,extra={})=>({url:'https://'+domain+'/'+Math.random().toString(36).slice(2),domain,checked:true,verified_domain:domain,verification:{minimum_matching_terms:1,extraction_sha256:domain+excerpt,source_flags:[],passages:[{matched_terms:2,untrusted_excerpt:excerpt}]},...extra});
const run=(s,methods)=>s.planned_queries.filter(x=>methods.includes(x.method)).map(x=>({...x,checked_sources_at_search:0,results:3}));
const FR_ANGLE=[{query:'latence de stockage',language:'fr'}];

function objectiveState(objective,{optIn=true}={}){
 const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,...(optIn?{stop_when_sufficient:true}:{}),angles:FR_ANGLE,objectives:[objective]},0);
 s.searched=run(s,['original','caller_supplied_angle','counter_evidence']);
 s.sources=[verified('fr-one.example','storage latency la latence de stockage mesurée',{verification_query:'latence de stockage'}),verified('fr-two.example','storage latency latence du stockage',{verification_query:'latence de stockage'}),verified('critic.example','storage latency limites',{found_by:'counter_evidence',verification_query:'latence de stockage'})];
 return s;
}
const objectiveEntry=(s,objective,extra={})=>({query:s.query+' '+objective,language:s.language,method:'caller_objective',objective,reason:'uncovered_objective',checked_sources_at_search:3,results:2,...extra});

// --- (a) Objective relaxation is deterministic, conservative and recorded ---
test('a relaxed objective records which terms were relaxed and on what basis; the advisory names it',()=>{
 const objective='fiabilité durabilité',s=objectiveState(objective);
 s.searched.push(objectiveEntry(s,objective));
 const o=evidenceGaps(s).objectives[0];
 assert.equal(o.blocking,false);
 assert.deepEqual(o.relaxation.terms,o.missing_terms);assert.ok(o.relaxation.terms.length>0);
 assert.equal(o.relaxation.basis,'objective_search_succeeded');
 assert.equal('relaxation_withheld' in o,false);
 assert.ok(stopCriteria(s).advisories.some(a=>a.includes('"'+objective+'"')&&a.includes('objective_search_succeeded')));
 // Deterministic: the same state always yields the same record.
 assert.deepEqual(evidenceGaps(structuredClone(s)).objectives,evidenceGaps(s).objectives);
});

test('a failed objective search is never silently dropped: it stays blocking and the reason is recorded',()=>{
 const objective='fiabilité durabilité';
 for(const failure of [{partial:true,error:{code:'UPSTREAM_HTTP',message:'x'}},{partial:true,errors:[{provider:'jina',code:'TIMEOUT'}]}]){
  const s=objectiveState(objective);s.searched.push(objectiveEntry(s,objective,failure));
  const o=evidenceGaps(s).objectives[0];
  assert.equal(o.blocking,true);assert.equal('relaxation' in o,false);
  assert.deepEqual(o.relaxation_withheld,{terms:o.missing_terms,reason:'objective_search_failed'});
  assert.ok(stopCriteria(s).unmet.includes('caller_objectives'));
  assert.equal(stopCriteria(s).advisories.some(a=>a.includes('"'+objective+'"')),false);
 }
});

test('an objective with no dedicated search yet records objective_not_yet_searched and stays blocking',()=>{
 const objective='fiabilité durabilité',s=objectiveState(objective);
 const o=evidenceGaps(s).objectives[0];
 assert.equal(o.blocking,true);assert.equal(o.relaxation_withheld.reason,'objective_not_yet_searched');
 assert.equal(nextAction(s).method,'caller_objective','the dedicated objective search is what runs next');
});

test('numeric/identifier objective terms are never relaxed, even after a successful objective search',()=>{
 const objective='fiabilité 9110',s=objectiveState(objective);
 s.searched.push(objectiveEntry(s,objective));
 const o=evidenceGaps(s).objectives[0];
 assert.equal(o.blocking,true);
 assert.deepEqual(o.relaxation.terms,['fiabilité']);
 assert.deepEqual(o.relaxation_withheld,{terms:['9110'],reason:'identifier_or_numeric_terms'});
 assert.ok(stopCriteria(s).unmet.includes('caller_objectives'));
});

test('objective relaxation needs opt-in: default sessions never relax and add no relaxation fields',()=>{
 const objective='fiabilité durabilité',s=objectiveState(objective,{optIn:false});
 s.searched.push(objectiveEntry(s,objective));
 const gaps=evidenceGaps(s),o=gaps.objectives[0];
 assert.equal(o.blocking,true);assert.equal('relaxation' in o,false);assert.equal('relaxation_withheld' in o,false);
 assert.deepEqual(gaps.relaxed_terms,[]);
});

// --- (c) Early exit stays opt-in and evidence-gated ---
test('early stop requires independent sources: same-unit hosts satisfy the default goal but not the opt-in gate',()=>{
 const build=optIn=>{
  const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,...(optIn?{stop_when_sufficient:true}:{})},0);
  s.searched=run(s,['original','counter_evidence']);
  s.sources=[verified('a.example.com','storage latency measured',{url:'https://a.example.com/x'}),verified('b.example.com','storage latency measured differently',{url:'https://b.example.com/y'}),verified('critic.example.com','storage latency limits',{url:'https://critic.example.com/z',found_by:'counter_evidence'})];
  return s;
 };
 const opt=build(true);
 assert.equal(evidenceGaps(opt).distinct_hosts.length,1,'subdomains of one independence unit count once');
 assert.ok(stopCriteria(opt).unmet.includes('minimum_distinct_hosts'));assert.equal(stopCriteria(opt).sufficient,false);
 const plain=build(false);
 assert.equal(stopCriteria(plain).mode,'default');assert.equal('early_stop_gates' in stopCriteria(plain),false);
 assert.equal(evidenceGaps(plain).distinct_hosts.length,3,'default mode keeps host-based counting');
});

test('early stop requires a counter-evidence read: independent hosts alone are not sufficient',()=>{
 const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true},0);
 s.searched=run(s,['original']);
 s.sources=[verified('one.example','storage latency measured'),verified('two.example','storage latency measured differently')];
 const c=stopCriteria(s);
 assert.equal(c.sufficient,false);assert.ok(c.unmet.includes('counter_evidence_searched'));
 assert.equal(nextAction(s).method,'counter_evidence');
});

// --- (d) Multilingual and counter-evidence coverage stays bounded ---
test('multilingual expansion is opt-in and never plans beyond max_rounds; counter-evidence is always planned when opted in',()=>{
 const base={query:'open source documentation',min_domains:2};
 const none=initialState({...base,max_rounds:4},0);
 assert.equal(none.planned_queries.some(x=>x.method==='curated_term_substitution'),false,'no expansion_languages, no extra queries');
 for(const rounds of [2,3,4,8]){
  const s=initialState({...base,max_rounds:rounds,stop_when_sufficient:true,expansion_languages:['ar','fr']},0);
  assert.ok(s.planned_queries.length<=rounds);
  assert.ok(s.planned_queries.some(x=>x.method==='counter_evidence'),'counter-evidence fits at max_rounds='+rounds);
 }
});

test('end-to-end: bounded rounds and sources with expansion languages, objectives and batch_reads; revisions are monotonic',async t=>{
 const calls=[],sessions=new ResearchSessions(storage(t),async(tool,args)=>{
  calls.push({tool,url:args.url,query:args.query});
  if(tool==='web_search'){
   const n=calls.filter(c=>c.tool==='web_search').length;
   return {results:[{url:`https://h${n}a.example/r`,title:'S'},{url:`https://sub.h${n}a.example/r`,title:'S'},{url:`https://h${n}b.example/r`,title:'S'}]};
  }
  return {url:args.url,extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'storage latency measured'}]};
 },()=>1000,{rerankAvailable:()=>false});
 let v=await sessions.run({action:'start',request_key:'reconcile-bounds-0001',query:'storage latency',min_domains:3,max_rounds:5,max_sources:3,stop_when_sufficient:true,batch_reads:true,expansion_languages:['ar','fr'],objectives:['durability']});
 let revision=v.revision;
 for(let i=0;i<40&&!['complete','exhausted'].includes(v.status);i++){
  v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
  assert.ok(v.revision>=revision,'revision never moves backwards');revision=v.revision;
  assert.ok(v.checked_sources<=3,'source limit holds');assert.ok(v.searches.length<=5,'round limit holds');
 }
 assert.ok(['complete','exhausted'].includes(v.status));
 assert.ok(calls.filter(c=>c.tool==='web_search').length<=5);
 assert.ok(calls.filter(c=>c.tool==='verify_passages').length<=3);
 // Batch reads must pair distinct independence units.
 const reads=calls.filter(c=>c.tool==='verify_passages').map(c=>c.url);
 assert.equal(new Set(reads).size,reads.length,'no source is read twice');
});

// --- Revision / rollback invariant: a late step result never overwrites newer state ---
test('a cancelled session discards a late step result and keeps its revision (rollback invariant)',async t=>{
 let release;const gate=new Promise(r=>{release=r;});
 let sessions;
 sessions=new ResearchSessions(storage(t),async tool=>{
  if(tool==='web_search'){await gate;return {results:[{url:'https://late.example/r',title:'S'}]};}
  throw new Error('unexpected '+tool);
 },()=>1000,{rerankAvailable:()=>false});
 const start=await sessions.run({action:'start',request_key:'reconcile-rollback-01',query:'storage latency',stop_when_sufficient:true,objectives:['durability']});
 const advancing=sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision});
 const cancelled=await sessions.run({action:'cancel',job_id:start.job_id});
 release();
 const late=await advancing;
 assert.equal(late.stale_step_discarded,true);
 assert.equal(late.status,'cancelled');assert.equal(late.discovered_sources,0,'late result added no source');
 const status=await sessions.run({action:'status',job_id:start.job_id});
 assert.equal(status.revision,cancelled.revision);assert.equal(status.searches.length,0);
});

// --- PR69 max_steps, adapted: opt-in, at most one search per call, per-step fencing ---
function stepSessions(t,{onSearch}={}){
 const tools=[];
 const sessions=new ResearchSessions(storage(t),async(tool,args)=>{
  tools.push(tool);
  if(tool==='web_search'){await onSearch?.();return {results:[{url:'https://one.example.com/a',title:'S'},{url:'https://two.example.org/b',title:'S'},{url:'https://three.example.net/c',title:'S'}]};}
  return {url:args.url,extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'storage latency data'}]};
 },()=>1000,{rerankAvailable:()=>false});
 return {sessions,tools};
}
test('advance defaults to exactly one step with unchanged output; max_steps is clamped to 1..3',async t=>{
 const {sessions,tools}=stepSessions(t);
 const start=await sessions.run({action:'start',request_key:'reconcile-steps-0001',query:'storage latency',min_domains:2,max_rounds:3,max_sources:3});
 const one=await sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision});
 assert.equal('steps_run' in one,false);assert.deepEqual(tools,['web_search']);assert.equal(one.revision,start.revision+1);
 for(const bad of [0,-4,1.5,'3',null]){
  const s2=stepSessions(t),st=await s2.sessions.run({action:'start',request_key:'reconcile-steps-bad-'+String(bad).replace(/\W/g,'x')+'0',query:'storage latency',min_domains:2,max_rounds:3,max_sources:3});
  const r=await s2.sessions.run({action:'advance',job_id:st.job_id,expected_revision:st.revision,max_steps:bad});
  assert.equal('steps_run' in r,false,String(bad));assert.equal(r.revision,st.revision+1);
 }
});
test('max_steps runs several steps with at most one search per call and one revision per step',async t=>{
 const {sessions,tools}=stepSessions(t);
 const start=await sessions.run({action:'start',request_key:'reconcile-steps-0002',query:'storage latency',min_domains:2,max_rounds:3,max_sources:3});
 const first=await sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision});
 tools.length=0;
 const many=await sessions.run({action:'advance',job_id:first.job_id,expected_revision:first.revision,max_steps:99});
 assert.ok(many.steps_run>=1&&many.steps_run<=3);
 assert.ok(tools.filter(x=>x==='web_search').length<=1,JSON.stringify(tools));
 assert.equal(many.revision,first.revision+many.steps_run);
 assert.ok(many.checked_sources<=3,'source limit holds');
});
test('a stale expected_revision runs no step even with max_steps',async t=>{
 const {sessions,tools}=stepSessions(t);
 const start=await sessions.run({action:'start',request_key:'reconcile-steps-0003',query:'storage latency',min_domains:2});
 await sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision});
 tools.length=0;
 const stale=await sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision,max_steps:3});
 assert.equal(stale.revision_changed,true);assert.deepEqual(tools,[]);assert.equal(stale.steps_run,0);
});
test('a cancel during a multi-step advance stops the loop and discards the late step',async t=>{
 let release;const gate=new Promise(r=>{release=r;});
 const {sessions}=stepSessions(t,{onSearch:()=>gate});
 const start=await sessions.run({action:'start',request_key:'reconcile-steps-0004',query:'storage latency',min_domains:2});
 const advancing=sessions.run({action:'advance',job_id:start.job_id,expected_revision:start.revision,max_steps:3});
 const cancelled=await sessions.run({action:'cancel',job_id:start.job_id});
 release();
 const late=await advancing;
 assert.equal(late.stale_step_discarded,true);assert.equal(late.status,'cancelled');assert.equal(late.steps_run,0);
 assert.equal((await sessions.run({action:'status',job_id:start.job_id})).revision,cancelled.revision);
});
