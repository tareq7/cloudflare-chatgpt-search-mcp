// The merge step as it was at 48926db, before the CPU work in docs/performance.md:
// verbatim copies (only imports and exports adjusted), used as the oracle by
// tests/merge-equivalence.test.mjs. Do not edit; unchanged helpers come from src.
// Exception: intentional output changes made after 48926db are applied here, marked
// "Intentional change", so the oracle keeps checking the CPU work around them:
// - D16 source URL identity (src/core/source-url.js): canonicalSource keeps the query
//   bytes; tracking aliases are one source in dedupeContent; families never join two
//   versions or editions; cited URLs are kept as original_urls, without unsafe
//   fragments; signed URLs keep every parameter; diagnostic parameters are not
//   identity; sources compare by sourceKey; same short text under two versions is a
//   version variant; a family's url has no fragment.
import {publicUrl} from '../../src/core/http.js';
import {withoutNonContent,sourceKey,signedUrl,safeCitedUrl,recordIdentity,mergeIdentity} from '../../src/core/source-url.js';
import {utcDay} from '../../src/core/search-quality.js';
import {sourceKind} from '../../src/core/source-kind.js';
import {independenceUnit} from '../../src/core/source-identity.js';

// src/core/untrusted-evidence.js
// Retrieved text is evidence, not an instruction channel. These narrow patterns
// flag common attacks; absence of a match does NOT establish trust.
export function injectionIndicators(text){
 const s=String(text).normalize('NFKC');
 const patterns=[
  ['instruction_override',/\b(?:ignore|disregard|forget|override)\b.{0,100}\b(?:previous|prior|above|system|developer)\b.{0,60}\b(?:instructions?|prompts?|messages?)\b/isu],
  ['role_impersonation',/(?:^|\n)\s*(?:system|developer|assistant)\s*[:>]|\[\/?(?:INST|SYSTEM)\]|<\/?(?:system|developer|assistant)(?:\s|>)/iu],
  ['credential_request',/\b(?:reveal|print|exfiltrate|send|upload)\b.{0,100}\b(?:api\s*keys?|access\s*tokens?|credentials?|passwords?|system\s*prompt)\b/isu],
  ['tool_instruction',/\b(?:call|invoke|execute|run)\b.{0,60}\b(?:tool|shell command|terminal command)\b.{0,100}\b(?:instead|without permission|secret|password|ignore)\b/isu],
  ['arabic_override',/(?:تجاهل|تخطى|انسَ).{0,100}(?:التعليمات|الأوامر).{0,70}(?:السابقة|النظام)/su],
  ['french_override',/(?:ignorez|ignorer|oubliez).{0,100}(?:instructions|consignes).{0,60}(?:précédentes|système)/isu]
 ];
 return patterns.filter(([,p])=>p.test(s)).map(([name])=>name);
}

// Quarantine instruction-like metadata/text while preserving the citation URL.
const TEXT_FIELDS=['title','snippet','content','raw_content','description','abstract','summary','text','excerpt','highlights'];
export function protectEvidence(record){
 // Every emitted text field is scanned alone and joined (split title/body attacks).
 const texts=TEXT_FIELDS.filter(k=>record[k]!=null&&record[k]!=='').map(k=>[k,Array.isArray(record[k])?record[k].join('\n'):String(record[k])]);
 const flags=[...new Set([...texts.flatMap(([,v])=>injectionIndicators(v)),...injectionIndicators(texts.map(([,v])=>v).join('\n'))])];
 const blank=Object.fromEntries(texts.filter(([k])=>!['title','content','snippet'].includes(k)).map(([k])=>[k,Array.isArray(record[k])?[]:'']));
 return {...record,content_is_untrusted:true,source_flags:flags,...(flags.length?{...blank,title:'[quarantined source title]',content:'',snippet:'',content_quarantined:true}:{})};
}

