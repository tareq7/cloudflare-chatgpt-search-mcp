import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initialState,nextAction,evidenceGaps,addSources,stopCriteria,initializeResearch,ResearchSessions,dedupePlanRows} from '../src/research/session.js';
import {queryTerms} from '../src/research/passages.js';

// Remaining PR52 planner hardening. Every behavior change here is opt-in
// (stop_when_sufficient); default sessions are asserted unchanged.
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
const gapQuery=s=>s.query+' '+queryTerms(s.query).join(' ')+' primary evidence data';
const gapEntry=(s,extra={})=>({query:gapQuery(s),language:s.language,method:'adaptive_gap',reason:'uncovered_query_terms',checked_sources_at_search:3,results:3,...extra});
const COUNTER='storage latency limitations conflicting evidence independent assessment';
const SUBSTITUTED='open source documentation';

// --- 1. Translated substitutions never qualify caller-declared angles ---
function substitutionState(extra={},{angles=[]}={}){
 const s=initialState({query:SUBSTITUTED,min_domains:2,max_rounds:8,stop_when_sufficient:true,expansion_languages:['ar'],angles,...extra},0);
 return s;
}
const substitution=s=>s.planned_queries.find(x=>x.method==='curated_term_substitution');
test('substitution is planned as a translation and never as a caller angle',()=>{
 const s=substitutionState();
 assert.equal(substitution(s).language,'ar');assert.equal(substitution(s).query,'مفتوح المصدر توثيق');
 assert.equal(s.planned_queries.some(x=>x.method==='caller_supplied_angle'),false);
});

test('sources verified through a translated substitution never relax lexical matching',()=>{
 const s=substitutionState();
 const sub=substitution(s);
 s.searched=[...run(s,['original','counter_evidence']),{...sub,checked_sources_at_search:0,results:3},gapEntry(s)];
 s.sources=[verified('ar-one.example','مفتوح المصدر توثيق مفصل',{verification_query:sub.query}),verified('ar-two.example','وثائق مفتوحة المصدر',{verification_query:sub.query}),verified('critic.example','مفتوح المصدر توثيق قيود',{found_by:'counter_evidence',verification_query:sub.query})];
 const gaps=evidenceGaps(s);
 assert.deepEqual(gaps.blocking_missing_terms,['open','source','documentation']);
 assert.deepEqual(gaps.relaxed_terms,[]);assert.equal(gaps.lexical_gate,'blocking');
 assert.equal(gaps.cross_language_sources,3,'the language mismatch is still reported');
 assert.equal(gaps.relaxation_conditions.cross_language_source,false,'but it is not a relaxation basis');
 assert.equal(stopCriteria(s).sufficient,false);assert.ok(stopCriteria(s).unmet.includes('blocking_query_terms'));
 assert.equal(nextAction(s).method,'adaptive_gap','still looking for the original terms');
});

test('a caller-declared angle with the same text as a substitution is judged by its declared role',()=>{
 const angle={query:'مفتوح المصدر توثيق',language:'ar'};
 const s=substitutionState({},{angles:[angle]});
 assert.equal(s.planned_queries.some(x=>x.method==='curated_term_substitution'),false,'the duplicate substitution is dropped, the caller angle kept');
 s.searched=[...run(s,['original','caller_supplied_angle','counter_evidence']),gapEntry(s)];
 s.sources=[verified('ar-one.example','مفتوح المصدر توثيق مفصل',{verification_query:angle.query}),verified('ar-two.example','وثائق مفتوحة المصدر',{verification_query:angle.query}),verified('critic.example','مفتوح المصدر توثيق قيود',{found_by:'counter_evidence',verification_query:angle.query})];
 const gaps=evidenceGaps(s);
 assert.equal(gaps.relaxation_conditions.cross_language_source,true);
 assert.deepEqual(gaps.blocking_missing_terms,[]);assert.deepEqual(gaps.relaxed_terms,['open','source','documentation']);
 // Any entry that records the same text as translation output disqualifies it.
 const mixed=structuredClone(s);mixed.searched.push({query:angle.query,language:'ar',method:'curated_term_substitution',checked_sources_at_search:0,results:1});
 const g=evidenceGaps(mixed);
 assert.equal(g.relaxation_conditions.cross_language_source,false);assert.deepEqual(g.relaxed_terms,[]);assert.deepEqual(g.blocking_missing_terms,['open','source','documentation']);
});

