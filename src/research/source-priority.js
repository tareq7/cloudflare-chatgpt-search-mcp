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
// Spellings of one authority that tokenize differently: "Node.js", "node js"
// and "node-js" are joined to "nodejs", and a bare "node" folds to it too.
const JOINED_NAMES=[[/\bnode[\s._-]*js\b/gu,'nodejs']];
const ALIASES=Object.freeze({node:'nodejs'});
const KIND_SCORE=Object.freeze({government_domain:2,intergovernmental_domain:2,academic_domain:1,scholarly_metadata_domain:1});
const NON_PRODUCTION_HOST=/^(?:dev|develop|staging|stage|test|testing|beta|preview|demo|sandbox|qa)\d*$/;
const named=key=>Object.hasOwn(NAMED_DOMAINS,key)?NAMED_DOMAINS[key]:[];
// Comparison key: an alias, Latin diacritics and a simple plural are folded so
// "Node"/"Node.js", "Québec"/"Quebec" and "domains"/"domain" match. Authority
// names are not plural-folded ("kubernetes").
const fold=t=>{
 let k=String(t).replace(/[^\p{L}\p{N}]/gu,'');k=Object.hasOwn(ALIASES,k)?ALIASES[k]:k;
 if(/^\p{Script=Latin}+$/u.test(k))k=k.normalize('NFD').replace(/\p{M}/gu,'');
 return !Object.hasOwn(NAMED_DOMAINS,k)&&k.length>4&&k.endsWith('s')&&!k.endsWith('ss')?k.slice(0,-1):k;
};
// Raw and folded forms are both kept; either may match.
const forms=t=>new Set([t,fold(t)]);
const words=text=>{
 let s=String(text||'').normalize('NFKC').toLowerCase();
 for(const [re,joined] of JOINED_NAMES)s=s.replace(re,joined);
 return s.match(/[\p{L}\p{N}]+/gu)||[];
};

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
 const reasons=[];let score=0;
 // One entry per distinct query term (by folded key), holding all its forms.
 const termForms=new Map();
 for(const t of terms||[]){const k=fold(t);termForms.set(k,new Set([...(termForms.get(k)||[]),...forms(t)]));}
 const matches=found=>[...termForms.values()].filter(f=>[...f].some(x=>found.has(x))).length;
 const formsOf=list=>new Set(list.flatMap(w=>[...forms(w)]));
 // The query names a known authority that owns this domain (IANA -> iana.org).
 const isNamed=[...termForms.values()].some(f=>[...f].some(t=>named(t).includes(registrable)));
 // A domain label equal to a query word is a weak hint only.
 const labelMatch=!isNamed&&matches(new Set([label,...forms(label)]))>0;
 const kind=sourceKind(host);
 // Every bonus needs the page to be about the query: at least two query terms
 // (or all of them) in the title or snippet. A missing snippet shows nothing,
 // so the domain alone never raises a result.
 const snippet=((row.title||'')+' '+(row.content||'')).trim();
 const matched=snippet?matches(formsOf(words(snippet))):0;
 const relevant=matched>0&&matched>=Math.min(2,termForms.size);
 if(isNamed||labelMatch||KIND_SCORE[kind]){
  if(relevant){
   if(isNamed){score+=3;reasons.push('domain_named_in_query');}
   else if(labelMatch){score+=1;reasons.push('domain_label_matches_query');}
   if(KIND_SCORE[kind]){score+=KIND_SCORE[kind];reasons.push(kind);}
  }else reasons.push('primary_signal_without_query_terms',...(snippet?[]:['snippet_empty']));
 }
 // A URL that repeats most of the query is often a generated copy of other
 // pages. A domain that shows relevance and is named by the query, is
 // institutional, or whose registrable label is a query term (ir.tesla.com for
 // "Tesla ...") is exempt: official sites use descriptive paths too (D02).
 // Lookalikes are not exempt: their label (iana-support) is not a query term.
 const echoed=matches(formsOf(words(path)));
 if(!((isNamed||labelMatch||KIND_SCORE[kind])&&relevant)&&termForms.size>=3&&echoed>=3&&echoed/termForms.size>=0.6){score-=2;reasons.push('url_repeats_query');}
 const first=host.split('.')[0];
 if(host!==registrable&&NON_PRODUCTION_HOST.test(first)){score-=1;reasons.push('non_production_host');}
 return {score,reasons};
}

// Score each search angle independently: combining partial token matches
// across unrelated queries must not manufacture evidence of relevance.
// A positive signal needs support in at least one complete angle; when no
// angle supports a bonus, retain the strongest observed penalty.
export function priorityForQueries(row,queries){
 const angles=[...new Set((queries||[]).filter(Boolean))];
 const scores=(angles.length?angles:['']).map(q=>verificationPriority(row,queryTerms([q])));
 const positive=scores.filter(s=>s.score>0);
 return (positive.length?positive.sort((a,b)=>b.score-a.score):scores.sort((a,b)=>a.score-b.score))[0];
}
// Stable order: priority first, then the search ranking.
export function rankForVerification(rows,queries){
 return (rows||[]).map((row,index)=>({row,index,...priorityForQueries(row,queries)}))
  .sort((a,b)=>b.score-a.score||a.index-b.index);
}

// Identifies the scoring policy. A priority stored under another policy is
// stale and must be recomputed. Besides the version, the fingerprint covers the
// tables and the scores of fixed probes, so a rule change that forgets to bump
// the version still invalidates stored priorities.
const POLICY_VERSION=4;
const POLICY_PROBES=[
 ['IANA reserved domains','https://www.iana.org/domains/reserved','IANA reserved domains',''],
 ['IANA reserved domains list','https://www.iana.org/iana-reserved-domains-list','',''],
 ['IANA reserved domains list','https://www.iana.org/iana-reserved-domains-list','Contact us',''],
 ['health vaccines schedule','https://health.gov/vaccines','Vaccine schedule',''],
 ['national health vaccination schedule','https://health.gov/national-health-vaccination-schedule','',''],
 ['national health vaccination schedule','https://example.com/national-health-vaccination-schedule','National health vaccination schedule',''],
 ['vaccine schedule','https://vaccines.gov/schedule','Vaccines','Schedule'],
 ['Node.js release schedule','https://nodejs.org/en/about/previous-releases','Node releases','Release schedule'],
 ['Québec vaccination calendrier','https://www.quebec.ca/sante','Vaccination au Quebec','Calendrier'],
 ['research staging','https://staging.research.mit.edu/x','Research staging',''],
 // D02: a relevant domain whose label is a query term keeps its descriptive path.
 ['Tesla Q3 2025 vehicle deliveries press release','https://ir.tesla.com/press-release/tesla-third-quarter-2025-production-deliveries','Tesla Third Quarter 2025 Production, Deliveries','Tesla press release: in Q3 2025 we delivered vehicles.']
];
const fnv1a=text=>{let h=0x811c9dc5;for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}return h.toString(16).padStart(8,'0');};
export const PRIORITY_POLICY='source-priority/'+POLICY_VERSION+'#'+fnv1a(JSON.stringify([
 NAMED_DOMAINS,ALIASES,KIND_SCORE,[...STOP_WORDS],NON_PRODUCTION_HOST.source,JOINED_NAMES.map(([re,j])=>[re.source,j]),
 POLICY_PROBES.map(([q,url,title,content])=>verificationPriority({url,title,content},queryTerms([q])))
]));
