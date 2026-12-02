import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyClaims,assertionFeatures} from '../src/core/evidence-analysis.js';
const pair=(a,b,valueA='100',valueB='100',time='2025')=>{
 const rows=[{url:'https://one.example/',content:a},{url:'https://two.example/',content:b}];
 const claims=rows.map((r,i)=>({subject:'Acme',metric:'revenue',value:i?valueB:valueA,unit:'USD',time,source_url:r.url,quote:r.content}));
 return verifyClaims(rows,claims);
};
test('same literal value affirmed and denied is not corroboration',()=>{
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was not 100 USD in 2025.');
 assert.equal(r.conflicts[0].status,'polarity_conflict_candidate');
 assert.equal(r.claims[0].values[0].independent_source_count_heuristic,1);
 assert.equal(r.truth_verified,false);
});
test('forecasts and bounds do not produce numeric conflicts',()=>{
 for(const b of ['Analysts expect Acme revenue of 120 USD in 2025.','Acme revenue was more than 120 USD in 2025.','Acme revenue was approximately 120 USD in 2025.']){
  const r=pair('Acme revenue was 100 USD in 2025.',b,'100','120');
  assert.equal(r.conflicts.length,0,b);assert.equal(r.assertion_review.length,1,b);
 }
});
test('a prior period mentioned in a quote does not establish the claimed current value',()=>{
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was 120 USD in 2025, up from 80 USD in 2024.','100','80');
 assert.equal(r.conflicts.length,0);assert.ok(r.assertion_review[0].values[1].evidence[0].assertion.flags.includes('time_context_uncertain'));
});
test('polarity cues handle French and Arabic without treating every nearby word as negation',()=>{
 assert.ok(assertionFeatures('Le revenu ne fut pas 100 USD en 2025.','100','2025').negation_candidate);
 assert.ok(assertionFeatures('\u0648\u0644\u0645 \u062a\u0628\u0644\u063a \u0627\u0644\u0645\u0628\u064a\u0639\u0627\u062a 100 \u062f\u0648\u0644\u0627\u0631 \u0641\u064a 2025.','100','2025').negation_candidate);
 assert.ok(assertionFeatures('In May 2025, Acme revenue was 100 USD.','100','2025').plain_assertion);
 assert.ok(assertionFeatures('Acme turnover was 100 USD in 2025, but profit was not reported.','100','2025').plain_assertion);
});
test('automatic numeric templates group simple adjacent negation for review',()=>{
 const r=verifyClaims([{url:'https://one.example/',content:'The reported manufacturing capacity is 100 units daily.'},{url:'https://two.example/',content:'The reported manufacturing capacity is not 100 units daily.'}]);
 assert.equal(r.conflicts.length,1);assert.equal(r.conflicts[0].status,'polarity_conflict_candidate');
});
test('a high relevance score never changes evidence assertion polarity',()=>{
 const a={url:'https://one.example/',content:'The reported manufacturing capacity is 100 units daily.',relevance_score:0.01};
 const b={url:'https://two.example/',content:'The reported manufacturing capacity is not 100 units daily.',relevance_score:0.99};
 assert.equal(verifyClaims([a,b]).conflicts[0].status,'polarity_conflict_candidate');
});

test('terminal punctuation is not a numeric continuation',()=>{
 assert.ok(assertionFeatures('In 2025, Acme revenue was 100.','100','2025').plain_assertion);
 assert.ok(assertionFeatures('In 2025, Acme revenue was 100, reported today.','100','2025').plain_assertion);
 for(const text of ['In 2025, Acme revenue was 100.5.','In 2025, Acme revenue was 100,000.'])assert.equal(assertionFeatures(text,'100','2025').plain_assertion,false);
});