test('translated substitution evidence cannot relax a caller objective or an untouched caller angle',()=>{
 const fr={query:'latence de stockage',language:'fr'};
 const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true,expansion_languages:['ar'],angles:[fr],objectives:['fiabilité durabilité']},0);
 // Pretend a translated variant exists and verified every source; the declared fr angle also ran but produced no evidence.
 const sub={query:'تأخر التخزين',language:'ar',method:'curated_term_substitution'};
 s.planned_queries.push(sub);
 s.searched=[...run(s,['original','caller_supplied_angle','counter_evidence']),{...sub,checked_sources_at_search:0,results:2},gapEntry(s),{query:'storage latency fiabilité durabilité',language:'en',method:'caller_objective',objective:'fiabilité durabilité',checked_sources_at_search:3,results:1}];
 s.sources=[verified('a.example','تأخر التخزين مقاس storage',{verification_query:sub.query}),verified('b.example','تأخر التخزين latency',{verification_query:sub.query})];
 const gaps=evidenceGaps(s);
 assert.equal(gaps.relaxation_conditions.cross_language_source,false);
 assert.equal(gaps.objectives[0].blocking,true,'objective terms stay blocking');assert.deepEqual(gaps.objectives[0].missing_terms,['fiabilité','durabilité']);
 assert.equal(gaps.objectives[0].relaxed_terms,undefined);assert.deepEqual(gaps.relaxed_terms,[]);
 // Control: the same evidence verified against the caller's declared angle does relax.
 const control=structuredClone(s);for(const x of control.sources)x.verification_query=fr.query;
 const c=evidenceGaps(control);assert.equal(c.relaxation_conditions.cross_language_source,true);assert.equal(c.objectives[0].blocking,false);
});

test('default sessions keep reporting substitution evidence without any relaxation',()=>{
 const s=initialState({query:SUBSTITUTED,min_domains:2,max_rounds:8,expansion_languages:['ar']},0);
 const sub=substitution(s);
 s.searched=[...run(s,['original','counter_evidence']),{...sub,checked_sources_at_search:0,results:2}];
 s.sources=[verified('ar-one.example','مفتوح المصدر توثيق',{verification_query:sub.query}),verified('ar-two.example','مفتوح المصدر',{verification_query:sub.query})];
 const gaps=evidenceGaps(s);
 assert.deepEqual(gaps.blocking_missing_terms,gaps.missing_terms);assert.deepEqual(gaps.relaxed_terms,[]);assert.equal(gaps.lexical_gate,'blocking');
});

// --- 2. The original-language gap search is clean ---
const recorder=(t,provider)=>{
 const calls=[],sessions=new ResearchSessions(storage(t),async(tool,args)=>{calls.push(tool==='web_search'?{tool,query:args.query,language:args.language}:{tool,url:args.url,verification_query:args.query});return provider(tool,args,calls);},()=>1000);
 return {sessions,calls};
};
async function drive(sessions,start){
 let v=await sessions.run(start);
 for(let i=0;i<30&&!['complete','exhausted'].includes(v.status);i++)v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
 return v;
}
const frenchOnly=(tool,args,calls)=>{
 if(tool==='web_search'){const n=calls.filter(c=>c.tool==='web_search').length;return {results:[{url:`https://h${n}a.example/r`,title:'Latence'},{url:`https://h${n}b.example/r`,title:'Latence'}]};}
 return {url:args.url,extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'la latence de stockage mesurée'}]};
};
test('the original-language gap search sends exactly the original query plus its own terms, never translated text',async t=>{
 const {sessions,calls}=recorder(t,frenchOnly);
 const v=await drive(sessions,{action:'start',request_key:'remaining-gap-000001',query:'storage latency',language:'en',min_domains:2,max_rounds:8,stop_when_sufficient:true,expansion_languages:['ar','fr'],angles:[{query:'latence de stockage',language:'fr'}]});
 const searches=calls.filter(c=>c.tool==='web_search');
 const gap=searches.filter((c,i)=>v.searches[i].method==='adaptive_gap');
 assert.deepEqual(gap,[{tool:'web_search',query:'storage latency storage latency primary evidence data',language:'en'}],'exact query and language sent');
 const gapEntry=v.searches.find(x=>x.method==='adaptive_gap');
 assert.equal(gapEntry.query,'storage latency storage latency primary evidence data');assert.equal(gapEntry.reason,'uncovered_query_terms');
 for(const c of gap)assert.doesNotMatch(c.query,/latence|stockage|مفتوح|توثيق/u,'no translated or other-angle text');
 assert.equal(v.evidence_gaps.relaxation_conditions.original_language_gap_search,true);
 assert.equal(v.status,'complete');assert.deepEqual(v.evidence_gaps.relaxed_terms.sort(),['latency','storage']);
});

