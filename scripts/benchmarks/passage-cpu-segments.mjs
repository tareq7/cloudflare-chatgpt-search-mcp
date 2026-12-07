// CPU time per selectPassages call on 50,000-character pages made of very short segments
// (sentence ends or line breaks every few characters), for two copies of
// src/research/passages.js run call by call in alternation. Unlike passage-cpu.mjs it needs no
// SciFact sample: every page is generated. Guard: at most 1.20 times the reference median in
// every scenario (docs/passage-selection.md, section 9).
//   node passage-cpu-segments.mjs (--reference <passages.js> | --reference-commit <rev>) [--current <passages.js>] [--runs 300] [--out out.json]
// --reference-commit extracts src/ of that commit with git archive into a temporary directory.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,symlinkSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {measureSelectionCpu,loadSelection,CPU_GUARD,RUNS} from './passage-cpu.mjs';

export const SEGMENT_PAGE_CHARACTERS=50000;
export const SEGMENT_QUERIES=Object.freeze(['protein cell study results alpha','protein cell study results alpha signaling pathway mice']);
// Short lines from a fixed vocabulary (query terms among them) with a fixed-seed generator:
// 0 to 4 words, ending with a period, an exclamation mark or nothing; one line in ten is empty.
export function mixedShortLines(characters=SEGMENT_PAGE_CHARACTERS,seed=42){
 const words=['alpha','beta','gamma','delta','cell','protein','study','results','x','a','of','the'];
 let state=seed>>>0,out='';
 const next=()=>(state=(Math.imul(state,1664525)+1013904223)>>>0)/2**32;
 while(out.length<characters){
  const line=[];for(let i=1+Math.floor(next()*4);i>0;i--)line.push(words[Math.floor(next()*words.length)]);
  const r=next();out+=(r<0.1?'':line.join(' ')+(r<0.4?'.':r<0.5?'!':''))+'\n';
 }
 return out.slice(0,characters);
}
const repeatTo=(unit,characters)=>unit.repeat(Math.ceil(characters/unit.length)).slice(0,characters);
// punct_space, one_char_lines and mixed_short_lines are the D14 regression inputs; dense_hits has
// a query hit in every segment; punct_space_frequent_quote quotes text found at every segment.
export function segmentPages(characters=SEGMENT_PAGE_CHARACTERS){
 return {punct_space:repeatTo('. ',characters),one_char_lines:repeatTo('a\n',characters),mixed_short_lines:mixedShortLines(characters),dense_hits:repeatTo('protein cell study alpha.\n',characters)};
}
export function segmentScenarios(characters=SEGMENT_PAGE_CHARACTERS){
 const pages=segmentPages(characters);
 return [
  ...Object.entries(pages).map(([name,text])=>({name,calls:SEGMENT_QUERIES.map(query=>({text,query}))})),
  {name:'punct_space_frequent_quote',calls:SEGMENT_QUERIES.map(query=>({text:pages.punct_space,query,quote:'. .'}))},
 ];
}
// A copy of src/ (and package.json, for the module type) at rev, resolving packages from this checkout.
export function extractRevision(rev){
 const dir=mkdtempSync(join(tmpdir(),'passages-ref-'));
 execFileSync('tar',['-x','-C',dir],{input:execFileSync('git',['archive','--format=tar',rev,'src','package.json'],{maxBuffer:1<<28})});
 symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'dir');
 return {dir,path:join(dir,'src/research/passages.js')};
}

if(process.argv[1]?.endsWith('passage-cpu-segments.mjs')){
 const argv=process.argv.slice(2),flag=name=>{const i=argv.indexOf(name);if(i<0)return undefined;const v=argv[i+1];if(!v)throw new Error(name+' requires a value');argv.splice(i,2);return v;};
 const commit=flag('--reference-commit'),extracted=commit?extractRevision(commit):null;
 const referencePath=flag('--reference')??extracted?.path,currentPath=flag('--current')??'src/research/passages.js',runs=Number(flag('--runs')??RUNS),output=flag('--out');
 if(!referencePath||!(runs>0)||argv.length)throw new Error('Usage: passage-cpu-segments.mjs (--reference passages.js | --reference-commit rev) [--current passages.js] [--runs 300] [--out out.json]');
 try{
  const modules=[{name:'reference',path:referencePath,selectPassages:await loadSelection(referencePath,0)},{name:'current',path:currentPath,selectPassages:await loadSelection(currentPath,1)}];
  const result={schema:1,benchmark:'passage-selection-cpu-segments',page_characters:SEGMENT_PAGE_CHARACTERS,reference_commit:commit??null,modules:modules.map(m=>({name:m.name,path:m.path})),...measureSelectionCpu({modules,scenarios:segmentScenarios(),runs})};
  for(const [name,s] of Object.entries(result.scenarios))console.log(name+': reference median '+s.modules.reference.median_ms+' ms (p90 '+s.modules.reference.p90_ms+'), current median '+s.modules.current.median_ms+' ms (p90 '+s.modules.current.p90_ms+'), ratio '+s.ratio_of_medians.current+' '+(s.ratio_of_medians.current<=CPU_GUARD?'pass':'FAIL'));
  result.max_ratio=Math.max(...Object.values(result.scenarios).map(s=>s.ratio_of_medians.current));
  console.log('max ratio '+result.max_ratio+' (guard '+CPU_GUARD+'): '+(result.max_ratio<=CPU_GUARD?'pass':'FAIL'));
  if(result.max_ratio>CPU_GUARD)process.exitCode=1;
  if(output)writeFileSync(output,JSON.stringify(result,null,1)+'\n');
 }finally{if(extracted)rmSync(extracted.dir,{recursive:true,force:true});}
}
