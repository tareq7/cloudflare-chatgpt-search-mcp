// Source URL identity for merging and deduplicating evidence. Two URLs are one source
// only when they differ by routing details the URL parser already normalizes (host
// case, default port), a fragment, percent-encoding equivalence (RFC 3986 6.2.2), or
// proven tracking and diagnostic parameters. Every other query byte is identity:
// signed URLs (X-Amz-Signature, sig, token) break when parameters are reordered,
// decoded or re-encoded, so the query is never reserialized.
//
// A provider URL has three representations, each used for one purpose only:
// - citation, safeCitedUrl(raw): the URL as the provider returned it, for provenance
//   (original_urls). Credentials are refused and unsafe fragments are removed.
// - fetch, canonicalSource(raw) in src/providers/aggregate.js, which is
//   withoutNonContent(publicUrl(raw)): no fragment; tracking and diagnostic pairs are
//   removed unless the URL is signed; every other byte is kept. This is a result's url.
// - comparison, sourceKey(fetchUrl): the fetch URL with percent-encoding normalized.
//   It only decides that two URLs are one source and is never fetched or cited.

// Click identifiers and campaign tags only. A bare `ref` is not tracking: GitHub and
// GitLab use ?ref= to select a branch or tag.
const TRACKING=new Set(['fbclid','gclid','gbraid','wbraid','dclid','msclkid','mc_cid','mc_eid','ref_src']);
const paramName=pair=>{const name=pair.split('=',1)[0];try{return decodeURIComponent(name.replace(/\+/g,' '));}catch{return name;}};
const SIGNED_PARAM=/^(?:x-amz-|x-goog-|x-ms-|signature$|sig$|token$|access_token$|auth$|authorization$|policy$|key-pair-id$|hmac$|jwt$)/i;
export function signedUrl(href){const at=href.indexOf('?');return at>=0&&href.slice(at+1).split('&').some(p=>SIGNED_PARAM.test(paramName(p)));}
const isTracking=name=>name.startsWith('utm_')||TRACKING.has(name);
// Diagnostic and probe tags that a crawler or monitor appends to check a page, such as
// hermes_probe=1791820710-3, direct_tavily_verify=20260812e or
// hermes_recovery_probe=20261117. A name counts only when it has two or more words
// (split on _ - .), one of them a probe word, and its value is a short id or timestamp.
// So content-defining parameters (page, lang, hl, version, id, q, uri) never match, a
// bare ?verify= or ?probe= is kept, and so is a long token such as email_verify=<hash>.
const PROBE_WORDS=new Set(['probe','verify','diag','diagnostic','healthcheck']);
const isDiagnostic=(name,pair)=>{
 const words=name.split(/[_.-]+/);
 if(words.length<2||!words.some(w=>PROBE_WORDS.has(w)))return false;
 const eq=pair.indexOf('=');return /^[A-Za-z0-9._-]{0,24}$/.test(eq<0?'':pair.slice(eq+1));
};
const nonContent=pair=>{const name=paramName(pair).toLowerCase();return isTracking(name)||isDiagnostic(name,pair);};