test('only a clean, successful original-language gap search satisfies the relaxation condition',()=>{
 const base=()=>{
  const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true,angles:[{query:'latence de stockage',language:'fr'}]},0);
  s.searched=run(s,['original','caller_supplied_angle','counter_evidence']);
  s.sources=[verified('fr-one.example','la latence de stockage mesurée',{verification_query:'latence de stockage'}),verified('fr-two.example','latence du stockage',{verification_query:'latence de stockage'}),verified('critic.example','latence stockage limites',{found_by:'counter_evidence',verification_query:'latence de stockage'})];
  return s;
 };
 const attempt=(entry,expect,label)=>{
  const s=base();s.searched.push(typeof entry==='function'?entry(s):entry);
  const gaps=evidenceGaps(s);
  assert.equal(gaps.relaxation_conditions.original_language_gap_search,expect,label);
  assert.deepEqual(gaps.relaxed_terms,expect?['storage','latency']:[],label);
 };
 attempt(s=>gapEntry(s),true,'clean');
 attempt(s=>gapEntry(s,{query:s.query+' primary evidence data'}),true,'original query plus fixed suffix only');
 attempt(s=>gapEntry(s,{query:'storage latency latence stockage primary evidence data'}),false,'injected translated terms');
 attempt(s=>gapEntry(s,{query:'latence de stockage storage latency primary evidence data'}),false,'other-angle text');
 attempt(s=>gapEntry(s,{query:'storage latency storage latency'}),false,'no fixed suffix');
 attempt(s=>gapEntry(s,{query:'storage latency durability primary evidence data'}),false,'term that is not in the original query');
 attempt(s=>gapEntry(s,{language:'fr'}),false,'other language');
 attempt(s=>gapEntry(s,{error:{code:'PROVIDER_COOLDOWN'},results:0}),false,'failed');
 attempt(s=>gapEntry(s,{partial:true}),false,'partial');
 attempt(s=>gapEntry(s,{errors:[{provider:'tavily',code:'RATE_LIMIT'}]}),false,'provider errors');
 attempt(s=>gapEntry(s,{reason:'insufficient_distinct_source_hosts'}),false,'not a query-term gap search');
});

test('a clipped long original query still yields a recognised clean gap search',()=>{
 const query=('storage latency '.repeat(31)).trim();
 const s=initialState({query,min_domains:2,max_rounds:8,stop_when_sufficient:true,angles:[{query:'latence de stockage',language:'fr'}]},0);
 s.searched=run(s,['original','caller_supplied_angle','counter_evidence']);
 s.sources=[verified('fr-one.example','la latence de stockage',{verification_query:'latence de stockage'}),verified('fr-two.example','latence du stockage',{verification_query:'latence de stockage'}),verified('critic.example','latence stockage',{found_by:'counter_evidence',verification_query:'latence de stockage'})];
 const step=nextAction(s);
 assert.equal(step.method,'adaptive_gap');assert.ok(step.query.length<=500);assert.ok(step.query.endsWith(' storage latency primary evidence data'));
 assert.ok(query.startsWith(step.query.slice(0,100)));
 s.searched.push({...step,checked_sources_at_search:3,results:3});
 assert.equal(evidenceGaps(s).relaxation_conditions.original_language_gap_search,true);
});

