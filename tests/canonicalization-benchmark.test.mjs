import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {FIXTURES_PATH,evaluateCanonicalization,acceptanceFailures,validateFixtures} from '../scripts/benchmarks/canonicalization.mjs';

// Spec §22 measurements on the labelled D16 fixture set (scripts/benchmarks/canonicalization.mjs).
const fixtures=JSON.parse(readFileSync(FIXTURES_PATH,'utf8'));

test('canonicalization fixtures meet the D16 acceptance block',async()=>{
 const report=await evaluateCanonicalization(fixtures);
 assert.deepEqual(acceptanceFailures(report,fixtures.acceptance),[],JSON.stringify(report.metrics));
 const m=report.metrics;
 assert.equal(m.canonicalization_precision,1);assert.equal(m.canonicalization_recall,1);
 assert.equal(m.duplicate_precision,1);assert.equal(m.false_merge_rate,0);
 assert.equal(m.relevant_candidates_lost,0);assert.equal(m.citations_retained,1);
 const byId=Object.fromEntries(report.cases.map(c=>[c.id,c]));
 // Spec 5.5: the IANA diagnostic variants occupy one row, next to the copy and the help page.
 assert.equal(byId['iana-diagnostic'].merged_rows,3);
 // Kubernetes 1.33, 1.34, 1.32 and the current page stay four families; 1.33 keeps its mirror.
 assert.equal(byId['kubernetes-versions'].families,4);
 assert.equal(byId['kubernetes-versions'].duplicates.fp,0);
 assert.equal(byId['kubernetes-unversioned-mirror'].families,1);
 // Known, labelled limitation: a signed URL with an added tracking parameter stays apart.
 assert.equal(byId['signed-urls'].families,2);
});

test('canonicalization fixtures are labelled as machine-generated and validated',()=>{
 assert.match(fixtures.judgment_origin,/machine-generated/);
 assert.match(fixtures.judgment_origin,/not independent human judgments/);
 const broken=structuredClone(fixtures);broken.cases[0].candidates[0].text='missing';
 assert.throws(()=>validateFixtures(broken),/unknown text/);
 const dup=structuredClone(fixtures);dup.cases[1].id=dup.cases[0].id;
 assert.throws(()=>validateFixtures(dup),/Duplicate/);
});

test('acceptance check reports false merges and lost relevant candidates',()=>{
 const report={metrics:{canonicalization_precision:1,canonicalization_recall:1,duplicate_precision:0.8,duplicate_recall:1,false_merge_rate:0.1,relevant_candidates_lost:1,citations_retained:1,unique_relevant_sources:{observed:15,expected:16}}};
 assert.deepEqual(acceptanceFailures(report,fixtures.acceptance),['duplicate_precision','false_merge_rate','relevant_candidates_lost','unique_relevant_sources']);
});
