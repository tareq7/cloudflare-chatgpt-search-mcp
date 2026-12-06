// Expands templates.json over the per-language samples in entities.json into
// queries.json, in search order (round = rank within class and language, then
// class order, then language).
//   node scripts/benchmarks/source-choice-real/queries.mjs
import {readFileSync} from 'node:fs';
import {writeFileAtomic} from '../../lib/atomic-write.mjs';

const here=name=>new URL(name,import.meta.url);
export const LANGUAGES=Object.freeze(['en','ar','fr']);
export const caseId=(qid,language)=>qid+'-'+language;

export function expandQueries(entities,templates){
 const classes=Object.keys(templates.templates),rows=[],byQid=new Map(entities.entities.map(e=>[e.qid,e]));
 for(const language of LANGUAGES)for(const s of entities.samples[language]){
  const e=byQid.get(s.qid),t=templates.templates[s.class];
  if(!e||!t)throw new Error('No entity or template for '+s.qid+' ('+s.class+')');
  if(!t[language]?.includes('{label}'))throw new Error('Template '+s.class+'/'+language+' needs {label}');
  const label=e.labels[language].trim().replace(/\s+/g,' ');
  rows.push({id:caseId(e.qid,language),qid:e.qid,class:s.class,round:s.rank,language,query:t[language].replace('{label}',label)});
 }
 const classOrder=c=>classes.indexOf(c);
 return rows.sort((a,b)=>a.round-b.round||classOrder(a.class)-classOrder(b.class)||LANGUAGES.indexOf(a.language)-LANGUAGES.indexOf(b.language));
}

if(process.argv[1]?.endsWith('queries.mjs')){
 const entities=JSON.parse(readFileSync(here('entities.json'),'utf8')),templates=JSON.parse(readFileSync(here('templates.json'),'utf8'));
 const queries=expandQueries(entities,templates);
 writeFileAtomic(here('queries.json'),JSON.stringify({schema:1,generated_from:['entities.json','templates.json'],count:queries.length,queries},null,1)+'\n');
 console.log(queries.length+' queries');
}
