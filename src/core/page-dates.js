// Publication and modification dates read from a page's own metadata.
//
// Ported from PR69 (f2fe8c5) and adapted: the two dates are extracted and
// reported independently. A page that declares only dateModified still reports
// it, and a modified date is never derived from, replaced by, or dropped
// together with the published date. These are publisher claims, not verified
// facts. Work is bounded: a few JSON-LD blocks of limited size, a fixed list of
// meta tags and at most 128 candidate <time> elements, classified conservatively.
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
 const found={published:[],modified:[]};
 const blocks=$('script[type="application/ld+json"]').slice(0,MAX_JSONLD_BLOCKS).toArray();
 let visited=0;
 const walk=(node,depth)=>{
  if(!node||typeof node!=='object'||depth>4||++visited>MAX_NODES)return;
  if(Array.isArray(node)){for(const x of node){if(visited>=MAX_NODES)break;walk(x,depth+1);}return;}
  {const d=toDay(node.datePublished);if(d)found.published.push(d);}
  {const d=toDay(node.dateModified);if(d)found.modified.push(d);}
  if(node['@graph'])walk(node['@graph'],depth+1);
  if(node.mainEntity)walk(node.mainEntity,depth+1);
 };
 for(const block of blocks){
  const text=$(block).text();
  if(!text||text.length>MAX_JSONLD_CHARS)continue;
  try{walk(JSON.parse(text),0);}catch{/* Invalid JSON-LD is ignored. */}

 }
 return found;
}
// One pass over relevant meta tags, preserving repeated declarations in document order.
function metaTags($){
 const tags=new Map();
 const allowed=new Set([...PUBLISHED_META,...MODIFIED_META].map(([a,v])=>a+'\0'+v.toLowerCase()));
 for(const m of $('meta').toArray())for(const attr of ['property','name','itemprop']){
  const key=attr+'\0'+String(m.attribs?.[attr]||'').toLowerCase();
  if(!allowed.has(key))continue;
  if(!tags.has(key))tags.set(key,[]);
  tags.get(key).push(m);
 }
 return tags;
}
// Every valid declared day, in priority order; the first is the one reported.
function metaDates(tags,pairs){
 const out=[];
 for(const [attr,value] of pairs){
  for(const m of tags.get(attr+'\0'+value.toLowerCase())||[]){
   const day=toDay(m.attribs.content||m.attribs.datetime);
   if(day)out.push({date:day,basis:'meta:'+value});
  }
 }
 return out;
}

