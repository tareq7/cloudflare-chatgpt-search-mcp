// Source URL identity for merging and deduplicating evidence. Two URLs are one source
// only when they differ by routing details the URL parser already normalizes (host
// case, default port), a fragment, or proven tracking parameters. Every other query
// byte is identity: signed URLs (X-Amz-Signature, sig, token) break when parameters are
// reordered, decoded or re-encoded, so the query is never reserialized.

// Click identifiers and campaign tags only. A bare `ref` is not tracking: GitHub and
// GitLab use ?ref= to select a branch or tag.
const TRACKING=new Set(['fbclid','gclid','gbraid','wbraid','dclid','msclkid','mc_cid','mc_eid','ref_src']);
const paramName=pair=>{const name=pair.split('=',1)[0];try{return decodeURIComponent(name.replace(/\+/g,' '));}catch{return name;}};
const isTracking=pair=>{const name=paramName(pair).toLowerCase();return name.startsWith('utm_')||TRACKING.has(name);};

// href: a serialized URL without a fragment. Removes tracking pairs and leaves the
// remaining pairs exactly as they are, in their order.
export function withoutTracking(href){
 const at=href.indexOf('?');if(at<0)return href;
 const pairs=href.slice(at+1).split('&'),kept=pairs.filter(p=>!isTracking(p));
 return kept.length===pairs.length?href:href.slice(0,at)+(kept.some(Boolean)?'?'+kept.join('&'):'');
}

// Explicit version and edition identity stated by a URL: /v2/, /docs/3.x/, /3.11/,
// /en/stable/, /blob/main/, enterprise-server@3.10, ?version=2, ?edition=enterprise.
// Bare numbers count only where documentation or a Git ref is addressed, so /2024/05/
// in a news path or /copy/12 is not a version. A false positive only keeps two copies
// apart, so release channels and edition names count in any path.
const VERSION=/^(?:v\d+(?:\.\d+)*(?:-?(?:alpha|beta|rc|preview)\.?\d*|[a-z]+\d+)?|\d+(?:\.(?:\d+|x))+)$/;
const CHANNEL=new Set(['stable','latest','current','dev','devel','development','nightly','next','canary','beta','alpha','preview','lts','master','main','trunk','unstable','edge']);
const EDITION=new Set(['enterprise','community','ee','ce','oss','enterprise-server','enterprise-cloud','self-managed','self-hosted']);
const BOOK_EDITION=/^(?:\d+(?:st|nd|rd|th)-edition|edition-\d+)$/;
const DOCS=new Set(['docs','doc','documentation','manual','reference','api','library','guide','guides','blob','tree','raw']);
const DOCS_HOST=/^(?:docs?|developers?|devdocs|learn|manual)\.|\.readthedocs\.(?:io|org)$/;
const LOCALE=/^[a-z]{2}(?:[-_][a-z]{2,4})?$/;
const VERSION_PARAMS=new Set(['version','ver','v','release','rev','revision','oldid','branch','tag','ref','api-version','apiversion']);
const EDITION_PARAMS=new Set(['edition','flavor']);
const decoded=s=>{try{return decodeURIComponent(s.replace(/\+/g,' ')).toLowerCase();}catch{return s.toLowerCase();}};

export function versionIdentity(href){
 let u;try{u=new URL(href);}catch{return {};}
 const version=[],edition=[],segments=u.pathname.split('/').filter(Boolean).map(decoded);
 let docs=DOCS_HOST.test(u.hostname);
 segments.forEach((s,i)=>{
  const at=/^([a-z][\w.-]*)@([\w.-]+)$/.exec(s);
  if(at){edition.push(at[1]);version.push(at[2]);}
  else if(VERSION.test(s))version.push(s);
  else if(BOOK_EDITION.test(s))edition.push(s);
  else if(CHANNEL.has(s)||docs&&/^\d+$/.test(s)&&(DOCS.has(segments[i-1])||i===0||i===1&&LOCALE.test(segments[0])))version.push(s);
  else if(EDITION.has(s))edition.push(s);
  if(DOCS.has(s))docs=true;
 });
 for(const pair of u.search.slice(1).split('&')){
  const eq=pair.indexOf('='),name=decoded(eq<0?pair:pair.slice(0,eq)),value=eq<0?'':decoded(pair.slice(eq+1));
  if(!value)continue;
  if(VERSION_PARAMS.has(name))version.push(name+'='+value);
  else if(EDITION_PARAMS.has(name))edition.push(name+'='+value);
 }
 const out={};
 if(version.length)out.version=version.join('/');
 if(edition.length)out.edition=edition.join('/');
 return out;
}

// Combined identity of two compatible identities, or null. A dimension one side does
// not state is compatible with any value; stated values must be equal.
export function mergeIdentity(a,b){
 const out={...a};
 for(const [k,v] of Object.entries(b)){if(out[k]===undefined)out[k]=v;else if(out[k]!==v)return null;}
 return out;
}
// The identity of a record known by several URLs. A dimension its own URLs disagree on
// is marked unique, so the record cannot join anything that states that dimension.
export function recordIdentity(urls){
 let out={};
 for(const url of urls)for(const [k,v] of Object.entries(versionIdentity(url))){
  if(out[k]===undefined)out[k]=v;else if(out[k]!==v)out={...out,[k]:Symbol('conflicting '+k)};
 }
 return out;
}