// --- 3. Counter-evidence role survives deduplication ---
const row=(method,query,language='en')=>({query,language,method});
test('dedupePlanRows keeps the counter role in either order (opt-in) and the historical drop otherwise',()=>{
 const angle=row('caller_supplied_angle',COUNTER),counter=row('counter_evidence',COUNTER);
 const angleFirst=dedupePlanRows([row('original','storage latency'),angle,counter],{mergeRoles:true});
 const counterFirst=dedupePlanRows([row('original','storage latency'),counter,angle],{mergeRoles:true});
 assert.deepEqual(angleFirst[1],{...angle,method:'counter_evidence',merged_methods:['caller_supplied_angle']});
 assert.deepEqual(counterFirst[1],{...counter,merged_methods:['caller_supplied_angle']});
 for(const plan of [angleFirst,counterFirst]){assert.equal(plan.length,2);assert.equal(plan[1].method,'counter_evidence');}
 // Position of the first occurrence is kept.
 assert.deepEqual(dedupePlanRows([angle,row('primary_source','x y'),counter],{mergeRoles:true}).map(x=>x.query),[COUNTER,'x y']);
 // Without opt-in the later duplicate is dropped exactly as before, in either order.
 assert.deepEqual(dedupePlanRows([angle,counter]),[angle]);assert.deepEqual(dedupePlanRows([counter,angle]),[counter]);
 assert.deepEqual(dedupePlanRows([angle,counter],{mergeRoles:false}),[angle]);
 // Duplicates unrelated to counter-evidence, and counter duplicating counter, are plain drops.
 assert.deepEqual(dedupePlanRows([angle,row('primary_source',COUNTER)],{mergeRoles:true}),[angle]);
 assert.deepEqual(dedupePlanRows([counter,{...counter}],{mergeRoles:true}),[counter]);
 // Invalid rows are still removed; merged rows do not alias the inputs.
 assert.deepEqual(dedupePlanRows([row('x','',"en"),row('x','q','de')],{mergeRoles:true}),[]);
 assert.equal(angle.method,'caller_supplied_angle');
 // Three-way: every absorbed role survives, whichever duplicate arrives last.
 const three=dedupePlanRows([angle,counter,row('methodology',COUNTER)],{mergeRoles:true});
 assert.equal(three.length,1);assert.equal(three[0].method,'counter_evidence');assert.deepEqual(three[0].merged_methods.sort(),['caller_supplied_angle','methodology']);
});

test('opt-in plan: a caller angle equal to the counter query keeps the counter-evidence role',()=>{
 const args={query:'storage latency',min_domains:2,max_rounds:8,angles:[{query:COUNTER,language:'en'}]};
 const s=initialState({...args,stop_when_sufficient:true},0);
 const counters=s.planned_queries.filter(x=>x.method==='counter_evidence');
 assert.deepEqual(counters,[{query:COUNTER,language:'en',method:'counter_evidence',merged_methods:['caller_supplied_angle']}]);
 assert.equal(s.planned_queries.filter(x=>x.query===COUNTER).length,1);
 let c=stopCriteria(s);assert.equal(c.early_stop_gates.counter_evidence_planned,true);
 assert.ok(c.unmet.includes('caller_angles_pending'),'the merged entry is still a caller angle until searched');
 // It is scheduled, executed once, and its sources are prioritised as counter evidence.
 s.searched.push({...s.planned_queries[0],checked_sources_at_search:0,results:2});
 const step=nextAction(s);assert.equal(step.query,COUNTER);assert.equal(step.method,'counter_evidence');
 s.searched.push({query:step.query,language:step.language,method:step.method,merged_methods:step.merged_methods,checked_sources_at_search:0,results:2});
 addSources(s,[{url:'https://primary.example/high',title:'High',semantic_rank_score:0.99}],s.planned_queries[0]);
 addSources(s,[{url:'https://critic.example/low',title:'Low',semantic_rank_score:0.1}],step);
 const critic=s.sources.find(x=>x.domain==='critic.example');
 assert.equal(critic.found_by,'counter_evidence');assert.equal(critic.verification_query,COUNTER,'the caller angle query still verifies its own results');
 assert.equal(nextAction(s).url,'https://critic.example/low','counter prioritisation survives the dedupe');
 assert.equal(stopCriteria(s).early_stop_gates.counter_evidence_search_ok,true);assert.equal(stopCriteria(s).unmet.includes('caller_angles_pending'),false);
 // Without opt-in the historical plan is untouched: the caller angle keeps its method and no counter entry exists.
 const plain=initialState(args,0);
 assert.equal(plain.planned_queries.filter(x=>x.query===COUNTER).length,1);
 assert.equal(plain.planned_queries.find(x=>x.query===COUNTER).method,'caller_supplied_angle');assert.equal('merged_methods' in plain.planned_queries.find(x=>x.query===COUNTER),false);
});