// A generic <time> denotes a date/time, not necessarily publication. Use
// explicit schema attributes or the immediately preceding bounded label only.
// Do not infer publication from a neighbouring event, comment or navigation date.
const MODIFIED_LABEL=/(?:^|[^\p{L}\p{N}])(?:last\s+(?:revised|updated|modified)|revised(?:\s+on)?|updated(?:\s+on)?|modified(?:\s+on)?|derni[eè]re\s+mise\s+[àa]\s+jour|mis[e]?\s+[àa]\s+jour(?:\s+le)?|modifi[ée](?:\s+le)?|(?:آ|أ|ا)خر\s+تحديث|تاريخ\s+(?:التحديث|التعديل)|تم\s+التحديث(?:\s+في)?)[\s:：–—-]*$/iu;
const PUBLISHED_LABEL=/(?:^|[^\p{L}\p{N}])(?:published(?:\s+(?:on|date))?|publication(?:\s+date)?|posted(?:\s+on)?|publication\s+date|date\s+of\s+publication|publi[ée](?:\s+le)?|date\s+de\s+publication|تاريخ\s+النشر|(?:نشر|نُشر)(?:\s+في)?)[\s:：–—-]*$/iu;
function timeKind($,node){
 const el=$(node);
 const prop=String(el.attr('itemprop')||'').toLowerCase().split(/\s+/);
 const published=prop.includes('datepublished'),modified=prop.includes('datemodified');
 if(published&&modified)return null;
 if(published||modified)return published?'published':'modified';
 // Other schema dates (e.g. startDate) have a different meaning.
 if(prop.some(Boolean))return null;
 const classify=label=>{
  const text=String(label||'').slice(-160).normalize('NFKC').replace(/\s+/g,' ').trim();
  const p=PUBLISHED_LABEL.test(text),m=MODIFIED_LABEL.test(text);
  return p===m?null:p?'published':'modified';
 };
 const classifyAttribute=raw=>{
  const label=String(raw||'').slice(0,160).trim();
  const direct=classify(label);
  if(direct)return direct;
  // An accessible name can contain the actual displayed date after its
  // semantic cue. Require a date-like suffix, never just arbitrary prose.
  const displayed=el.text().trim();
  if(displayed&&label.endsWith(displayed)){
   const kind=classify(label.slice(0,-displayed.length));
   if(kind)return kind;
  }
  const firstDigit=label.search(/\p{N}/u);
  if(firstDigit>0)return classify(label.slice(0,firstDigit));
  return null;
 };
 const explicit=[el.attr('aria-label'),el.attr('title')].map(classifyAttribute).filter(Boolean);
 if(explicit.length)return explicit.every(x=>x===explicit[0])?explicit[0]:null;
 // Walk only immediate preceding siblings, allowing a label wrapped in
 // a span/strong and at most two inline wrapper levels around the time.
 // Never cross a previous time element (which belongs to another date).
 let cursor=node;
 for(let depth=0;cursor&&depth<3;depth++){
  let label='';
  for(let sibling=cursor.prev,n=0;sibling&&n<3;sibling=sibling.prev,n++){
   if(sibling.type==='comment')continue;
   if(sibling.type==='tag'&&!['span','strong','b','em','i','label'].includes(sibling.name))break;
   if(sibling.type==='tag'&&$(sibling).find('time').length)break;
   if(sibling.type!=='text'&&sibling.type!=='tag')break;
   label=String(sibling.type==='text'?sibling.data:$(sibling).text()).slice(-160)+label;
   if(label.length>160){label=label.slice(-160);break;}
  }
  const kind=classify(label);
  if(kind)return kind;
  const parent=cursor.parent;
  if(!parent||!['span','strong','b','em','i','label'].includes(parent.name))break;
  cursor=parent;
 }
 return null;
}
function htmlTimeDates($){
 const found={published:[],modified:[]};
 // Exclude clearly marked comments, navigation and embedded widgets.
 const unrelated='nav,aside,footer,[role="navigation"],[role="comment"],[itemprop="comment"],[itemtype$="/Comment"],.comment,.comments,.comment-list,.comment-thread,.widget,.embedded-content,[id^="comment-"]';
 for(const node of $('article time[datetime],main time[datetime]').slice(0,128).toArray()){
  const el=$(node);
  if(el.closest(unrelated).length||el.parents('article').length>1)continue;
  const kind=timeKind($,node);
  if(!kind)continue;
  const day=toDay($(node).attr('datetime'));
  if(day)found[kind].push({date:day,basis:'html_time_element'});

 }
 return found;
}

// Call before scripts are removed from the document (JSON-LD lives in <script>).
// Returns null when the page declares no date at all; otherwise each of
// published_date and modified_date is a day string or null, with its own basis in
// date_evidence.
export function extractPageDates($,headers){
 const ld=$?jsonLdDates($):{published:[],modified:[]};
 const tags=$?metaTags($):null,times=$?htmlTimeDates($):{published:[],modified:[]};
 // Candidates in priority order: JSON-LD, meta tags, then a labelled <time>. The first is
 // reported; a different day from another page-declared source is kept as a conflict.
 const candidates=(days,meta,times)=>[...days.map(date=>({date,basis:'json_ld'})),...(tags?metaDates(tags,meta):[]),...times];
 const declared={published:candidates(ld.published,PUBLISHED_META,times.published),modified:candidates(ld.modified,MODIFIED_META,times.modified)};
 let published=declared.published[0]||null,modified=declared.modified[0]||null;
 if(!modified){const day=toDay(headers?.get?.('last-modified'));if(day)modified={date:day,basis:'http_last_modified'};}
 if(!published&&!modified)return null;
 const evidence={published,modified,note:'Dates are what the page or server declares; they are not independently verified.'};
 // A modified date before the published date is reported as declared, and flagged.
 if(published&&modified&&modified.date<published.date)evidence.modified_before_published=true;
 const conflicts=dateConflicts({published,modified},[...declared.published.map(c=>({field:'published',...c})),...declared.modified.map(c=>({field:'modified',...c}))]);
 if(conflicts.length)evidence.conflicts=conflicts;
 return {published_date:published?.date||null,modified_date:modified?.date||null,date_evidence:evidence};
}
// Page-declared values that disagree with the reported day of their field, one per day and
// basis. Server Last-Modified is not a page declaration and is never a conflict.
export function dateConflicts(reported,candidates){
 const out=[],seen=new Set();
 for(const c of candidates){
  const key=c.field+'\0'+c.date+'\0'+c.basis;
  if(!c.date||c.basis==='http_last_modified'||c.date===reported[c.field]?.date||seen.has(key))continue;
  seen.add(key);out.push({field:c.field,date:c.date,basis:c.basis});

 }
 return out;
}
