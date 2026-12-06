import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPassages,verifyPassages,LEGACY_SELECTION,PASSAGE_SELECTION,foldPlural} from '../src/research/passages.js';

const filler=n=>'filler '.repeat(n).trim();
const ranges=r=>r.passages.map(p=>[p.start,p.end,p.matched_terms]);
const SIX='alpha bravo charlie delta echo foxtrot';
// Two windows far apart, each with 2 of the 6 query terms (threshold 3).
const twoShort='Alpha and bravo appear here. '+filler(200)+'. Charlie and delta appear here. '+filler(200)+'.';

test('passage selection: an explicit LEGACY_SELECTION gives the default output',()=>{
 assert.deepEqual(Object.keys(PASSAGE_SELECTION),Object.keys(LEGACY_SELECTION));
 assert.ok(Object.isFrozen(LEGACY_SELECTION)&&Object.isFrozen(PASSAGE_SELECTION));
 const content='Storage latency first. '+filler(150)+'. The benchmark measured storage latency under load. '+filler(150)+'.';
 for(const options of [{},{quote:'the benchmark measured storage latency'},{quote:'absent quotation'},{max_passages:1}])
  assert.deepEqual(selectPassages(content,'storage benchmark latency',{...options,selection:LEGACY_SELECTION}),selectPassages(content,'storage benchmark latency',options));
});

test('passage selection: an unknown setting or value throws',()=>{
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:{windows:'paragraph'}}),/Unknown passage selection setting windows=paragraph/);
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:{colour:'blue'}}),/Unknown passage selection setting colour/);
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:null}),TypeError);
});

test('passage selection: terms content leaves function words out of the query terms',()=>{
 const content='Vitamin supplements are required by growing bones.';
 const base=selectPassages(content,'vitamin is required by bones');
 const k1=selectPassages(content,'vitamin is required by bones',{selection:{terms:'content'}});
 assert.equal(base.query_term_count,5);assert.equal(k1.query_term_count,3);
 assert.equal(k1.minimum_matching_terms,2);assert.equal(k1.passages[0].matched_terms,3);
 // A query of function words only keeps its terms.
 assert.equal(selectPassages('it is by them','it is by them',{selection:{terms:'content'}}).query_term_count,4);
});

test('passage selection: plural folding matches therapies with therapy and still matches Kubernetes',()=>{
 assert.equal(selectPassages('Therapy reduced pain.','therapies pain').passages.length,0);
 const folded=selectPassages('Therapy reduced pain.','therapies pain',{selection:{folding:'plural'}});
 assert.equal(folded.passages.length,1);assert.equal(folded.passages[0].matched_terms,2);
 assert.equal(foldPlural('kubernetes'),'kubernete');
 assert.equal(selectPassages('Kubernetes clusters scale out.','Kubernetes cluster',{selection:{folding:'plural'}}).passages[0].matched_terms,2);
 // Duplicates after folding count once.
 assert.equal(selectPassages('Cells divide.','cells cell divide',{selection:{folding:'plural'}}).query_term_count,2);
});

test('passage selection: page_idf ranks a rare-term window above an earlier common-term window with the same count',()=>{
 const content=['Common alpha here. '+filler(160)+'.',...Array.from({length:4},()=>'Common words. '+filler(130)+'.'),'Alpha bravo here. '+filler(100)+'.'].join(' ');
 const at=content.indexOf('Alpha bravo');
 const base=selectPassages(content,'common alpha bravo'),idf=selectPassages(content,'common alpha bravo',{selection:{weighting:'page_idf'}});
 assert.equal(base.passages[0].start,0);
 const top=idf.passages[0];
 assert.ok(top.start<=at&&top.end>=at+'Alpha bravo'.length);
 // Ranking changes; the threshold and matched_terms stay counts.
 assert.equal(top.matched_terms,2);assert.equal(idf.minimum_matching_terms,base.minimum_matching_terms);
 assert.deepEqual(idf.passages.map(p=>p.start).sort((a,b)=>a-b),base.passages.map(p=>p.start).sort((a,b)=>a-b));
});

test('passage selection: sentence windows return an evidence sentence that straddles offset 900 whole',()=>{
 const sentences='Some filler sentence goes here. '.repeat(27),evidence='Alpha bravo begins this evidence sentence and runs past the boundary at nine hundred.';
 const content=sentences+evidence+' '+sentences,at=content.indexOf(evidence);
 assert.ok(at<900&&at+evidence.length>900);
 const base=selectPassages(content,'alpha bravo');
 assert.deepEqual(base.passages[0].start,0);assert.ok(base.passages[0].end<at+evidence.length);
 const top=selectPassages(content,'alpha bravo',{selection:{windows:'sentence'}}).passages[0];
 assert.ok(top.start<=at&&top.end>=at+evidence.length);assert.ok(top.end-top.start<=900);
 assert.equal(content.slice(top.start-2,top.start),'. ');assert.equal(content[top.end-1],'.');
 assert.equal(top.untrusted_excerpt,content.slice(top.start,top.end));
 // Unpunctuated text keeps the grid starts.
 const flat='storage latency '.repeat(150);
 assert.deepEqual(selectPassages(flat,'storage latency',{selection:{windows:'sentence'}}).passages.map(p=>p.start),[0,600,1200]);
});

test('passage selection: the relaxed fallback marks windows one term short and never weaker ones',()=>{
 const relaxed={fallback:'relaxed'};
 assert.equal(selectPassages(twoShort,SIX).passages.length,0);
 const r=selectPassages(twoShort,SIX,{selection:relaxed});
 assert.equal(r.minimum_matching_terms,3);assert.ok(r.passages.length>=2);
 for(const p of r.passages){assert.equal(p.fallback_match,true);assert.ok(p.matched_terms<r.minimum_matching_terms);assert.equal(p.matched_terms,2);}
 // The bar max(2, min - 1) equals the threshold here, so a single-term window is never returned.
 assert.equal(selectPassages('storage is common.','storage benchmark latency',{selection:relaxed}).passages.length,0);
 // A window reaching the threshold, or a found quote, leaves the fallback unused.
 const threshold=selectPassages('Alpha bravo charlie here. '+filler(200)+'. Alpha bravo again.',SIX,{selection:relaxed});
 assert.equal(threshold.passages.length,1);assert.ok(threshold.passages.every(p=>!('fallback_match' in p)&&p.matched_terms>=3));
 const quoted=selectPassages(twoShort,SIX,{quote:'charlie and delta appear here',selection:relaxed});
 assert.equal(quoted.quote_status,'present_in_extracted_text');assert.equal(quoted.passages[0].quote_match,true);
 assert.ok(quoted.passages.every(p=>p.quote_match&&!('fallback_match' in p)));
});

test('verify_passages never sends fallback-only passages for semantic ranking',async()=>{
 const r=await verifyPassages({}, {url:'https://example.com/doc',query:SIX,semantic_rerank:true},{
  direct:async()=>({url:'https://example.com/doc',content:twoShort}),selection:{fallback:'relaxed'},
  rerank:async()=>assert.fail('must not rank fallback passages')});
 assert.ok(r.passages.length>=2);assert.ok(r.passages.every(p=>p.fallback_match));
 assert.equal(r.semantic_rerank.applied,false);
});
