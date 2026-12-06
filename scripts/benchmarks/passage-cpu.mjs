// CPU time per selectPassages call on a 50,000-character page built from
// SciFact long pages, for two copies of src/research/passages.js run call by
// call in alternation (Workers Free allows 10 ms CPU per request).
//   node passage-cpu.mjs dev-sample.json out.json --reference <passages.js> [--current <passages.js>] [--runs 300]
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildPage} from './passages.mjs';

export const PAGE_CHARACTERS=50000,WARMUP=30,RUNS=300;

// The page and one query (with the pair's first evidence sentence as quote) per included pair.
export function cpuPage(sample,characters=PAGE_CHARACTERS){
 let text='';const calls=[];
 for(const pair of sample.pairs){
  if(text.length>=characters)break;
  text+=buildPage(pair,'long').content+'\n\n';
  calls.push({query:pair.claim,quote:pair.gold.sentences[pair.gold.rationale[0]]});
 }
 if(text.length<characters)throw new Error('Sample too small for a '+characters+'-character page');
 return {text:text.slice(0,characters),calls};
}
export function cpuScenarios(page){
 return [{name:'query',calls:page.calls.map(c=>({text:page.text,query:c.query}))},{name:'query_quote',calls:page.calls.map(c=>({text:page.text,query:c.query,quote:c.quote}))}];
}
const quantile=(xs,p)=>{const s=[...xs].sort((a,b)=>a-b);return s[Math.min(s.length-1,Math.ceil(p*s.length)-1)];};
const r4=x=>Math.round(x*1e4)/1e4;

// modules: [{name, selectPassages, selection?}], the first is the reference.
// selection is passed to selectPassages only when set.
export function measureSelectionCpu({modules,scenarios,runs=RUNS,warmup=WARMUP}){
 const result={runs,warmup,scenarios:{}};
 for(const scenario of scenarios){
  const call=(m,i)=>{const c=scenario.calls[i%scenario.calls.length];const before=process.cpuUsage();m.selectPassages(c.text,c.query,{max_passages:3,...(c.quote?{quote:c.quote}:{}),...(m.selection?{selection:m.selection}:{})});const d=process.cpuUsage(before);return (d.user+d.system)/1000;};
  for(let i=0;i<warmup;i++)for(const m of modules)call(m,i);
  const times=modules.map(()=>[]);
  for(let i=0;i<runs;i++)modules.forEach((m,j)=>times[j].push(call(m,i)));
  const stats=Object.fromEntries(modules.map((m,j)=>[m.name,{median_ms:r4(quantile(times[j],0.5)),p90_ms:r4(quantile(times[j],0.9))}]));
  const reference=stats[modules[0].name].median_ms;
  result.scenarios[scenario.name]={modules:stats,ratio_of_medians:Object.fromEntries(modules.slice(1).map(m=>[m.name,r4(stats[m.name].median_ms/reference)]))};
 }
 return result;
}
export async function loadSelection(path,i){return (await import(pathToFileURL(resolve(path)).href+'?m='+i)).selectPassages;}

if(process.argv[1]?.endsWith('passage-cpu.mjs')){
 const argv=process.argv.slice(2),flag=name=>{const i=argv.indexOf(name);if(i<0)return undefined;const v=argv[i+1];if(!v)throw new Error(name+' requires a value');argv.splice(i,2);return v;};
 const referencePath=flag('--reference'),currentPath=flag('--current')??'src/research/passages.js',runs=Number(flag('--runs')??RUNS);
 const [input,output]=argv;
 if(!input||!output||!referencePath||!(runs>0))throw new Error('Usage: passage-cpu.mjs dev-sample.json out.json --reference passages.js [--current passages.js] [--runs 300]');
 const page=cpuPage(JSON.parse(readFileSync(input,'utf8')));
 const modules=[{name:'reference',path:referencePath,selectPassages:await loadSelection(referencePath,0)},{name:'current',path:currentPath,selectPassages:await loadSelection(currentPath,1)}];
 const result={schema:1,benchmark:'passage-selection-cpu',page_characters:page.text.length,queries:page.calls.length,modules:modules.map(m=>({name:m.name,path:m.path})),...measureSelectionCpu({modules,scenarios:cpuScenarios(page),runs})};
 for(const [name,s] of Object.entries(result.scenarios))console.log(name+': reference median '+s.modules.reference.median_ms+' ms (p90 '+s.modules.reference.p90_ms+'), current median '+s.modules.current.median_ms+' ms (p90 '+s.modules.current.p90_ms+'), ratio '+s.ratio_of_medians.current);
 writeFileSync(output,JSON.stringify(result,null,1)+'\n');
}
