// Expands templates.json over entities.json into queries.json, in search order
// (round = entity rank, then class order, then language).
//   node scripts/benchmarks/source-choice-real/queries.mjs
import {readFileSync,writeFileSync} from 'node:fs';

const here=name=>new URL(name,import.meta.url);
export const LANGUAGES=Object.freeze(['en','ar','fr']);
export const caseId=(qid,language)=>qid+'-'+language;

export function expandQueries(entities,templates){
 const classes=Object.keys(templates.templates),rows=[];
 for(const e of entities.entities){
  const t=templates.templates[e.class];
  if(!t)throw new Error('No template for class '+e.class);
  for(const language of LANGUAGES){
   if(!t[language]?.includes('{label}'))throw new Error('Template '+e.class+'/'+language+' needs {label}');
   const label=e.labels[language].trim().replace(/\s+/g,' ');
   rows.push({id:caseId(e.qid,language),qid:e.qid,class:e.class,round:e.rank,language,query:t[language].replace('{label}',label)});
  }
 }
 const classOrder=c=>classes.indexOf(c);
 return rows.sort((a,b)=>a.round-b.round||classOrder(a.class)-classOrder(b.class)||LANGUAGES.indexOf(a.language)-LANGUAGES.indexOf(b.language));
}

if(process.argv[1]?.endsWith('queries.mjs')){
 const entities=JSON.parse(readFileSync(here('entities.json'),'utf8')),templates=JSON.parse(readFileSync(here('templates.json'),'utf8'));
 const queries=expandQueries(entities,templates);
 writeFileSync(here('queries.json'),JSON.stringify({schema:1,generated_from:['entities.json','templates.json'],count:queries.length,queries},null,1)+'\n');
 console.log(queries.length+' queries');
}
