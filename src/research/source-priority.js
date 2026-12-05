// Orders search results for passage verification so likely primary sources are
// read first. These are explainable heuristics over the URL and the query: they
// only reorder candidates (never drop one), and the reasons are reported with
// each verified source. They do not assess accuracy.
import {sourceKind} from '../core/source-kind.js';
import {registrableDomain} from '../core/source-identity.js';

const STOP_WORDS=new Set(['the','and','for','with','from','that','this','what','how','are','was','were','who','why','when','www','com','org','net','html','htm','php','aspx','les','des','une','pour','dans','sur','avec','est']);
// Organisations whose official domain is not their name or acronym.
const NAMED_DOMAINS=Object.freeze({w3c:['w3.org'],rfc:['ietf.org','rfc-editor.org']});
const KIND_SCORE=Object.freeze({government_domain:2,intergovernmental_domain:2,academic_domain:1,scholarly_metadata_domain:1});
const NON_PRODUCTION_HOST=/^(?:dev|develop|staging|stage|test|testing|beta|preview|demo|sandbox|qa)\d*$/;
// Folds a simple plural so "domains" matches "domain".
const fold=t=>t.length>4&&t.endsWith('s')&&!t.endsWith('ss')?t.slice(0,-1):t;
const words=text=>(String(text||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]);

export function queryTerms(queries){
 const terms=new Set();
 for(const q of queries||[])for(const w of words(q))if(w.length>=3&&!STOP_WORDS.has(w))terms.add(fold(w));
 return terms;
}

// {score, reasons} for one search result. Higher is read first.
export function verificationPriority(row,terms){
 let host,path;
 try{const u=new URL(row?.url);host=u.hostname.toLowerCase().replace(/\.$/,'');path=decodeURIComponent(u.pathname);}catch{return {score:-10,reasons:['invalid_url']};}
 const identity=registrableDomain(host),registrable=identity.registrable_domain||host;
 const suffix=identity.public_suffix?'.'+identity.public_suffix:'';
 const label=registrable.endsWith(suffix)?registrable.slice(0,registrable.length-suffix.length).split('.').pop():registrable.split('.')[0];
 const reasons=[];let score=0;
 // The query names the organisation that owns the domain (IANA -> iana.org).
 const named=[...terms].some(t=>label===t||label.split('-')[0]===t||(NAMED_DOMAINS[t]||[]).includes(registrable));
 if(named){score+=3;reasons.push('domain_named_in_query');}
 const kind=sourceKind(host);
 if(KIND_SCORE[kind]){score+=KIND_SCORE[kind];reasons.push(kind);}
 // A primary-source bonus needs the page to be about the query.
 if(score>0){
  const text=new Set(words((row.title||'')+' '+(row.content||'')).map(fold));
  const matched=[...terms].filter(t=>text.has(t)).length;
  if(matched<Math.min(2,terms.size)){score=0;reasons.length=0;reasons.push('primary_signal_without_query_terms');}
 }
 // A URL that repeats most of the query is often a generated copy of other pages.
 const pathTerms=new Set(words(path).map(fold));
 const echoed=[...terms].filter(t=>pathTerms.has(t)).length;
 if(!named&&terms.size>=3&&echoed>=3&&echoed/terms.size>=0.6){score-=2;reasons.push('url_repeats_query');}
 const first=host.split('.')[0];
 if(host!==registrable&&NON_PRODUCTION_HOST.test(first)){score-=1;reasons.push('non_production_host');}
 return {score,reasons};
}

// Stable order: priority first, then the search ranking.
export function rankForVerification(rows,queries){
 const terms=queryTerms(queries);
 return (rows||[]).map((row,index)=>({row,index,...verificationPriority(row,terms)}))
  .sort((a,b)=>b.score-a.score||a.index-b.index);
}