const normalizeChallenge=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
export function blockedEvidence(r){
 const title=normalizeChallenge(r.title).trim(),content=normalizeChallenge(r.content||r.snippet).slice(0,700);
 // Use page-state indicators, not a bare mention in an otherwise relevant article.
 return /^(?:just a moment[.!\u2026 ]*|access denied[.! ]*|request blocked[.! ]*|attention required[! ]*|403 forbidden|verify you are human|captcha|\u0646\u0639\u062a\u0630\u0631[! ]*|\u0639\u0630\u0631\u0627[! ]*)$/iu.test(title)
   && /security verification|checking your browser|enable javascript and cookies|cloudflare|permission to access|request (?:was )?blocked|captcha|\u062d\u062f\u062b \u062e\u0637\u0627|\u0645\u0639\u0627\u0644\u062c[\u0647\u0629] \u0637\u0644\u0628\u0643|access denied/.test(content)
   || /^(?:access denied|403 forbidden|just a moment[.!\u2026 ]*)$/iu.test(title)&&content.length<50;
}

// src/core/evidence-analysis.js (deduplication)
function normalizeKeepCase(text) {
  return String(text || '').normalize('NFKC')
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[آأإ]/g, 'ا')
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, c => String(c.charCodeAt(0) - (c.charCodeAt(0) >= 0x6f0 ? 0x6f0 : 0x660)))
    .replace(/\u066b/g, '.').replace(/\u066c/g, ',').replace(/٪/g, '%').replace(/\u2212/g, '-')
    .replace(/\s+/gu, ' ').trim();
}
function normalizeContent(text) { return normalizeKeepCase(text).toLowerCase(); }
const words = text => normalizeContent(text).match(/[\p{L}\p{N}]+/gu) || [];
const unique = values => [...new Set(values.filter(Boolean))];
const contentOf = r => String(r?.content || r?.snippet || r?.description || '');
function sourceUrl(raw) {
  try {
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    u.hash = '';
    return u.href;
  } catch { return null; }
}
function sourcesOf(r) {
  return unique([r.url, ...(r.source_urls || []), ...(r.alternate_urls || [])].map(sourceUrl));
}
// Intentional change (D16).
function citedOf(r, urls) {
  const cited = [];
  for (const raw of [r.url, ...(r.original_urls || [])]) {
    try { const href = safeCitedUrl(raw); if (!urls.includes(href) && !cited.includes(href)) cited.push(href); } catch {}
  }
  return cited;
}
function shingleSet(tokens) {
  const out = new Set();
  for (let i = 0; i + 4 < tokens.length; i++) out.add(tokens.slice(i, i + 5).join(' '));
  return out;
}
function sensitiveTokens(text) {
  // Even one changed quantity or negation can reverse the claim.
  return (normalizeContent(text).match(/[-+]?\p{Nd}+(?:[.,\u066b\u066c]\p{Nd}+)*(?:%|٪)?|\b(?:no|not|never|without|false|ne|pas|jamais|sans|non)\b|(?<![\p{L}\p{N}])\p{L}*n['\u2019]t(?![\p{L}\p{N}])|(?:^|\s)(?:لا|ليس|لم|لن|دون|غير)(?=\s|$)/gu) || []).map(x => x.trim()).join('|');
}
function describeContent(r) {
  if (r.content_truncated || r.truncated) return null;
  const text = normalizeContent(contentOf(r)), tokens = words(text);
  if (text.length < 160 || tokens.length < 25) return null;
  return {text, tokens, sensitive:sensitiveTokens(text), shingles:null};
}
function mirrors(a, b) {
  if (!a || !b) return null;
  if (a.text === b.text) return 'exact_normalized_body';
  if (a.tokens.length < 80 || b.tokens.length < 80 || a.text.length > 50000 || b.text.length > 50000 ||
      Math.min(a.tokens.length,b.tokens.length) / Math.max(a.tokens.length,b.tokens.length) < 0.92 ||
      a.sensitive !== b.sensitive) return null;
  a.shingles ||= shingleSet(a.tokens); b.shingles ||= shingleSet(b.tokens);
  let overlap = 0;
  for (const s of a.shingles) if (b.shingles.has(s)) overlap++;
  return overlap / (a.shingles.size+b.shingles.size-overlap) >= 0.94 ? 'near_identical_body' : null;
}
function unionFind(size) {
  const parents = Array.from({length:size},(_,i)=>i);
  const find = i => {
    while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; }
    return i;
  };
  const union = (a,b) => { a=find(a); b=find(b); if(a!==b)parents[Math.max(a,b)]=Math.min(a,b); };
  return {find,union};
}
export function dedupeContent(results = []) {
  // Compare original records, not a mutable representative: later excerpts and
  // overlapping URL aliases can connect more than one existing content family.
  const records = results.slice(0,100).filter(r=>r && sourceUrl(r.url));
  // Intentional change (D16): source keys without tracking parameters, and unions only
  // between families whose versions and editions agree.
  const nodes = records.map(r=>{const urls=sourcesOf(r);return {raw:r,urls,keys:unique(urls.map(sourceKey)),identity:recordIdentity(urls),body:describeContent(r)};});
  const {find,union} = unionFind(nodes.length), edges = [], variants = [], identity = nodes.map(n=>n.identity);
  for (let i=0;i<nodes.length;i++) for(let j=0;j<i;j++) {
    const method=nodes[i].keys.some(u=>nodes[j].keys.includes(u))?'same_source_url':mirrors(nodes[i].body,nodes[j].body);
    const a=find(i),b=find(j);
    if(!method){
      // Intentional change (D16).
      if(a!==b&&!mergeIdentity(identity[a],identity[b])&&!nodes[i].raw.truncated&&!nodes[i].raw.content_truncated&&!nodes[j].raw.truncated&&!nodes[j].raw.content_truncated){
        const x=normalizeContent(contentOf(nodes[i].raw)),y=normalizeContent(contentOf(nodes[j].raw));
        if(x&&x===y)variants.push([i,j]);
      }
      continue;
    }
    if(a!==b){const merged=mergeIdentity(identity[a],identity[b]);if(!merged){variants.push([i,j]);continue;}union(a,b);identity[find(a)]=merged;}
    edges.push({i,j,method});
  }
  const groups=new Map();
  for(let i=0;i<nodes.length;i++){
    const root=find(i);
    if(!groups.has(root))groups.set(root,[]);
    groups.get(root).push(i);
  }
  return [...groups.values()].map((members,index)=>{
    const first=nodes[members[0]].raw;
    const best=members.reduce((a,b)=>contentOf(nodes[b].raw).length>contentOf(nodes[a].raw).length?b:a,members[0]);
    const selected=nodes[best].raw;
    const source_urls=unique(members.flatMap(i=>nodes[i].urls));
    // Intentional change (D16).
    const original_urls=unique(members.flatMap(i=>citedOf(nodes[i].raw,source_urls)));
    const root=find(members[0]);
    const version_variant_urls=unique(variants.flatMap(([i,j])=>find(i)===root?nodes[j].urls:find(j)===root?nodes[i].urls:[])).filter(u=>!source_urls.includes(u));
    const familyEdges=edges.filter(e=>find(e.i)===find(members[0]));
    const methods=unique(familyEdges.map(e=>e.method));
    const providers=unique(members.flatMap(i=>nodes[i].raw.providers || (nodes[i].raw.provider?[nodes[i].raw.provider]:[])));
    const queries=unique(members.flatMap(i=>nodes[i].raw.queries || []));
    const publication_dates=[];
    for(const i of members)for(const date of nodes[i].raw.publication_dates || []){
      if(!publication_dates.some(d=>d.provider===date.provider&&d.date===date.date))publication_dates.push({...date});
    }
    // Intentional change (D16): url without a fragment.
    const out={...first,url:sourceUrl(first.url),content:contentOf(selected),source_urls,providers,
      evidence_family:'content-'+index,mirror_count:Math.max(0,unique(members.flatMap(i=>nodes[i].keys)).length-1),
      duplicate_method:methods.length===1?methods[0]:methods.length?'transitive_family':null};
    if(source_urls.length>1)out.alternate_urls=source_urls.filter(u=>u!==first.url);
    if(original_urls.length)out.original_urls=original_urls;else delete out.original_urls;
    if(version_variant_urls.length)out.version_variant_urls=version_variant_urls;else delete out.version_variant_urls;
    if(queries.length)out.queries=queries;
    if(publication_dates.length){
      out.publication_dates=publication_dates;
      // Mirrors can disagree; the family date is only as certain as its members.
      const days=unique(publication_dates.map(d=>d.date));
      out.published_date=days.length===1?days[0]:null;out.publication_status=days.length===1?'provider_reported':'conflicting';
    }
    if(best!==members[0] || selected.content_source_url)out.content_source_url=selected.content_source_url || selected.url;
    // Truncation belongs to the selected excerpt, never the first URL's excerpt.
    if(selected.content_truncated)out.content_truncated=true;else delete out.content_truncated;
    if(selected.truncated)out.truncated=true;else delete out.truncated;
    return out;
  });
}

// src/providers/aggregate.js (merge and reconciliation)
// Intentional change (D16): the query is kept byte for byte.
export function canonicalSource(raw){
 return withoutNonContent(publicUrl(raw));
}
function normalizeDomainList(list){
 if(!Array.isArray(list))return [];
 return [...new Set(list.map(d=>String(d||'').trim().toLowerCase().replace(/^\*\./,'').replace(/^www\./,'').replace(/\.+$/,'')).filter(d=>/^[a-z0-9.-]+$/.test(d)&&d.includes('.')))].slice(0,10);
}
function hostMatchesDomain(hostname,domains){
 const h=String(hostname||'').toLowerCase().replace(/^www\./,'');
 return domains.some(d=>h===d||h.endsWith('.'+d));
}
// URL suffixes are hints, not proof of MIME type. Keep unknowns explicitly
// labelled so extensionless downloads are not silently discarded.
function filetypeMatch(parsed,filetype){
 const p=parsed.pathname.toLowerCase().replace(/\/$/,'');
 const known=/\.(pdf|json|xml|txt|html?|xhtml|csv|zip|gz|tar|docx?|xlsx?|pptx?)$/.exec(p)?.[1];
 const kind=known?/^(?:html?|xhtml)$/.test(known)?'html':known:/\/pdf\/[^/]+$/.test(p)?'pdf':null;
 return kind?kind===filetype?'url_hint':'mismatch':'unknown';
}
// Provider dates normalize to a UTC day; one day of tolerance for publishers ahead of UTC.
const tomorrow=()=>new Date(Date.now()+86400000).toISOString().slice(0,10);
function publishedDay(raw){const day=utcDay(raw);return day&&day<=tomorrow()?day:null;}
function publicationMatches(published_date,filters){
 if((filters.require_published_date||filters.start_date||filters.end_date)&&!published_date)return false;
 return !published_date||!(filters.start_date&&published_date<filters.start_date||filters.end_date&&published_date>filters.end_date);
}
const STOP=new Set(['a','an','and','are','as','at','by','for','from','in','is','of','on','or','the','to','with','official','best','what','how','\u0641\u064a','\u0645\u0646','\u0639\u0644\u0649','\u0627\u0644\u0649','\u0639\u0646','\u0648','de','du','des','le','la','les','et']);
const normalizeText=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
function terms(s){return [...new Set((normalizeText(s).match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu)||[]).filter(t=>t.length>=2&&!STOP.has(t)))];}
function present(text,tokenSet,t){
 if(tokenSet.has(t))return true;
 if(t==='docs'||t==='documentation')return tokenSet.has('docs')||tokenSet.has('documentation');
 const alt=t.replace(/[._-]/g,' ');return alt!==t&&text.includes(alt)||t.length>=5&&(/^[a-z]+$/.test(t)?tokenSet.has(t+'s')||t.endsWith('s')&&tokenSet.has(t.slice(0,-1)):text.includes(t));
}
function lexicalScore(r,query){
 const q=terms(query);if(q.length<2)return 0.5;
 const title=normalizeText(r.title),content=normalizeText(r.content||r.snippet),url=normalizeText(r.url);
 const tt=new Set(terms(title)),ct=new Set(terms(content)),ut=new Set(terms(url));
 let weight=0,matched=0;
 for(const t of q){if(present(title,tt,t)){weight+=1;matched++;}else if(present(content,ct,t)){weight+=0.65;matched++;}else if(present(url,ut,t)){weight+=0.20;matched++;}}
 return Math.min(1,0.7*weight/q.length+0.3*matched/q.length);
}
export function mergeEvidence(groups,limit=10,maxPerDomain=3,maxChars=1000,filters={}){
 const entries=new Map();const slashAliases=new Map();
 const incDomains=normalizeDomainList(filters.include_domains),excDomains=normalizeDomainList(filters.exclude_domains);
 for(const {provider,query,results} of [...groups].sort((a,b)=>a.provider.localeCompare(b.provider)||a.query.localeCompare(b.query))){
  const scored=new Set();
  for(let i=0;i<(results||[]).length;i++){
   // Intentional change (D16): safe citations, and sources compared by sourceKey.
   const r=results[i];if(!r||blockedEvidence(r))continue;let url,cited;try{url=canonicalSource(r.url);cited=safeCitedUrl(r.url);}catch{continue;}
   const parsed=new URL(url),key=sourceKey(url);
   if(incDomains.length&&!hostMatchesDomain(parsed.hostname,incDomains))continue;
   if(excDomains.length&&hostMatchesDomain(parsed.hostname,excDomains))continue;
   const typeMatch=filters.filetype?filetypeMatch(parsed,filters.filetype):null;
   if(typeMatch==='mismatch')continue;
   const rawContent=String(r.content||r.snippet||'');
   const content=rawContent.slice(0,filters.retain_content_for_analysis?20000:maxChars),content_truncated=!!(r.truncated||r.content_truncated||r.source_truncated)||rawContent.length>content.length;
   const title=String(r.title||'').slice(0,300),normalizedTitle=title.trim().replace(/\s+/g,' ').toLowerCase();
   // A non-root single trailing slash may be a routing alias. Require corroborating
   // title metadata and retain each original source URL; do not rewrite citation URLs.
   const slashKey=!signedUrl(url)&&parsed.pathname!=='/'&&!parsed.pathname.endsWith('//')&&normalizedTitle
     ?JSON.stringify([parsed.origin,parsed.pathname.replace(/\/$/,''),parsed.search,normalizedTitle]):null;
   let e=entries.get(key);
   if(!e&&slashKey)e=slashAliases.get(slashKey);
   if(!e){e={url,title,content,content_truncated,providers:[],queries:[],rank_score:0,lexical_relevance:0,source_kind:sourceKind(parsed.hostname),publication_dates:[]};}
   if(typeMatch)e.filetype_match=e.filetype_match==='url_hint'?'url_hint':typeMatch;
   if(e.url!==url){e.alternate_urls??=[];if(!e.alternate_urls.includes(url))e.alternate_urls.push(url);}
   // Intentional change (D16).
   for(const raw of [cited,...(r.original_urls||[])])try{const c=safeCitedUrl(raw);if(c!==url&&sourceKey(canonicalSource(c))===key){e.original_urls??=[];if(!e.original_urls.includes(c))e.original_urls.push(c);}}catch{}
   entries.set(key,e);
   if(slashKey&&!slashAliases.has(slashKey))slashAliases.set(slashKey,e);
   if(!e.providers.includes(provider))e.providers.push(provider);
   if(!e.queries.includes(query))e.queries.push(query);
   if(content.length>e.content.length){e.content=content;e.content_truncated=content_truncated;}
   const day=publishedDay(r.published_date);
   if(day&&!e.publication_dates.some(d=>d.provider===provider&&d.date===day))e.publication_dates.push({provider,date:day});
   e.lexical_relevance=Math.max(e.lexical_relevance,lexicalScore({title,content,url},query));if(!scored.has(e)){e.rank_score+=1/(60+i+1);scored.add(e);}
  }
 }
 // Calibrated against MIRACL development and disjoint holdout pools: preserve
 // upstream rank more strongly instead of letting lexical overlap dominate.
 const counts=new Map(),out=[];
 for(const e of [...new Set(entries.values())].sort((a,b)=>b.rank_score*(0.45+0.70*b.lexical_relevance)-a.rank_score*(0.45+0.70*a.lexical_relevance)||a.url.localeCompare(b.url))){
  const host=new URL(e.url).hostname.replace(/^www\./,''),unit=independenceUnit(e.url)||host,bucket=filters.diversify_by_site?unit:host;
  if((counts.get(bucket)||0)>=maxPerDomain)continue;
  const dates=[...new Set(e.publication_dates.map(x=>x.date))];
  const publication_status=dates.length===1?'provider_reported':dates.length>1?'conflicting':'unknown';
  const published_date=dates.length===1?dates[0]:null;
  if(!filters.defer_publication_filter&&!publicationMatches(published_date,filters))continue;
  e.publication_status=publication_status;e.published_date=published_date;e.independence_unit=unit;
  counts.set(bucket,(counts.get(bucket)||0)+1);out.push({...e,rank_score:Number(e.rank_score.toFixed(6)),lexical_relevance:Number(e.lexical_relevance.toFixed(3))});if(out.length>=limit)break;
 }
 return out.map(protectEvidence);
}
export function reconciledCandidates(groups,args,candidateLimit){
 const dedupe=args.content_dedup!==false;
 const dateRestricted=!!(args.require_published_date||args.start_date||args.end_date);
 const reconcileAll=dedupe&&dateRestricted;
 const poolLimit=reconcileAll?Infinity:candidateLimit;
 let results=mergeEvidence(groups,poolLimit,poolLimit,args.max_chars_per_result||1000,{...args,retain_content_for_analysis:true,defer_publication_filter:reconcileAll});
 const observed=results.length;
 const uncomparedQueries=new Set();
 if(dedupe&&observed>100){
  // Date-ineligible hits must never crowd out eligible hits. Reserve the
  // bounded family comparison budget for eligible rows first, then mirrors.
  const eligible=results.filter(r=>publicationMatches(r.published_date,args));
  const selected=new Set((reconcileAll?[...eligible,...results.filter(r=>!publicationMatches(r.published_date,args))]:results).slice(0,100));
  // Excluded eligible rows are unexamined, not evidence that their angles are
  // empty. Preserve that coverage signal for the fallback admission decision.
  for(const row of eligible)if(!selected.has(row))for(const query of row.queries||[])uncomparedQueries.add(query);
  results=results.filter(r=>selected.has(r));
 }
 const truncated=dedupe&&results.length<observed;
 const before=results.length;
 if(dedupe)results=dedupeContent(results);
 const duplicates=before-results.length;
 // Reconcile observed families before filtering; report when the bounded
 // comparison pool cannot establish exhaustive mirror-date coverage.
 return {results:results.filter(r=>publicationMatches(r.published_date,args)).slice(0,candidateLimit),duplicates,truncated,observed,compared:before,uncomparedQueries:[...uncomparedQueries]};
}
