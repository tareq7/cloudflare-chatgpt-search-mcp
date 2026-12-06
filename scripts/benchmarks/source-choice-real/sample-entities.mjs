// Samples organisations for the real source-choice set from Wikidata.
//   node scripts/benchmarks/source-choice-real/sample-entities.mjs [--per-class 20] [--pool pool.json] [--save-pool pool.json]
// Re-derive entities.json from the committed response:
//   node scripts/benchmarks/source-choice-real/sample-entities.mjs --pool scripts/benchmarks/source-choice-real/wikidata-pool.json.gz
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
// Protocol v2 (after the pilot, see templates.json): each language has its own
// sample. English: every eligible item. Arabic and French: eligible items for
// which that language is an official language (P37) of the item itself or of
// its country (P17).
// Within each class and language, items are ordered by SHA-256 of the QID and
// the first --per-class are sampled. --pool reuses a saved Wikidata response
// instead of querying again; entities.json records its digest and retrieval time.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {writeFileAtomic} from '../../lib/atomic-write.mjs';
import {gunzipSync} from 'node:zlib';
// The Wikidata response used for entities.json (CC0), committed so the sample can be re-derived.
export const POOL_PATH=new URL('wikidata-pool.json.gz',import.meta.url);
export const readPool=path=>{const bytes=readFileSync(path);return JSON.parse((String(path).endsWith('.gz')?gunzipSync(bytes):bytes).toString('utf8'));};
import {loadPublicSuffixList,registrableDomainOfUrl} from './psl.mjs';

const here=name=>new URL(name,import.meta.url);
export const ENTITIES_PATH=here('entities.json');
const ENDPOINT='https://query.wikidata.org/sparql';
const USER_AGENT='cloudflare-chatgpt-search-mcp source-choice-real benchmark (https://github.com/tareq7/cloudflare-chatgpt-search-mcp)';
export const LANGUAGES=Object.freeze(['en','ar','fr']);
export const LANGUAGE_ITEMS=Object.freeze({en:'Q1860',ar:'Q13955',fr:'Q150'});
// Languages whose sample requires the language to be official for the item or its country.
export const OFFICIAL_LANGUAGE_RULE=Object.freeze(['ar','fr']);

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
// Official languages (P37) of the item or of its country (P17), limited to
// en/ar/fr, for a batch of pool items.
export function languageSparqlFor(qids){
 return 'SELECT DISTINCT ?item ?lang WHERE { VALUES ?item {'+qids.map(q=>'wd:'+q).join(' ')+'} VALUES ?lang {'+Object.values(LANGUAGE_ITEMS).map(q=>'wd:'+q).join(' ')+'} '+
  '{ ?item wdt:P37 ?lang } UNION { ?item wdt:P17 ?country. ?country wdt:P37 ?lang } }';
}
const LANGUAGE_BATCH=200;

async function query(sparql,what){
 const url=ENDPOINT+'?format=json&query='+encodeURIComponent(sparql);
 for(let attempt=1;;attempt++){
  const response=await fetch(url,{headers:{'user-agent':USER_AGENT,accept:'application/sparql-results+json'}});
  // A query timeout can arrive as a 200 response whose JSON is cut off: retry it like a 5xx.
  if(response.ok){try{return JSON.parse(await response.text()).results.bindings;}catch(error){if(attempt>=3)throw new Error('Wikidata query for '+what+' returned incomplete JSON: '+error.message);}}
  else if(attempt>=3||![429,500,502,503,504].includes(response.status))throw new Error('Wikidata query for '+what+' failed: HTTP '+response.status);
  await new Promise(r=>setTimeout(r,attempt*10000));
 }
}

export const sha256=text=>createHash('sha256').update(String(text)).digest('hex');
const LANGUAGE_SEGMENT=/^\/?(?:[a-z]{2}(?:[-_][a-z]{2})?\/?)?$/i;
export function atSiteRoot(site){
 let u;try{u=new URL(site);}catch{return false;}
 return (u.protocol==='https:'||u.protocol==='http:')&&!u.search&&LANGUAGE_SEGMENT.test(u.pathname);
}
const qidOf=binding=>binding.item.value.split('/').pop();

