import test from 'node:test';
import assert from 'node:assert/strict';
import {queryTerms,verificationPriority,rankForVerification} from '../src/research/source-priority.js';
import {initialState,addSources,nextAction} from '../src/research/session.js';
import * as sourcePriority from '../src/research/source-priority.js';

const score=(row,query)=>verificationPriority(row,queryTerms([query]));
const SCHEDULE='national health vaccination schedule';
const ECHO='https://health.gov/national-health-vaccination-schedule';

// Exact values: a removed penalty, a restored empty-snippet bonus or a dropped
// relevance gate each change the score, not only its sign.
test('empty or missing snippets are no evidence of relevance and keep the URL penalty',()=>{
 for(const row of [{url:ECHO},{url:ECHO,title:'',content:''},{url:ECHO,title:'  ',content:'\n'}])
  assert.deepEqual(score(row,SCHEDULE),{score:-2,reasons:['primary_signal_without_query_terms','snippet_empty','url_repeats_query']});
 // Without a URL echo, an empty-snippet authority gets no bonus at all.
 assert.deepEqual(score({url:'https://health.gov/info'},SCHEDULE),{score:0,reasons:['primary_signal_without_query_terms','snippet_empty']});
 assert.deepEqual(score({url:'https://www.iana.org/domains/reserved'},'IANA reserved domains'),{score:0,reasons:['primary_signal_without_query_terms','snippet_empty']});
});

test('a named authority without shown relevance is neither exempt from the URL penalty nor raised',()=>{
 const url='https://www.iana.org/iana-reserved-domains-list',query='IANA reserved domains list';
 assert.deepEqual(score({url},query),{score:-2,reasons:['primary_signal_without_query_terms','snippet_empty','url_repeats_query']});
 assert.deepEqual(score({url,title:'Contact us'},query),{score:-2,reasons:['primary_signal_without_query_terms','url_repeats_query']});
 assert.deepEqual(score({url,title:'IANA reserved domains'},query),{score:3,reasons:['domain_named_in_query']});
 // An institutional domain that shows relevance is exempt; a copy is not.
 assert.deepEqual(score({url:ECHO,title:'National health vaccination schedule'},SCHEDULE),{score:3,reasons:['domain_label_matches_query','government_domain']});
 assert.deepEqual(score({url:'https://example.com/national-health-vaccination-schedule',title:'National health vaccination schedule'},SCHEDULE),{score:-2,reasons:['url_repeats_query']});
 // The empty-snippet authority ranks below an ordinary relevant page.
 const ranked=rankForVerification([{url:ECHO},{url:'https://example.org/guide',title:'Vaccination schedule'}],[SCHEDULE]);
 assert.deepEqual(ranked.map(r=>[r.row.url,r.score]),[['https://example.org/guide',0],[ECHO,-2]]);
});

test('plural and singular forms match for relevance in either direction',()=>{
 assert.deepEqual(score({url:'https://health.gov/info',title:'Vaccine schedule'},'vaccines schedules'),{score:2,reasons:['government_domain']});
 assert.deepEqual(score({url:'https://health.gov/info',title:'Vaccines schedules'},'vaccine schedule'),{score:2,reasons:['government_domain']});
 assert.deepEqual(score({url:'https://health.gov/info',title:'Vaccine updates'},'vaccines schedules'),{score:0,reasons:['primary_signal_without_query_terms']});
});

test('plural and singular forms count toward the URL echo penalty',()=>{
 assert.deepEqual(score({url:'https://example.com/vaccines-schedules-national-health',title:'Guide'},'national health vaccine schedule'),{score:-2,reasons:['url_repeats_query']});
});

test('weak domain matches keep raw and folded forms (plural, case and diacritics)',()=>{
 assert.deepEqual(score({url:'https://www.vaccines.gov/schedule',title:'Vaccine schedule'},'vaccine schedule'),{score:3,reasons:['domain_label_matches_query','government_domain']});
 assert.deepEqual(score({url:'https://www.vaccine.gov/schedule',title:'Vaccines schedules'},'Vaccines schedules'),{score:3,reasons:['domain_label_matches_query','government_domain']});
 assert.deepEqual(score({url:'https://www.quebec.ca/sante',title:'Vaccination au Québec',content:'Calendrier'},'Québec vaccination calendrier'),{score:1,reasons:['domain_label_matches_query']});
 // Authority names keep their raw form ("kubernetes" is not "kubernete").
 assert.ok(queryTerms(['Kubernetes']).has('kubernetes'));
 assert.deepEqual(score({url:'https://kubernetes.io/docs/',title:'Kubernetes deployments'},'Kubernetes deployment'),{score:3,reasons:['domain_named_in_query']});
});

test('Node.js, NodeJS, node js and node are one authority alias for nodejs.org',()=>{
 const row={url:'https://nodejs.org/en/about/previous-releases',title:'Node.js Releases',content:'Release schedule for Node.js 22'};
 for(const query of ['Node.js 22 release schedule','NodeJS 22 release schedule','node js 22 release schedule','node 22 release schedule','node-js release schedule']){
  assert.deepEqual(score(row,query),{score:3,reasons:['domain_named_in_query']},query);
 }
 assert.deepEqual(score({...row,title:'Node releases',content:'NodeJS release schedule'},'Node.js release schedule'),{score:3,reasons:['domain_named_in_query']});
 // The alias does not extend to lookalike domains.
 assert.deepEqual(score({url:'https://nodejs-help.example.com/release',title:'Node.js release schedule'},'Node.js release schedule'),{score:0,reasons:[]});
});

test('query words that are Object prototype members do not throw',()=>{
 for(const query of ['javascript constructor prototype','__proto__ hasOwnProperty toString valueOf'])
  assert.deepEqual(rankForVerification([{url:'https://example.com/a',title:'x'}],[query]).map(r=>r.score),[0]);
});

const query='national health vaccination schedule';
function ready(){const s=initialState({query,max_rounds:1,max_sources:2,min_domains:2},0);s.searched.push({...s.planned_queries[0],checked_sources_at_search:0});return s;}
const stale={url:ECHO,domain:'health.gov',title:'',search_rank_score:0.9,checked:false,verification_query:query,verification_priority:2};
const ordinary={url:'https://example.org/guide',domain:'example.org',title:'Vaccination schedule',search_rank_score:0.1,checked:false,verification_query:query,verification_priority:0};

test('stored priorities from another scoring policy are rescored, current ones reused',()=>{
 const policy=sourcePriority.PRIORITY_POLICY;
 assert.match(String(policy),/^source-priority\/\d+#[0-9a-f]{8}$/);
 // Stored under an older policy (or none): the empty-snippet authority is rescored to -2.
 for(const old of [undefined,'source-priority/1#00000000']){
  const s=ready();s.sources=[{...stale,verification_priority_policy:old},{...ordinary,verification_priority_policy:policy}];
  assert.equal(nextAction(s).url,ordinary.url,String(old));
 }
 // Stored under the current policy: the stored value is used as is.
 const s=ready();s.sources=[{...stale,verification_priority_policy:policy},{...ordinary,verification_priority_policy:policy}];
 assert.equal(nextAction(s).url,stale.url);
 // New candidates record the policy they were scored under.
 const t=ready();addSources(t,[{url:ECHO,title:''}],t.planned_queries[0]);
 assert.equal(t.sources[0].verification_priority,-2);
 assert.equal(t.sources[0].verification_priority_policy,policy);
});
