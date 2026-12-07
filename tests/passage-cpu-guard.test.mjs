import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {selectPassages,sentenceSegments,inOrder,PASSAGE_SELECTION} from '../src/research/passages.js';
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
const selectAll=text=>SEGMENT_QUERIES.map(query=>selectPassages(text,query,{selection:PASSAGE_SELECTION}));
// The work of selectAll(text), and its results, checked after counting so they add no work.
const measure=text=>{let results;const work=countWork(()=>{results=selectAll(text);});return {work,results};};

// The results of selectAll on the generated pages, the same at every length used here (12,500 to
// 200,000 characters): f07556c, the selector before the CPU fix, gives the same on every page
// and length, so a selector that skips work cannot pass the work counts. Pages with hits give the
// passages [start, end, matched terms] of each query, and the SHA-256 of the JSON of all results
// (statuses, flags and excerpts); the others give no passage.
const NO_PASSAGES=SEGMENT_QUERIES.map((_,i)=>({passages:[],quote_status:'not_requested',quote_excerpt_status:'not_requested',source_flags:[],query_term_count:[5,8][i],minimum_matching_terms:[2,4][i],retrieval_method:'overlapping_lexical_passages',not_entailment_verification:true}));
const WITH_PASSAGES={
 mixed_short_lines:{passages:[[0,882,5],[603,1497,5],[1225,2122,5]],sha256:'a3cc69e890f67d6743033a65f88f45e2612fa1a572dc821453c60c5a4c71566a'},
 dense_hits:{passages:[[0,883,4],[624,1507,4],[1248,2131,4]],sha256:'54eff45d46da171c9195d02861c9ab36269032624f8e14aa52a3ee3f84dab1c7'},
};
const sha256=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const assertResults=(name,results)=>{
 const expected=WITH_PASSAGES[name];
 if(!expected)return assert.deepEqual(results,NO_PASSAGES,name);
 for(const r of results)assert.deepEqual(r.passages.map(p=>[p.start,p.end,p.matched_terms,p.fallback_match??false]),expected.passages.map(p=>[...p,false]),name);
 assert.equal(sha256(results),expected.sha256,name);
};
const tokenPages=[['mixed_short_lines',n=>mixedShortLines(n)],['dense_hits',n=>segmentPages(n).dense_hits],['words_without_hits',n=>'lorem ipsum dolor.\n'.repeat(Math.ceil(n/19)).slice(0,n)]];

test('passage selection work: a page of segments that give no token costs the same at any length',()=>{
 for(const name of ['punct_space','one_char_lines']){
  const s=measure(segmentPages(25000)[name]),l=measure(segmentPages(50000)[name]),small=s.work,large=l.work;
  assert.deepEqual(large,small,name);
  // Query tokenization and the injection scan only: no segment, window or substring per segment.
  assert.ok(large.slices<=10&&large.matches<=60,name+': '+JSON.stringify(large));
  assertResults(name,s.results);assertResults(name,l.results);
 }
});

test('passage selection work: pages with tokens grow linearly with their length',()=>{
 for(const [name,page] of tokenPages){
  const s=measure(page(25000)),l=measure(page(50000)),small=s.work,large=l.work;
  assertResults(name,s.results);assertResults(name,l.results);
  assert.ok(large.work<=2.1*small.work,name+': '+small.work+' then '+large.work);
  // Per query, at most one substring per segment (the one-pass tokenization) and one per
  // chosen passage, plus query tokenization.
  const text=page(50000),{n}=sentenceSegments(text);
  assert.ok(large.slices<=SEGMENT_QUERIES.length*(n+3)+10,name+': '+large.slices+' slices for '+n+' segments');
 }
});

// Work at 12,500 to 200,000 characters, doubling. Linear work costs the same per added character
// at every length; n log n work costs up to (log n + 3)/(log n + 2), about 1.06 times, more per
// added character at each doubling, which the 2.1 times bound above allows. Measured on these
// pages, the ratio is 0.989 to 1.014 and the work per segment and query 8.27 to 13.07.
const PER_CHARACTER_GROWTH=1.02,PER_SEGMENT_WORK=14;
test('passage selection work: pages with tokens cost no more per added character at greater lengths',()=>{
 const lengths=[12500,25000,50000,100000,200000];
 for(const [name,page] of tokenPages){
  const work=lengths.map(length=>{
   const text=page(length),{work,results}=measure(text),{n}=sentenceSegments(text);
   assertResults(name,results);
   assert.ok(work.work<=PER_SEGMENT_WORK*SEGMENT_QUERIES.length*n,name+' at '+length+': '+work.work+' work for '+n+' segments');
   return work.work;
  });
  // Work per character added from lengths[i-1] to lengths[i].
  const added=i=>(work[i]-work[i-1])/(lengths[i]-lengths[i-1]);
  for(let i=2;i<lengths.length;i++)assert.ok(added(i)<=PER_CHARACTER_GROWTH*added(i-1),name+': '+JSON.stringify(work));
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
 // The whole result (statuses, flags, excerpts) as given by f07556c.
 assert.equal(sha256(r),'409f39adef711dad270415faa21ba5a2a1107d5582b0757524baa8f83b38ea7b');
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

test('sentence segments: storage grows with the number of segments, not with the page length',()=>{
 // A 1,000,000-character page without a sentence end (1,667 pieces of at most 600 characters), one
 // with a few sentences, and one of 100,000 segments (the arrays grow from 1,024 entries).
 const words='lorem ipsum dolor sit amet ';
 const pages=[[words.repeat(Math.ceil(1e6/words.length)).slice(0,1e6),1667],['First. Second! '+'x'.repeat(1e6)+' Third?',1669],['. '.repeat(100000),100000],['',0],['a',1]];
 for(const [text,segments] of pages){
  const s=sentenceSegments(text),label=text.length+' characters';
  assert.equal(s.n,segments,label);
  // Every array holds the n segments, in a buffer of at most twice that or 1,024 entries.
  for(const a of [s.start,s.end,s.flags]){
   assert.equal(a.length,s.n,label);
   assert.ok(a.buffer.byteLength<=a.BYTES_PER_ELEMENT*Math.max(Math.min(text.length,1024),2*s.n),label+': '+a.buffer.byteLength+' bytes for '+s.n+' segments');
  }
  if(text.length>=1e6)assert.ok(s.start.buffer.byteLength+s.end.buffer.byteLength+s.flags.buffer.byteLength<text.length/50,label);
  assert.deepEqual(scanned(text),referenceSegments(text),label);
 }
});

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

// A deterministic non-monotonic candidate order exposes eager sorting, even when
// tokenization and substring counts remain identical. Only consume three results.
test('lazy candidate order bounds comparator work when selecting three passages',()=>{
 for(const n of [1024,4096,16384]){
  let state=7;
  const candidates=Array.from({length:n},(_,i)=>({i,rank:(state=(Math.imul(state,1664525)+1013904223)>>>0)}));
  const cmp=(a,b)=>b.rank-a.rank||a.i-b.i;
  const expected=[...candidates].sort(cmp).slice(0,3);
  let comparisons=0;
  const got=[];
  for(const candidate of inOrder(candidates,(a,b)=>{comparisons++;return cmp(a,b);})){
   got.push(candidate);if(got.length===3)break;
  }
  assert.deepEqual(got,expected);
  assert.ok(comparisons<=2*n+6*Math.ceil(Math.log2(n)),comparisons+' comparisons for '+n+' candidates');
 }
});
