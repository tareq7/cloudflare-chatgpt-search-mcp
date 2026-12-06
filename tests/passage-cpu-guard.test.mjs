import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPassages,sentenceSegments,PASSAGE_SELECTION} from '../src/research/passages.js';
import {segmentPages,segmentScenarios,mixedShortLines,SEGMENT_QUERIES} from '../scripts/benchmarks/passage-cpu-segments.mjs';
import {measureSelectionCpu} from '../scripts/benchmarks/passage-cpu.mjs';

// CPU regression guard for sentence-window passage selection on pages of very short segments
// (docs/passage-selection.md, section 9). It counts work instead of timing it, so it cannot be
// flaky: substrings (String.prototype.slice) and regular expression matches
// (RegExp.prototype.exec, which matchAll, match and test call once per match) are the
// allocations that grew with the number of segments. Before the fix (f07556c) a
// 50,000-character page of '. ' cost 50,000 slices and 150,022 matches, twice as many as the
// 25,000-character page.
function countWork(task){
 const slice=String.prototype.slice,exec=RegExp.prototype.exec;let slices=0,matches=0;
 String.prototype.slice=function(...args){slices++;return slice.apply(this,args);};
 RegExp.prototype.exec=function(s){matches++;return exec.call(this,s);};
 try{task();}finally{String.prototype.slice=slice;RegExp.prototype.exec=exec;}
 return {slices,matches,work:slices+matches};
}
const selectAll=text=>{for(const query of SEGMENT_QUERIES)selectPassages(text,query,{selection:PASSAGE_SELECTION});};

test('passage selection work: a page of segments that give no token costs the same at any length',()=>{
 for(const name of ['punct_space','one_char_lines']){
  const small=countWork(()=>selectAll(segmentPages(25000)[name])),large=countWork(()=>selectAll(segmentPages(50000)[name]));
  assert.deepEqual(large,small,name);
  // Query tokenization and the injection scan only: no segment, window or substring per segment.
  assert.ok(large.slices<=10&&large.matches<=60,name+': '+JSON.stringify(large));
 }
});

test('passage selection work: pages with tokens grow linearly with their length',()=>{
 const pages=[['mixed_short_lines',n=>mixedShortLines(n)],['dense_hits',n=>segmentPages(n).dense_hits],['words_without_hits',n=>'lorem ipsum dolor.\n'.repeat(Math.ceil(n/19)).slice(0,n)]];
 for(const [name,page] of pages){
  const small=countWork(()=>selectAll(page(25000))),large=countWork(()=>selectAll(page(50000)));
  assert.ok(large.work<=2.1*small.work,name+': '+small.work+' then '+large.work);
  // Per query, at most one substring per segment (the one-pass tokenization) and one per
  // chosen passage, plus query tokenization.
  const text=page(50000),{n}=sentenceSegments(text);
  assert.ok(large.slices<=SEGMENT_QUERIES.length*(n+3)+10,name+': '+large.slices+' slices for '+n+' segments');
 }
});

test('passage selection work: windows without a hit are not kept, and the result is unchanged',()=>{
 // One matching sentence among 20,000 one-character lines.
 const lines='a\n'.repeat(10000),text=lines+'Protein cell study results.\n'+lines;
 const {work}=countWork(()=>selectPassages(text,SEGMENT_QUERIES[0],{selection:PASSAGE_SELECTION}));
 assert.ok(work<=200,'work '+work);
 // The window of the first segment that reaches the sentence (the earliest start ranks first),
 // then the first window 600 characters later, as before the fix.
 const r=selectPassages(text,SEGMENT_QUERIES[0],{selection:PASSAGE_SELECTION});
 assert.deepEqual(r.passages.map(p=>[p.start,p.end,p.matched_terms]),[[19128,20027,4],[19728,20627,4]]);
 assert.ok(text.slice(19128,20027).endsWith('Protein cell study results.'));
});

// The sentence-end regular expression of f07556c, the reference for the code unit scanner.
function referenceSegments(content){
 const segments=[],STEP=600;
 const push=(start,end)=>{
  while(start<end&&/\s/u.test(content[start]))start++;
  if(end-start<=STEP){if(end>start)segments.push([start,end,false,false]);return;}
  for(let a=start;a<end;){const b=Math.min(end,(Math.floor(a/STEP)+1)*STEP);segments.push([a,b,true,a>start]);a=b;}
 };
 let from=0;
 for(const m of content.matchAll(/[.!?]+[)\]"'\u2019\u201d]*|[\u3002\uff01\uff1f]|\n/gu)){
  if(!(m[0]==='\n'||/^[\u3002\uff01\uff1f]$/u.test(m[0])||/\s/u.test(content[m.index+m[0].length]||'')))continue;
  const end=m.index+m[0].length;push(from,m[0]==='\n'?m.index:end);from=end;
 }
 push(from,content.length);
 return segments;
}
const scanned=content=>{const s=sentenceSegments(content),out=[];for(let k=0;k<s.n;k++)out.push([s.start[k],s.end[k],!!(s.flags[k]&1),!!(s.flags[k]&2)]);return out;};

test('sentence segments: the code unit scanner finds the sentence ends of the regular expression',()=>{
 // Every UTF-16 code unit after a period (a sentence end only before whitespace) and at a
 // segment start (whitespace is skipped).
 let probe='';for(let c=0;c<65536;c++){const ch=String.fromCharCode(c);probe+='a.'+ch+'b\n'+ch+'c. ';}
 assert.deepEqual(scanned(probe),referenceSegments(probe));
 let state=7;const next=()=>(state=(Math.imul(state,1664525)+1013904223)>>>0)/2**32;
 const parts=['.','!','?','...','?!',')',']','"',"'",'\u2019','\u201d','\u3002','\uff01','\uff1f','\n','\r\n',' ','\t','\u00a0','\u3000','\ufeff','\u2028','a','word','\u03a3','\u0301','\u{1f600}','\ud800','\u0000','x'.repeat(700)];
 for(let i=0;i<2000;i++){
  let text='';for(let k=Math.floor(next()*40);k>0;k--)text+=parts[Math.floor(next()*parts.length)];
  assert.deepEqual(scanned(text),referenceSegments(text),JSON.stringify(text));
 }
 for(const text of Object.values(segmentPages(5000)))assert.deepEqual(scanned(text),referenceSegments(text));
});

test('passage-cpu-segments: the scenarios are deterministic and the harness times both modules',()=>{
 assert.equal(mixedShortLines(),mixedShortLines());
 const scenarios=segmentScenarios(2000);
 assert.deepEqual(scenarios.map(s=>s.name),['punct_space','one_char_lines','mixed_short_lines','dense_hits','punct_space_frequent_quote']);
 for(const s of scenarios)for(const c of s.calls)assert.equal(c.text.length,2000);
 const result=measureSelectionCpu({modules:[{name:'reference',selectPassages},{name:'current',selectPassages}],scenarios,runs:2,warmup:1});
 for(const s of scenarios)for(const m of ['reference','current'])assert.ok(result.scenarios[s.name].modules[m].median_ms>=0,s.name+' '+m);
});