// --- 4. A duplicate objective is credited only from a verified, clean, equivalent search ---
const objectiveQuery=(s,text)=>s.query+' '+text;
function twoObjectives(extra={}){
 const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true,objectives:['Durability Guarantees','durability   guarantees'],...extra},0);
 s.searched=run(s,['original','counter_evidence']);
 s.sources=[verified('a.example','storage latency'),verified('b.example','storage latency',{found_by:'counter_evidence'})];
 return s;
}
test('a normalised duplicate objective is credited only by an executed clean equivalent search',()=>{
 const s=twoObjectives();
 assert.equal(s.objectives.length,2,'caller-supplied objectives are preserved verbatim');
 let o=evidenceGaps(s).objectives;
 assert.deepEqual(o.map(x=>x.searched),[false,false]);
 // Nothing executed yet: no credit; the first objective gets its own search.
 const first=nextAction(s);assert.equal(first.method,'caller_objective');assert.equal(first.objective,'Durability Guarantees');assert.equal(first.query,objectiveQuery(s,'Durability Guarantees'));
 // Clean execution of the first objective's search credits the duplicate, which schedules no search of its own.
 s.searched.push({query:first.query,language:'en',method:'caller_objective',objective:first.objective,checked_sources_at_search:2,results:2});
 o=evidenceGaps(s).objectives;
 assert.equal(o[0].searched,true);assert.equal('search_credit' in o[0],false);
 assert.equal(o[1].searched,true);assert.deepEqual(o[1].search_credit,{query:first.query,method:'caller_objective'});
 assert.notEqual(nextAction(s)?.objective,'durability   guarantees');
});

test('duplicate objectives are not credited by failed, partial, translated, relaxed or other-language searches',()=>{
 const attempt=(entry,label)=>{
  const s=twoObjectives();
  const query=objectiveQuery(s,'Durability Guarantees');
  s.searched.push({query,language:'en',method:'caller_objective',objective:'Durability Guarantees',checked_sources_at_search:2,results:2,...entry});
  const o=evidenceGaps(s).objectives;
  assert.equal(o[1].searched,false,label);assert.equal('search_credit' in o[1],false,label);
  // The duplicate still has to be searched on its own; it is never silently covered.
  const step=nextAction(s);
  assert.equal(step.method,'caller_objective',label);assert.equal(step.objective,'durability   guarantees',label);assert.equal(step.query,objectiveQuery(s,'durability   guarantees'),label);
 };
 attempt({error:{code:'PROVIDER_COOLDOWN'},results:0},'failed');
 attempt({partial:true},'partial');
 attempt({errors:[{provider:'tavily',code:'RATE_LIMIT'}]},'provider errors');
 attempt({constraints:{domains:['example.com']}},'different constraints');
 // Other methods or languages with the same text.
 for(const [entry,label] of [[{method:'curated_term_substitution'},'translated'],[{method:'caller_supplied_translation'},'caller translation'],[{method:'adaptive_gap'},'relaxed/adaptive gap'],[{language:'fr'},'other language']]){
  const s=twoObjectives();
  s.searched.push({query:objectiveQuery(s,'Durability Guarantees'),language:'en',method:'caller_supplied_angle',checked_sources_at_search:2,results:2,...entry});
  assert.equal(evidenceGaps(s).objectives[0].searched,false,label);assert.equal(evidenceGaps(s).objectives[1].searched,false,label);
 }
 // A non-equivalent query never credits an objective.
 const s=twoObjectives();
 s.searched.push({query:'storage latency durability',language:'en',method:'caller_objective',objective:'Durability Guarantees',checked_sources_at_search:2,results:2});
 assert.equal(evidenceGaps(s).objectives[1].searched,false);
});

