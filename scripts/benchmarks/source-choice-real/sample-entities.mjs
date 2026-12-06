// Samples organisations for the real source-choice set from Wikidata.
//   node scripts/benchmarks/source-choice-real/sample-entities.mjs [--per-class 10] [--pool pool.json]
// For each class the SPARQL query below returns items that are not dissolved
// (no P576), have an official website (P856) and labels in English, Arabic and
// French. Eligibility rules, applied mechanically:
//  - every P856 is an http(s) URL at a site root (path "/" or empty, or a single
//    language segment such as /en or /fr-ca), so the registrable domain of the
//    website belongs to the organisation rather than to a shared host;
//  - no P856 registrable domain is shared with another item of the pool (all
//    classes together), for the same reason;
//  - no label (English, Arabic or French, compared case-insensitively) is shared
//    with another item of the pool, so a query names one organisation (several
//    ministries are labelled just "Ministry of Health");
//  - an item that matches several classes is kept in the first class listed.
// Eligible items are ordered by SHA-256 of the QID and the first --per-class are
// written to entities.json with their labels and P856 values. --pool reuses a
// saved Wikidata response instead of querying again; the response used for the
// committed sample is summarised (counts per rule) in entities.json.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {loadPublicSuffixList,registrableDomainOfUrl} from './psl.mjs';

const here=name=>new URL(name,import.meta.url);
export const ENTITIES_PATH=here('entities.json');
const ENDPOINT='https://query.wikidata.org/sparql';
const USER_AGENT='cloudflare-chatgpt-search-mcp source-choice-real benchmark (https://github.com/tareq7/cloudflare-chatgpt-search-mcp)';

export const CLASSES=Object.freeze([
 {id:'central_bank',description:'central bank (Q66344)',match:'?item wdt:P31 wd:Q66344.'},
 {id:'statistics_office',description:'statistical service (Q480242)',match:'?item wdt:P31 wd:Q480242.'},
 {id:'health_authority',description:'ministry of health (Q1519799) or national public health institute (Q6979657)',match:'VALUES ?type {wd:Q1519799 wd:Q6979657} ?item wdt:P31 ?type.'},
 {id:'standards_body',description:'standards organization (Q1328899)',match:'?item wdt:P31 wd:Q1328899.'},
 {id:'intergovernmental_organisation',description:'intergovernmental organization (Q245065)',match:'?item wdt:P31 wd:Q245065.'},
 {id:'university',description:'university (Q3918)',match:'?item wdt:P31 wd:Q3918.'},
 {id:'open_source_project',description:'open-source software (Q1130645) or free software (Q341)',match:'VALUES ?type {wd:Q1130645 wd:Q341} ?item wdt:P31 ?type.'},
 {id:'listed_company',description:'item with a stock exchange (P414)',match:'?item wdt:P414 ?exchange.'}
]);

export function sparqlFor(cls){
 return 'SELECT DISTINCT ?item ?site ?en ?ar ?fr WHERE { '+cls.match+' ?item wdt:P856 ?site. '+
  '?item rdfs:label ?en. FILTER(LANG(?en)="en") ?item rdfs:label ?ar. FILTER(LANG(?ar)="ar") ?item rdfs:label ?fr. FILTER(LANG(?fr)="fr") '+
  'FILTER NOT EXISTS { ?item wdt:P576 [] } }';
}

async function queryClass(cls){
 const url=ENDPOINT+'?format=json&query='+encodeURIComponent(sparqlFor(cls));
 for(let attempt=1;;attempt++){
  const response=await fetch(url,{headers:{'user-agent':USER_AGENT,accept:'application/sparql-results+json'}});
  if(response.ok)return (await response.json()).results.bindings;
  if(attempt>=3||![429,500,502,503,504].includes(response.status))throw new Error('Wikidata query for '+cls.id+' failed: HTTP '+response.status);
  await new Promise(r=>setTimeout(r,attempt*10000));
 }
}

export const sha256=text=>createHash('sha256').update(String(text)).digest('hex');
const LANGUAGE_SEGMENT=/^\/?(?:[a-z]{2}(?:[-_][a-z]{2})?\/?)?$/i;
export function atSiteRoot(site){
 let u;try{u=new URL(site);}catch{return false;}
 return (u.protocol==='https:'||u.protocol==='http:')&&!u.search&&LANGUAGE_SEGMENT.test(u.pathname);
}

