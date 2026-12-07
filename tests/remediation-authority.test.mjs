import test from 'node:test';
import assert from 'node:assert/strict';
import {queryTerms,verificationPriority,rankForVerification} from '../src/research/source-priority.js';
test('D01: authority tokens retain proper nouns ending in s, while plural relevance still matches',()=>{
 const terms=queryTerms(['Kubernetes deployment rollout status']);
 assert.ok(terms.has('kubernetes'));
 const official={url:'https://kubernetes.io/docs/concepts/workloads/controllers/deployment/',title:'Kubernetes Deployments',content:'Deployment rollout status'};
 const fake={url:'https://kubernetes-support.example.com/',title:'Kubernetes deployment rollout status'};
 const ranked=rankForVerification([fake,official],['Kubernetes deployment rollout status']);
 assert.equal(ranked[0].row.url,official.url);
 assert.ok(ranked[0].reasons.includes('domain_named_in_query'));
});
test('D02: relevant institutional source is not penalized for a descriptive URL',()=>{
 const terms=queryTerms(['national health vaccination schedule']);
 const result=verificationPriority({url:'https://health.gov/national-health-vaccination-schedule',title:'National health vaccination schedule'},terms);
 assert.ok(result.score>0);
 assert.ok(!result.reasons.includes('url_repeats_query'));
 const copy=verificationPriority({url:'https://example.com/national-health-vaccination-schedule',title:'National health vaccination schedule'},terms);
 assert.ok(copy.reasons.includes('url_repeats_query'));
});
test('D02: irrelevant institutional source cannot bypass URL penalty',()=>{
 const result=verificationPriority({url:'https://health.gov/national-health-vaccination-schedule',title:'Contact us'},queryTerms(['national health vaccination schedule']));
 assert.ok(result.score<=0);
});

test('D02: empty institutional snippets retain descriptive URL penalty',()=>{
 const r=verificationPriority({url:'https://health.gov/national-health-vaccination-schedule'},queryTerms(['national health vaccination schedule']));
 assert.ok(r.score<0);assert.ok(r.reasons.includes('url_repeats_query'));
});
test('D01: two relevant matches require plural-to-singular folding',()=>{
 const r=verificationPriority({url:'https://health.gov/info',title:'vaccination schedule'},queryTerms(['vaccination schedules']));
 assert.ok(r.score>0);
});

// D02 acceptance (spec §8.4): the official Tesla investor-relations page wins the
// hand-labelled fixture although its descriptive path repeats the query.
test('D02: a relevant official page whose registrable label is a query term is not penalised for a descriptive URL',async()=>{
 const {rankForVerification}=await import('../src/research/source-priority.js');
 const {default:fixtures}=await import('../scripts/benchmarks/source-choice-fixtures.json',{with:{type:'json'}});
 const c=fixtures.cases.find(x=>x.id==='en-tesla-deliveries');
 const ranked=rankForVerification(c.candidates,[c.query]);
 assert.equal(new URL(ranked[0].row.url).hostname,'ir.tesla.com');
 assert.ok(!ranked[0].reasons.includes('url_repeats_query'),ranked[0].reasons.join(','));
 // A copy on an unrelated domain that repeats the query in its URL is still penalised,
 // and a lookalike whose label is not a query term gets no exemption.
 const q='Tesla Q3 2025 vehicle deliveries press release';
 const copy=rankForVerification([{url:'https://autos-digest.example/tesla-q3-2025-vehicle-deliveries-press-release',title:'Tesla Q3 2025 vehicle deliveries press release',content:'Tesla Q3 2025 vehicle deliveries press release copied.'}],[q])[0];
 assert.ok(copy.reasons.includes('url_repeats_query'),copy.reasons.join(','));
 const look=rankForVerification([{url:'https://tesla-ir-news.example/tesla-q3-2025-vehicle-deliveries-press-release',title:'Tesla Q3 2025 deliveries press release',content:'Tesla Q3 2025 vehicle deliveries press release.'}],[q])[0];
 assert.ok(look.reasons.includes('url_repeats_query')&&!look.reasons.includes('domain_label_matches_query'),look.reasons.join(','));
 // Priorities stored by resumed research sessions under the old policy are recomputed.
 const {PRIORITY_POLICY}=await import('../src/research/source-priority.js');
 assert.match(PRIORITY_POLICY,/^source-priority\/4#/);
});