test('an objective whose query equals an executed clean search is credited; unexecuted or default sessions never are',()=>{
 const objective='limitations conflicting evidence independent assessment';
 const make=extra=>{const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true,objectives:[objective],...extra},0);s.searched=run(s,['original','counter_evidence']);s.sources=[verified('a.example','storage latency'),verified('b.example','storage latency',{found_by:'counter_evidence'})];return s;};
 // The counter-evidence search text is identical to the objective's search text.
 const s=make();
 const o=evidenceGaps(s).objectives[0];
 assert.equal(o.searched,true);assert.equal(o.search_credit.method,'counter_evidence');
 assert.notEqual(nextAction(s)?.method,'caller_objective');
 // The same counter search failed: no credit; the objective query is already executed text, so it is never reported as covered.
 const failed=make();Object.assign(failed.searched.find(x=>x.method==='counter_evidence'),{error:{code:'PROVIDER_COOLDOWN'},results:0});
 assert.equal(evidenceGaps(failed).objectives[0].searched,false);assert.equal(evidenceGaps(failed).objectives[0].blocking,true);
 // Not executed at all: no credit.
 const pending=make();pending.searched=pending.searched.filter(x=>x.method==='original');
 assert.equal(evidenceGaps(pending).objectives[0].searched,false);
 // Default sessions never credit by equivalence.
 const plain=initialState({query:'storage latency',min_domains:2,max_rounds:8,objectives:['Durability Guarantees','durability guarantees']},0);
 plain.searched=[{query:'storage latency Durability Guarantees',language:'en',method:'caller_objective',objective:'Durability Guarantees',checked_sources_at_search:0,results:2}];
 const po=evidenceGaps(plain).objectives;assert.equal(po[0].searched,true);assert.equal(po[1].searched,false);assert.equal('search_credit' in po[1],false);
});

// --- 5. Truncated counter evidence cannot be sufficient ---
function counterReady(extra={}){
 const s=initialState({query:'storage latency',min_domains:2,stop_when_sufficient:true,...extra},0);
 s.searched=run(s,['original','counter_evidence']);
 s.sources=[verified('a.example','storage latency'),verified('b.example','storage latency'),verified('critic.example','storage latency limitations',{found_by:'counter_evidence'})];
 return s;
}
test('control: complete, untruncated counter evidence satisfies the gates',()=>{
 const s=counterReady();
 assert.equal(stopCriteria(s).sufficient,true);assert.deepEqual(stopCriteria(s).unmet,[]);assert.equal(nextAction(s),null);
});

test('a truncated counter-evidence result set never satisfies the gates',()=>{
 const s=counterReady();s.searched.find(x=>x.method==='counter_evidence').truncated=true;
 const c=stopCriteria(s);
 assert.equal(c.early_stop_gates.counter_evidence_search_ok,false);assert.equal(c.early_stop_gates.counter_evidence_results,false);assert.equal(c.early_stop_gates.counter_evidence_read,false);assert.equal(c.early_stop_gates.counter_evidence_usable,false);
 assert.equal(c.sufficient,false);assert.ok(c.unmet.includes('counter_evidence_search_ok'));assert.equal(c.completion_confidence,'not_sufficient');
 assert.ok(c.advisories.some(x=>/counter-evidence search result set was truncated/.test(x)));
 // A truncated non-counter search does not affect the counter gates.
 const other=counterReady();other.searched.find(x=>x.method==='original').truncated=true;
 assert.equal(stopCriteria(other).sufficient,true);
});

test('counter-evidence reads with cut extraction or passages are not clean reads',()=>{
 for(const [label,verification] of [
  ['source_truncated',{source_truncated:true}],
  ['truncation.source_truncated',{truncation:{source_truncated:true}}],
  ['truncated',{truncated:true}],
  ['content_truncated',{content_truncated:true}],
  ['passage truncated',{passages:[{matched_terms:2,truncated:true,untrusted_excerpt:'storage latency limitations'}]}],
  ['passage excerpt_truncated',{passages:[{matched_terms:2,excerpt_truncated:true,untrusted_excerpt:'storage latency limitations'}]}],
 ]){
  const s=counterReady();const critic=s.sources.find(x=>x.domain==='critic.example');
  Object.assign(critic.verification,verification);
  const c=stopCriteria(s);
  assert.equal(c.early_stop_gates.counter_evidence_read,false,label);assert.equal(c.sufficient,false,label);assert.ok(c.unmet.includes('counter_evidence_read'),label);
  // A non-counter truncated read is not penalised, and an additional clean counter read satisfies the gates.
  assert.equal(evidenceGaps(s).distinct_hosts.length,3,label);
  s.sources.push(verified('critic2.example','storage latency conflicting',{found_by:'counter_evidence'}));
  assert.equal(stopCriteria(s).sufficient,true,label+': a clean counter read still counts');
 }
 // A truncated counter read keeps counter prioritisation alive for the next unread counter source.
 const s=initialState({query:'storage latency',min_domains:3,stop_when_sufficient:true},0);
 s.searched=run(s,['original','counter_evidence']);
 addSources(s,[{url:'https://c1.example/a',title:'C1'},{url:'https://c2.example/b',title:'C2',semantic_rank_score:0.1}],s.planned_queries.find(x=>x.method==='counter_evidence'));
 addSources(s,[{url:'https://p.example/high',title:'P',semantic_rank_score:0.99}],s.planned_queries[0]);
 Object.assign(s.sources[0],verified('c1.example','storage latency limitations'),{url:'https://c1.example/a',found_by:'counter_evidence'});
 s.sources[0].verification.truncation={source_truncated:true};
 assert.equal(nextAction(s).url,'https://c2.example/b','counter source is still read first after a truncated counter read');
});

