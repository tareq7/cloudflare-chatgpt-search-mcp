// Orders search results for passage verification so likely primary sources are
// read first. These are explainable heuristics over the URL and the query: they
// only reorder candidates (never drop one), and the reasons are reported with
// each verified source. They do not assess accuracy.
import {sourceKind} from '../core/source-kind.js';
import {registrableDomain} from '../core/source-identity.js';

const STOP_WORDS=new Set(['the','and','for','with','from','that','this','what','how','are','was','were','who','why','when','www','com','org','net','html','htm','php','aspx','les','des','une','pour','dans','sur','avec','est']);
// Known authorities and their registrable domains. Only these earn the
// "domain_named_in_query" bonus: a label that merely matches a query word
// (iana-support.com, iana.net) proves nothing about who owns the domain.
const NAMED_DOMAINS=Object.freeze({
 iana:['iana.org'],ietf:['ietf.org','rfc-editor.org'],rfc:['rfc-editor.org','ietf.org'],w3c:['w3.org'],whatwg:['whatwg.org'],icann:['icann.org'],
 ecma:['ecma-international.org'],ecmascript:['ecma-international.org','tc39.es'],tc39:['tc39.es'],unicode:['unicode.org'],iso:['iso.org'],
 nist:['nist.gov'],nvd:['nist.gov'],cve:['cve.org','mitre.org','nist.gov'],osv:['osv.dev'],sec:['sec.gov'],edgar:['sec.gov'],gleif:['gleif.org'],
 oecd:['oecd.org'],imf:['imf.org'],wto:['wto.org'],eurostat:['europa.eu'],npm:['npmjs.com'],pypi:['pypi.org'],python:['python.org'],
 kubernetes:['kubernetes.io'],nodejs:['nodejs.org'],mdn:['mozilla.org'],cloudflare:['cloudflare.com'],arxiv:['arxiv.org'],pubmed:['nih.gov'],crossref:['crossref.org'],doi:['doi.org']
});
const KIND_SCORE=Object.freeze({government_domain:2,intergovernmental_domain:2,academic_domain:1,scholarly_metadata_domain:1});
const NON_PRODUCTION_HOST=/^(?:dev|develop|staging|stage|test|testing|beta|preview|demo|sandbox|qa)\d*$/;
// Folds a simple plural so "domains" matches "domain".
const fold=t=>t.length>4&&t.endsWith('s')&&!t.endsWith('ss')?t.slice(0,-1):t;
const words=text=>(String(text||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]);

export function queryTerms(queries){
 const terms=new Set();
 for(const q of queries||[])for(const w of words(q))if(w.length>=3&&!STOP_WORDS.has(w))terms.add(w);
 return terms;
}

// {score, reasons} for one search result. Higher is read first.
export function verificationPriority(row,terms){
 let host,path;
 try{const u=new URL(row?.url);host=u.hostname.toLowerCase().replace(/\.$/,'');path=decodeURIComponent(u.pathname);}catch{return {score:-10,reasons:['invalid_url']};}
 const identity=registrableDomain(host),registrable=identity.registrable_domain||host;
 const suffix=identity.public_suffix?'.'+identity.public_suffix:'';
 const label=registrable.endsWith(suffix)?registrable.slice(0,registrable.length-suffix.length).split('.').pop():registrable.split('.')[0];
 const reasons=[];let score=0,matchedSnippet=false;
 // The query names a known authority that owns this domain (IANA -> iana.org).
 const foldedTerms=new Set([...terms].map(fold));
 const named=[...terms].some(t=>(NAMED_DOMAINS[t]||[]).includes(registrable));
 if(named){score+=3;reasons.push('domain_named_in_query');}
 // A domain label equal to a query word is a weak hint only.
 else if([...terms].includes(label)){score+=1;reasons.push('domain_label_matches_query');}
 const kind=sourceKind(host);
 if(KIND_SCORE[kind]){score+=KIND_SCORE[kind];reasons.push(kind);}
 // A primary-source bonus needs the page to be about the query. An empty
 // snippet cannot show that, so the bonus is reduced rather than removed.
 if(score>0){
  const snippet=((row.title||'')+' '+(row.content||'')).trim();
  const text=new Set(words(snippet).map(fold));
  const matched=[...foldedTerms].filter(t=>text.has(t)).length;
  if(!snippet){score=Math.max(1,score-1);reasons.push('snippet_empty');}
  else if(matched<Math.min(2,foldedTerms.size)){score=0;reasons.length=0;reasons.push('primary_signal_without_query_terms');}
  else matchedSnippet=true;
 }
 // A URL that repeats most of the query is often a generated copy of other pages.
 const pathTerms=new Set(words(path).map(fold));
 const echoed=[...foldedTerms].filter(t=>pathTerms.has(t)).length;
 if(!named&&!(KIND_SCORE[kind]&&matchedSnippet)&&foldedTerms.size>=3&&echoed>=3&&echoed/foldedTerms.size>=0.6){score-=2;reasons.push('url_repeats_query');}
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