// pool: {classId: bindings[]} as returned by Wikidata. Pure, so tests can run it on a small pool.
export function sampleEntities(pool,suffixList,{perClass=10}={}){
 const items=new Map(),counts={};
 for(const cls of CLASSES){
  counts[cls.id]={returned:0,duplicate_of_earlier_class:0,site_not_at_root:0,shared_registrable_domain:0,ambiguous_label:0,eligible:0,sampled:0};
  for(const b of pool[cls.id]||[]){
   const qid=b.item.value.split('/').pop();
   const prior=items.get(qid);
   if(prior&&prior.class!==cls.id){continue;}
   const e=prior||{qid,class:cls.id,labels:{en:b.en.value,ar:b.ar.value,fr:b.fr.value},p856:[]};
   if(!e.p856.includes(b.site.value))e.p856.push(b.site.value);
   items.set(qid,e);
  }
 }
 // Count items (not rows) per class, and items that also matched a later class.
 const seenIn=new Map();
 for(const cls of CLASSES)for(const b of pool[cls.id]||[]){const qid=b.item.value.split('/').pop();if(!seenIn.has(qid))seenIn.set(qid,new Set());seenIn.get(qid).add(cls.id);}
 for(const [qid,classes] of seenIn){for(const c of classes){counts[c].returned++;if(c!==items.get(qid).class)counts[c].duplicate_of_earlier_class++;}}
 const domainOwners=new Map();
 for(const e of items.values()){
  e.p856.sort();
  e.registrable_domains=[...new Set(e.p856.map(s=>{try{return registrableDomainOfUrl(s,suffixList);}catch{return null;}}).filter(Boolean))].sort();
  for(const d of e.registrable_domains){if(!domainOwners.has(d))domainOwners.set(d,new Set());domainOwners.get(d).add(e.qid);}
 }
 const labelKey=(lang,label)=>lang+':'+label.trim().toLowerCase(),labelOwners=new Map();
 for(const e of items.values())for(const [lang,label] of Object.entries(e.labels)){const k=labelKey(lang,label);labelOwners.set(k,(labelOwners.get(k)||0)+1);}
 const sample=[];
 for(const cls of CLASSES){
  const eligible=[];
  for(const e of items.values()){
   if(e.class!==cls.id)continue;
   if(!e.p856.every(atSiteRoot)){counts[cls.id].site_not_at_root++;continue;}
   if(e.registrable_domains.some(d=>domainOwners.get(d).size>1)){counts[cls.id].shared_registrable_domain++;continue;}
   if(Object.entries(e.labels).some(([lang,label])=>labelOwners.get(labelKey(lang,label))>1)){counts[cls.id].ambiguous_label++;continue;}
   eligible.push({...e,sha256:sha256(e.qid)});
  }
  eligible.sort((a,b)=>a.sha256.localeCompare(b.sha256));
  counts[cls.id].eligible=eligible.length;
  const picked=eligible.slice(0,perClass);counts[cls.id].sampled=picked.length;
  picked.forEach((e,i)=>sample.push({qid:e.qid,class:e.class,rank:i+1,qid_sha256:e.sha256,labels:e.labels,p856:e.p856,registrable_domains:e.registrable_domains}));
 }
 return {sample,counts};
}

if(process.argv[1]?.endsWith('sample-entities.mjs')){
 const argv=process.argv.slice(2),arg=name=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:undefined;};
 const perClass=Number(arg('--per-class')||10),poolPath=arg('--pool'),savePool=arg('--save-pool');
 if(!Number.isInteger(perClass)||perClass<1)throw new Error('--per-class needs a positive integer');
 let pool,retrieved;
 if(poolPath){({pool,retrieved}=JSON.parse(readFileSync(poolPath,'utf8')));}
 else{pool={};retrieved=new Date().toISOString();for(const cls of CLASSES)pool[cls.id]=await queryClass(cls);}
 if(savePool)writeFileSync(savePool,JSON.stringify({retrieved,pool})+'\n');
 const suffixList=await loadPublicSuffixList();
 const {sample,counts}=sampleEntities(pool,suffixList,{perClass});
 const out={
  schema:1,
  source:'Wikidata Query Service ('+ENDPOINT+')',
  retrieved,
  pool_sha256:sha256(JSON.stringify(pool)),
  per_class:perClass,
  ordering:'SHA-256 of the QID, ascending, within each class',
  classes:CLASSES.map(c=>({id:c.id,description:c.description,sparql:sparqlFor(c)})),
  counts,
  entities:sample
 };
 writeFileSync(ENTITIES_PATH,JSON.stringify(out,null,1)+'\n');
 for(const c of CLASSES)console.log(c.id+': '+JSON.stringify(counts[c.id]));
}
