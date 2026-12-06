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