// href: a serialized URL without a fragment. Removes tracking and diagnostic pairs and
// leaves the remaining pairs exactly as they are, in their order. A signed URL is
// returned unchanged: its signature may cover any parameter.
export function withoutNonContent(href){
 const at=href.indexOf('?');if(at<0||signedUrl(href))return href;
 const pairs=href.slice(at+1).split('&'),kept=pairs.filter(p=>!nonContent(p));
 return kept.length===pairs.length?href:href.slice(0,at)+(kept.length?'?'+kept.join('&'):'');
}
// The comparison form of a fetch URL (fragment already removed): percent-encoded
// unreserved characters are decoded and other escapes upper-cased, the equivalences
// RFC 3986 6.2.2.1 and 6.2.2.2 allow, so %7e, %7E and ~ are one source.
const UNRESERVED=/[A-Za-z0-9._~-]/;
export function sourceKey(href){
 const url=withoutNonContent(href);
 return url.includes('%')?url.replace(/%[0-9a-fA-F]{2}/g,h=>{const c=String.fromCharCode(parseInt(h.slice(1),16));return UNRESERVED.test(c)?c:h.toUpperCase();}):url;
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
const decoded=s=>{try{return decodeURIComponent(s.replace(/\+/g,' '));}catch{return s;}};
const gitHost=h=>/^(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|raw\.githubusercontent\.com)$/.test(h);
const numericVersion=s=>/^v?\d+(?:\.(?:\d+|x))*(?:-?(?:alpha|beta|rc|preview)\.?\d*)?$/i.test(s)?s.replace(/^v(?=\d)/i,'').toLowerCase():s;
export function versionIdentity(href){
 let u;try{u=new URL(href);}catch{return {};}
 const version=[],edition=[],segments=u.pathname.split('/').filter(Boolean).map(decoded);
 const git=gitHost(u.hostname);
 let docs=DOCS_HOST.test(u.hostname);
 // A versioned subdomain: v1-33.docs.kubernetes.io, v2.vuejs.org. Only the first label
 // of a host with three or more labels, so a registrable name such as v8.dev is not one.
 const labels=u.hostname.split('.'),hostVersion=labels.length>=3?/^v(\d{1,3})(?:-(\d{1,3}))?(?:-(\d{1,3}))?$/i.exec(labels[0]):null;
 if(hostVersion)version.push(hostVersion.slice(1).filter(Boolean).join('.'));
 const gitRefIndex=git?segments.findIndex(s=>['blob','tree','raw','src'].includes(s)):-1;
 segments.forEach((raw,i)=>{
  const s=raw.toLowerCase();
  if(gitRefIndex>=0&&i===gitRefIndex+1){version.push('git:'+raw);return;}
  if(git&&u.hostname==='raw.githubusercontent.com'&&i===2){version.push('git:'+raw);return;}
  const at=/^([a-z][\w.-]*)@([\w.-]+)$/i.exec(raw);
  if(at){edition.push(at[1].toLowerCase());version.push(numericVersion(at[2]));}
  else if(VERSION.test(s))version.push(numericVersion(raw));
  else if(BOOK_EDITION.test(s))edition.push(s);
  else if(CHANNEL.has(s)||docs&&/^\d+$/.test(s)&&(DOCS.has(segments[i-1]?.toLowerCase())||i===0||i===1&&LOCALE.test(segments[0].toLowerCase())))version.push(numericVersion(raw));
  else if(EDITION.has(s))edition.push(s);
  if(DOCS.has(s))docs=true;
 });
 for(const pair of u.search.slice(1).split('&')){
  const eq=pair.indexOf('='),name=decoded(eq<0?pair:pair.slice(0,eq)).toLowerCase(),value=eq<0?'':decoded(pair.slice(eq+1));
  if(!value)continue;
  if(name==='ref'){if(git)version.push('git:'+value);}
  else if(git&&['branch','tag'].includes(name))version.push('git:'+value);
  else if(VERSION_PARAMS.has(name)||name==='view'&&docs)version.push(numericVersion(value));
  else if(EDITION_PARAMS.has(name))edition.push(value);
 }
 const out={};
 if(version.length){const values=[...new Set(version)];out.version=values.length===1?values[0]:Symbol('conflicting version selectors');}
 if(edition.length){const values=[...new Set(edition)];out.edition=values.length===1?values[0]:Symbol('conflicting edition selectors');}
 return out;
}
// Retain only ordinary, short documentation anchors. Fragments carrying query
// parameters, encoded data, opaque tokens or authentication material are stripped.
export function safeCitedUrl(raw){
 const u=new URL(raw);
 if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw new Error('Invalid cited URL');
 const fragment=u.hash.slice(1);
 if(fragment&&(!/^[a-z][a-z0-9_-]{0,47}$/i.test(fragment)||/(?:token|secret|password|auth|session|credential|jwt|bearer|code)/i.test(fragment)||/[a-z0-9]{24,}/i.test(fragment)))u.hash='';
 return u.href;
}

// Combined identity of two compatible identities, or null. A dimension one side does
// not state is compatible with any value; stated values must be equal.
export function mergeIdentity(a,b){
 if([...Object.values(a),...Object.values(b)].some(v=>typeof v==='symbol'))return null;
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