test('unread counter results with cut snippets are not counted as readable counter evidence',()=>{
 const s=initialState({query:'storage latency',min_domains:2,stop_when_sufficient:true},0);
 s.searched=run(s,['original','counter_evidence']).map(x=>({...x,results:1}));
 s.sources=[verified('a.example','storage latency'),verified('b.example','storage latency')];
 const counter=s.planned_queries.find(x=>x.method==='counter_evidence');
 addSources(s,[{url:'https://critic.example/1',title:'Critic',content_truncated:true}],counter);
 const critic=s.sources.find(x=>x.domain==='critic.example');
 assert.equal(critic.result_truncated,true);
 const c=stopCriteria(s);assert.equal(c.early_stop_gates.counter_evidence_results,true);assert.equal(c.early_stop_gates.counter_evidence_usable,false);
 // An untruncated unread counter result is readable, as before; default sessions do not record the flag.
 critic.result_truncated=false;assert.equal(stopCriteria(s).early_stop_gates.counter_evidence_usable,true);
 const plain=initialState({query:'storage latency'},0);
 addSources(plain,[{url:'https://x.example/1',title:'X',content_truncated:true}],plain.planned_queries[0]);
 assert.equal('result_truncated' in plain.sources[0],false);
});

test('end-to-end: a truncated or limit-hit counter-evidence search leaves an opt-in session exhausted',async t=>{
 const flags=[{truncated:true},{limit_hit:true},{limit_reached:true},{results_truncated:true},{coverage:{truncated:true}}];
 const provider=extra=>(tool,args,calls)=>{
  if(tool==='web_search'){const n=calls.filter(c=>c.tool==='web_search').length;return {results:[{url:`https://h${n}a.example/r`,title:'S'},{url:`https://h${n}b.example/r`,title:'S'}],...(args.query.includes('conflicting')?extra:{})};}
  return {url:args.url,extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'storage latency'}]};
 };
 const start=key=>({action:'start',request_key:key,query:'storage latency',min_domains:2,max_rounds:3,max_sources:8,stop_when_sufficient:true});
 let n=0;
 for(const extra of flags){
  const {sessions}=recorder(t,provider(extra));
  const v=await drive(sessions,start('remaining-trunc-'+String(++n).padStart(6,'0')));
  assert.equal(v.status,'exhausted',JSON.stringify(extra));assert.equal(v.stop_criteria.sufficient,false);
  assert.equal(v.searches.find(x=>x.method==='counter_evidence').truncated,true,JSON.stringify(extra));
  assert.equal(v.stop_criteria.early_stop_gates.counter_evidence_search_ok,false);
 }
 // Control: the same session without a truncation flag completes, and records no truncated key.
 const {sessions}=recorder(t,provider({}));
 const ok=await drive(sessions,start('remaining-trunc-control'));
 assert.equal(ok.status,'complete');assert.ok(ok.searches.every(x=>!('truncated' in x)));
 // Default sessions never record the flag, so their search entries keep their historical shape.
 const plain=recorder(t,provider({truncated:true}));
 const d=await drive(plain.sessions,{action:'start',request_key:'remaining-trunc-default',query:'storage latency',min_domains:2});
 assert.ok(d.searches.every(x=>!('truncated' in x)));
});

