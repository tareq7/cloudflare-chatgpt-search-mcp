import test from 'node:test';
import assert from 'node:assert/strict';
import {categorise,foldPlural,FUNCTION_WORDS} from '../scripts/benchmarks/passage-diagnostics.mjs';
import {buildPage} from '../scripts/benchmarks/passages.mjs';

const filler=n=>'filler '.repeat(n).trim();
const distractors=[1,2,3,4,5].map(i=>({doc_id:'d'+i,title:'Other study '+i,sentences:['Unrelated finding number '+i+' about cardiology.']}));
const pairOf=(claim,sentences,rationale,extra={})=>({id:'1:10',claim,labels:['SUPPORT'],gold_position:0,gold:{doc_id:'10',title:'Notes',sentences,rationale},distractors,...extra});

test('passage diagnostics: the gold span runs from the gold title to its last sentence',()=>{
 const pair=pairOf('alpha bravo',['Alpha bravo here.','Second.'],[0],{gold_position:2});
 const page=buildPage(pair,'long');
 assert.equal(page.content.slice(page.gold.start,page.gold.end),'Notes\nAlpha bravo here. Second.');
 assert.deepEqual(buildPage(pair,'single').gold,{start:0,end:page.gold.end-page.gold.start});
});

test('passage diagnostics: no-passage pairs get the first matching category',()=>{
 // Terms are on the page but never within one window.
 assert.equal(categorise(pairOf('alpha bravo charlie delta',['Alpha appears here.',filler(160)+'.','Bravo appears here.'],[2]),'single').category,'NP1');
 // Only plural folding brings the page up to the threshold.
 const np2=categorise(pairOf('therapies reduce headaches',['Therapy may reduce a headache.'],[0]),'single');
 assert.equal(np2.category,'NP2');assert.ok(np2.flags.folding_adds_terms);
 assert.equal(categorise(pairOf('storage benchmark latency',['Storage is common.'],[0]),'single').category,'NP5');
});

test('passage diagnostics: top-1 misses get the first matching category',()=>{
 // The top window cuts the evidence sentence at offset 900.
 assert.equal(categorise(pairOf('alpha bravo',['Alpha bravo '+filler(111)+'.',filler(30)+' done.'],[1]),'single').category,'M1');
 // A distractor before the gold abstract has more query terms.
 const d0={doc_id:'d0',title:'D0',sentences:['Alpha bravo charlie all appear in this distractor.',filler(150)+'.']};
 const m4=pairOf('alpha bravo charlie',['Alpha and bravo are both here.'],[0],{gold_position:1,distractors:[d0,...distractors.slice(0,4)]});
 assert.equal(categorise(m4,'long').category,'M4');
 // Same count as the evidence window; the earlier window wins.
 const m6=categorise(pairOf('alpha bravo',['Alpha bravo first.',filler(145)+'.','Alpha bravo again.'],[2]),'single');
 assert.equal(m6.category,'M6');assert.equal(m6.location,'gold_abstract');
});

test('passage diagnostics: the candidate fold leaves short, uppercase and -ss/-us/-is words alone',()=>{
 assert.equal(foldPlural('therapies'),'therapy');assert.equal(foldPlural('headaches'),'headache');
 assert.equal(foldPlural('cells'),'cell');assert.equal(foldPlural('cats'),'cats');assert.equal(foldPlural('Cells'),'Cells');
 assert.equal(foldPlural('analysis'),'analysis');assert.equal(foldPlural('virus'),'virus');assert.equal(foldPlural('stress'),'stress');
 assert.ok(FUNCTION_WORDS.has('is')&&FUNCTION_WORDS.has('by')&&!FUNCTION_WORDS.has('vitamin'));
});