// pool: {classId: bindings[]} and languages: [{item, lang}] bindings as returned
// by Wikidata. Pure, so tests can run it on a small pool.
export function sampleEntities(pool,languages,suffixList,{perClass=20}={}){
 const items=new Map(),counts={};
 for(const cls of CLASSES){
  counts[cls.id]={returned:0,duplicate_of_earlier_class:0,site_not_at_root:0,shared_registrable_domain:0,ambiguous_label:0,eligible:0,sampled:{}};
  for(const b of pool[cls.id]||[]){
   const qid=qidOf(b),prior=items.get(qid);
   if(prior&&prior.class!==cls.id)continue;
   const e=prior||{qid,class:cls.id,labels:{en:b.en.value,ar:b.ar.value,fr:b.fr.value},p856:[],official_languages:[]};
   if(!e.p856.includes(b.site.value))e.p856.push(b.site.value);
   items.set(qid,e);
  }
 }
 const codeOf=Object.fromEntries(Object.entries(LANGUAGE_ITEMS).map(([code,q])=>[q,code]));
 for(const b of languages){
  const e=items.get(qidOf(b)),code=codeOf[b.lang.value.split('/').pop()];
  if(e&&code&&!e.official_languages.includes(code))e.official_languages.push(code);
 }
 const seenIn=new Map();
 for(const cls of CLASSES)for(const b of pool[cls.id]||[]){const qid=qidOf(b);if(!seenIn.has(qid))seenIn.set(qid,new Set());seenIn.get(qid).add(cls.id);}
 for(const [qid,classes] of seenIn)for(const c of classes){counts[c].returned++;if(c!==items.get(qid).class)counts[c].duplicate_of_earlier_class++;}
 const domainOwners=new Map();
 for(const e of items.values()){
  e.p856.sort();e.official_languages.sort((a,b)=>LANGUAGES.indexOf(a)-LANGUAGES.indexOf(b));
  e.registrable_domains=[...new Set(e.p856.map(s=>{try{return registrableDomainOfUrl(s,suffixList);}catch{return null;}}).filter(Boolean))].sort();
  for(const d of e.registrable_domains){if(!domainOwners.has(d))domainOwners.set(d,new Set());domainOwners.get(d).add(e.qid);}
 }
 const labelKey=(lang,label)=>lang+':'+label.trim().toLowerCase(),labelOwners=new Map();
 for(const e of items.values())for(const [lang,label] of Object.entries(e.labels)){const k=labelKey(lang,label);labelOwners.set(k,(labelOwners.get(k)||0)+1);}
 const entities=new Map(),samples=Object.fromEntries(LANGUAGES.map(l=>[l,[]]));
 for(const cls of CLASSES){
  const eligible=[];
  for(const e of items.values()){
   if(e.class!==cls.id)continue;
   if(!e.p856.every(atSiteRoot)){counts[cls.id].site_not_at_root++;continue;}
   if(e.registrable_domains.some(d=>domainOwners.get(d).size>1)){counts[cls.id].shared_registrable_domain++;continue;}
   if(Object.entries(e.labels).some(([lang,label])=>labelOwners.get(labelKey(lang,label))>1)){counts[cls.id].ambiguous_label++;continue;}
   eligible.push({...e,qid_sha256:sha256(e.qid)});
  }
  eligible.sort((a,b)=>a.qid_sha256.localeCompare(b.qid_sha256));
  counts[cls.id].eligible=eligible.length;
  for(const language of LANGUAGES){
   const pool=OFFICIAL_LANGUAGE_RULE.includes(language)?eligible.filter(e=>e.official_languages.includes(language)):eligible;
   const picked=pool.slice(0,perClass);
   counts[cls.id].sampled[language]=picked.length;counts[cls.id]['eligible_'+language]=pool.length;
   picked.forEach((e,i)=>{samples[language].push({qid:e.qid,class:e.class,rank:i+1});entities.set(e.qid,e);});
  }
 }
 const list=[...entities.values()].sort((a,b)=>CLASSES.findIndex(c=>c.id===a.class)-CLASSES.findIndex(c=>c.id===b.class)||a.qid_sha256.localeCompare(b.qid_sha256))
  .map(e=>({qid:e.qid,class:e.class,qid_sha256:e.qid_sha256,labels:e.labels,p856:e.p856,registrable_domains:e.registrable_domains,official_languages:e.official_languages}));
 return {entities:list,samples,counts};
}

if(process.argv[1]?.endsWith('sample-entities.mjs')){
 const argv=process.argv.slice(2),arg=name=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:undefined;};
 const perClass=Number(arg('--per-class')||20),poolPath=arg('--pool'),savePool=arg('--save-pool');
 if(!Number.isInteger(perClass)||perClass<1)throw new Error('--per-class needs a positive integer');
 let saved={};
 if(poolPath)saved=readPool(poolPath);
 if(!saved.pool){saved.retrieved=new Date().toISOString();saved.pool={};for(const cls of CLASSES)saved.pool[cls.id]=await query(sparqlFor(cls),cls.id);}
 if(!saved.languages){
  saved.languages_retrieved=new Date().toISOString();saved.languages=[];
  const qids=[...new Set(Object.values(saved.pool).flat().map(qidOf))].sort();
  for(let i=0;i<qids.length;i+=LANGUAGE_BATCH)saved.languages.push(...await query(languageSparqlFor(qids.slice(i,i+LANGUAGE_BATCH)),'official languages, batch '+(i/LANGUAGE_BATCH+1)));
 }
 if(savePool)writeFileAtomic(savePool,JSON.stringify(saved)+'\n');
 const suffixList=await loadPublicSuffixList();
 const {entities,samples,counts}=sampleEntities(saved.pool,saved.languages,suffixList,{perClass});
 const out={
  schema:2,
  protocol_version:2,
  source:'Wikidata Query Service ('+ENDPOINT+')',
  retrieved:saved.retrieved,
  languages_retrieved:saved.languages_retrieved,
  pool_sha256:sha256(JSON.stringify(saved.pool)),
  languages_sha256:sha256(JSON.stringify(saved.languages)),
  per_class:perClass,
  ordering:'SHA-256 of the QID, ascending, within each class and language',
  language_rule:'en: every eligible item; ar, fr: eligible items for which the language is an official language (P37) of the item or of its country (P17)',
  classes:CLASSES.map(c=>({id:c.id,description:c.description,sparql:sparqlFor(c)})),
  language_sparql:languageSparqlFor(['<pool items, '+LANGUAGE_BATCH+' per query>']).replace('wd:<','<'),
  counts,
  samples,
  entities
 };
 writeFileAtomic(ENTITIES_PATH,JSON.stringify(out,null,1)+'\n');
 for(const c of CLASSES)console.log(c.id+': '+JSON.stringify(counts[c.id]));
}
