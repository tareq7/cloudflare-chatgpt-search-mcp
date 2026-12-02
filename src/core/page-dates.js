// Publication and modification dates read from a page's own metadata.
//
// Ported from PR69 (f2fe8c5) and adapted: the two dates are extracted and
// reported independently. A page that declares only dateModified still reports
// it, and a modified date is never derived from, replaced by, or dropped
// together with the published date. These are publisher claims, not verified
// facts. Work is bounded: a few JSON-LD blocks of limited size, a fixed list of
// meta tags and one <time> element.
import {utcDay} from './search-quality.js';

const MAX_JSONLD_BLOCKS=8,MAX_JSONLD_CHARS=100000,MAX_NODES=200;
const PUBLISHED_META=[
 ['property','article:published_time'],['name','article:published_time'],['name','citation_publication_date'],['name','citation_date'],
 ['name','dc.date.issued'],['name','dcterms.issued'],['name','pubdate'],['name','publish-date'],
 ['name','parsely-pub-date'],['name','sailthru.date'],['itemprop','datePublished'],['property','og:published_time']
];
const MODIFIED_META=[['property','article:modified_time'],['name','article:modified_time'],['property','og:updated_time'],['name','dcterms.modified'],['name','last-modified'],['itemprop','dateModified']];
// One day of tolerance for publishers ahead of UTC; anything later is ignored.
const notFuture=day=>day&&day<=new Date(Date.now()+86400000).toISOString().slice(0,10)?day:null;
// citation_* tags often use YYYY/MM/DD; normalize that form before parsing.
const slashDate=s=>s.replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?=$|[T ])/,(_,y,m,d)=>y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0'));
const toDay=raw=>typeof raw==='string'&&raw.length<=80?notFuture(utcDay(slashDate(raw.trim()))):null;

// datePublished and dateModified are read from separate properties and settle
// independently: finding one never stops the search for the other. dateCreated
// is not a publication date and is not used.
function jsonLdDates($){
 const found={published:null,modified:null};
 const blocks=$('script[type="application/ld+json"]').slice(0,MAX_JSONLD_BLOCKS).toArray();
 let visited=0;
 const walk=(node,depth)=>{
  if(!node||typeof node!=='object'||depth>4||++visited>MAX_NODES)return;
  if(Array.isArray(node)){for(const x of node)walk(x,depth+1);return;}
  if(!found.published){const d=toDay(node.datePublished);if(d)found.published=d;}
  if(!found.modified){const d=toDay(node.dateModified);if(d)found.modified=d;}
  if(node['@graph'])walk(node['@graph'],depth+1);
  if(node.mainEntity)walk(node.mainEntity,depth+1);
 };
 for(const block of blocks){
  const text=$(block).text();
  if(!text||text.length>MAX_JSONLD_CHARS)continue;
  try{walk(JSON.parse(text),0);}catch{/* Invalid JSON-LD is ignored. */}
  if(found.published&&found.modified)break;
 }
 return found;
}
function metaDate($,pairs){
 for(const [attr,value] of pairs){
  const el=$('meta').filter((_,m)=>String($(m).attr(attr)||'').toLowerCase()===value.toLowerCase()).first();
  const day=toDay(el.attr('content')||el.attr('datetime'));
  if(day)return {date:day,basis:'meta:'+value};
 }
 return null;
}

// Call before scripts are removed from the document (JSON-LD lives in <script>).
// Returns null when the page declares no date at all; otherwise each of
// published_date and modified_date is a day string or null, with its own basis in
// date_evidence.
export function extractPageDates($,headers){
 const ld=$?jsonLdDates($):{published:null,modified:null};
 let published=ld.published?{date:ld.published,basis:'json_ld'}:$?metaDate($,PUBLISHED_META):null;
 if(!published&&$){
  const time=$('article time[datetime],main time[datetime]').first();
  const day=toDay(time.attr('datetime'));
  if(day)published={date:day,basis:'html_time_element'};
 }
 let modified=ld.modified?{date:ld.modified,basis:'json_ld'}:$?metaDate($,MODIFIED_META):null;
 if(!modified){const day=toDay(headers?.get?.('last-modified'));if(day)modified={date:day,basis:'http_last_modified'};}
 if(!published&&!modified)return null;
 const evidence={published,modified,note:'Dates are what the page or server declares; they are not independently verified.'};
 // A modified date before the published date is reported as declared, and flagged.
 if(published&&modified&&modified.date<published.date)evidence.modified_before_published=true;
 return {published_date:published?.date||null,modified_date:modified?.date||null,date_evidence:evidence};
}