// --- Objective relaxation requires a successful dedicated objective search ---
const OBJECTIVE='fiabilité durabilité';
const FR_ANGLE=[{query:'latence de stockage',language:'fr'}];
function objectiveState(){
 const s=initialState({query:'storage latency',min_domains:2,max_rounds:8,stop_when_sufficient:true,angles:FR_ANGLE,objectives:[OBJECTIVE]},0);
 s.searched=run(s,['original','caller_supplied_angle','counter_evidence']);
 s.sources=[verified('fr-one.example','storage latency la latence de stockage mesurée',{verification_query:'latence de stockage'}),verified('fr-two.example','storage latency latence du stockage',{verification_query:'latence de stockage'}),verified('critic.example','storage latency limites',{found_by:'counter_evidence',verification_query:'latence de stockage'})];
 return s;
}
const objectiveEntry=(s,extra={})=>({query:s.query+' '+OBJECTIVE,language:s.language,method:'caller_objective',objective:OBJECTIVE,reason:'uncovered_objective',checked_sources_at_search:3,results:2,...extra});
test('a failed dedicated objective search never relaxes the objective or satisfies the early-stop gate',()=>{
 const failures={'non-admission provider error':{partial:true,error:{code:'UPSTREAM_HTTP',message:'x'}},'partial result with errors[]':{partial:true,errors:[{provider:'jina',code:'TIMEOUT'}]}};
 for(const [label,failure] of Object.entries(failures)){
  const s=objectiveState();s.searched.push(objectiveEntry(s,failure));
  const o=evidenceGaps(s).objectives[0];
  assert.equal(o.blocking,true,label);assert.equal('relaxed_terms' in o,false,label);
  assert.equal(o.searched,true,label+': reported searched field is unchanged');assert.equal('search_credit' in o,false,label);
  const c=stopCriteria(s);
  assert.equal(c.sufficient,false,label);assert.ok(c.unmet.includes('caller_objectives'),label);
 }
 // Control: the same entry without a failure still relaxes.
 const ok=objectiveState();ok.searched.push(objectiveEntry(ok));
 const o=evidenceGaps(ok).objectives[0];
 assert.equal(o.blocking,false);assert.deepEqual(o.relaxed_terms,o.missing_terms);assert.ok(o.relaxed_terms.length>0);
 assert.equal(stopCriteria(ok).sufficient,true);assert.equal(nextAction(ok),null);
});

test('end-to-end: a failed caller_objective search leaves an opt-in session exhausted, not complete',async t=>{
 const provider=failObjective=>(tool,args,calls)=>{
  if(tool==='web_search'){
   const n=calls.filter(c=>c.tool==='web_search').length;
   const extra=failObjective&&args.query.includes(OBJECTIVE)?{partial:true,errors:[{provider:'jina',code:'TIMEOUT'}]}:{};
   return {results:[{url:`https://h${n}a.example/r`,title:'Latence'},{url:`https://h${n}b.example/r`,title:'Latence'}],...extra};
  }
  return {url:args.url,extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'storage latency la latence de stockage mesurée'}]};
 };
 const start=key=>({action:'start',request_key:key,query:'storage latency',language:'en',min_domains:2,max_rounds:8,stop_when_sufficient:true,angles:FR_ANGLE,objectives:[OBJECTIVE]});
 const failing=recorder(t,provider(true));
 const v=await drive(failing.sessions,start('remaining-objfail-0001'));
 const entry=v.searches.find(x=>x.method==='caller_objective');
 assert.ok(entry?.partial&&entry.errors.length,'the objective search was recorded as failed');
 assert.equal(v.searches.filter(x=>x.method==='caller_objective').length,1,'a failed objective search is not retried');
 assert.equal(v.status,'exhausted');assert.equal(v.stop_criteria.sufficient,false);
 assert.ok(v.stop_criteria.unmet.includes('caller_objectives'));
 assert.equal(v.evidence_gaps.objectives[0].blocking,true);
 // Control: the same session with a successful objective search completes.
 const good=recorder(t,provider(false));
 const ok=await drive(good.sessions,start('remaining-objfail-0002'));
 assert.equal(ok.status,'complete');assert.equal(ok.stop_criteria.sufficient,true);
});
