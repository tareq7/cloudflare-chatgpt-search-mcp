import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {scoreRanking,evaluateSuite,assertThresholds} from '../scripts/lib/relevance-benchmark.mjs';
import {mergeEvidence} from '../src/providers/aggregate.js';
const suite=JSON.parse(readFileSync(new URL('./fixtures/relevance-judgments.json',import.meta.url),'utf8'));
test('graded metrics match hand-calculated gains and reciprocal rank',()=>{
 const x=scoreRanking(['wrong','good','partial'],{good:3,partial:1,wrong:0},3);
 const expected=(7/Math.log2(3)+1/Math.log2(4))/(7+1/Math.log2(3));
 assert.ok(Math.abs(x.ndcg_at_k-expected)<1e-12);
 assert.equal(x.mrr_at_k,.5);assert.equal(x.precision_at_k,2/3);assert.equal(x.judged_coverage,1);
 const perfect=scoreRanking(['good','partial','wrong'],{good:3,partial:1,wrong:0},3);
 assert.equal(perfect.ndcg_at_k,1);assert.equal(perfect.mrr_at_k,1);
});
test('duplicate evidence cannot inflate relevance scores; unjudged and empty output are explicit',()=>{
 const single=scoreRanking(['good','good','unknown'],{good:3,partial:1},3);
 assert.ok(single.ndcg_at_k<1);assert.equal(single.relevant,1);assert.equal(single.judged_coverage,2/3);
 const empty=scoreRanking([],{good:3},3);
 assert.equal(empty.ndcg_at_k,0);assert.equal(empty.mrr_at_k,0);assert.equal(empty.judged_coverage,0);
 assert.throws(()=>scoreRanking(['good'],{good:4},3));
 assert.throws(()=>scoreRanking(['wrong'],{wrong:0},3));
});
test('synthetic Arabic English and French ranking benchmark meets committed acceptance thresholds',async()=>{
 assert.deepEqual([...new Set(suite.queries.map(q=>q.language))].sort(),['ar','en','fr']);
 const report=await evaluateSuite(suite,q=>mergeEvidence(q.groups,suite.k,100,1500));
 assert.equal(report.query_count,6);assertThresholds(report,suite.thresholds);
 assert.equal(report.metrics.judged_coverage,1);
 assert.throws(()=>assertThresholds({...report,metrics:{...report.metrics,ndcg_at_k:0}},suite.thresholds),/Benchmark regression/);
});
test('benchmark rejects duplicate query IDs rather than double counting a favorable result',async()=>{
 await assert.rejects(evaluateSuite({...suite,queries:[suite.queries[0],suite.queries[0]]},q=>q.groups[0].results),/unique IDs/);
});
