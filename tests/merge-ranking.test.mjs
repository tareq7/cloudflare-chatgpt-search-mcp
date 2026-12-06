// mergeEvidence ordering: the lexical factor saturates at L = 0.3
// (docs/ranking-ablation.md). Rows that match the query at least that well keep
// their upstream order; weaker matches are still demoted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeEvidence} from '../src/providers/aggregate.js';

const query='durable storage latency';
// L = 0.7*0.65*2/3 + 0.3*2/3 = 0.503 (two of three terms, in the content only).
const partial={url:'https://a.example.com/partial',title:'Notes',content:'Durable storage for objects'};
// L = 1 (all three terms in the title).
const exact={url:'https://b.example.com/exact',title:'Durable storage latency',content:'Measured in milliseconds'};
const unrelated={url:'https://c.example.com/unrelated',title:'Weather',content:'Rain tomorrow'};

test('[fails-on-base] two rows that both match the query keep their upstream order',()=>{
 // The pre-change blend rank_score*(0.45+0.70*L) puts exact first: 1.15/62 > (0.45+0.70*0.503)/61.
 const merged=mergeEvidence([{provider:'jina',query,results:[partial,exact]}]);
 assert.deepEqual(merged.map(r=>r.url),[partial.url,exact.url]);
});

test('a row with little or no query overlap is still demoted below a matching row',()=>{
 const merged=mergeEvidence([{provider:'jina',query,results:[unrelated,exact]}]);
 assert.deepEqual(merged.map(r=>r.url),[exact.url,unrelated.url]);
 // Below the saturation point the factor still grows with overlap: one content term (L=0.252) at rank 2
 // beats no overlap at rank 1, and loses to a saturated match at rank 3.
 const one={url:'https://d.example.com/one',title:'Notes',content:'Latency budget'};
 assert.deepEqual(mergeEvidence([{provider:'jina',query,results:[unrelated,one,partial]}]).map(r=>r.url),[partial.url,one.url,unrelated.url]);
});

test('reported rank_score and lexical_relevance are unchanged',()=>{
 const [row]=mergeEvidence([{provider:'jina',query,results:[partial]}]);
 assert.equal(row.rank_score,Number((1/61).toFixed(6)));
 assert.equal(row.lexical_relevance,Number((0.7*0.65*2/3+0.3*2/3).toFixed(3)));
 const both=mergeEvidence([{provider:'jina',query,results:[exact]},{provider:'tavily',query,results:[exact]}]);
 assert.equal(both[0].rank_score,Number((2/61).toFixed(6)));assert.equal(both[0].lexical_relevance,1);
});
