import {injectionIndicators} from './untrusted-evidence.js';
// Local evidence signals are attributed observations, never a truth verdict.
export function normalizeContent(text) {
  return String(text || '').normalize('NFKC').toLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[آأإ]/g, 'ا')
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, c => String(c.charCodeAt(0) - (c.charCodeAt(0) >= 0x6f0 ? 0x6f0 : 0x660)))
    .replace(/\u066b/g, '.').replace(/\u066c/g, ',').replace(/٪/g, '%')
    .replace(/\s+/gu, ' ').trim();
}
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
function shingleSet(tokens) {
  const out = new Set();
  for (let i = 0; i + 4 < tokens.length; i++) out.add(tokens.slice(i, i + 5).join(' '));
  return out;
}
function sensitiveTokens(text) {
  // Even one changed quantity or negation can reverse the claim.
  return (normalizeContent(text).match(/[-+]?\p{Nd}+(?:[.,\u066b\u066c]\p{Nd}+)*(?:%|٪)?|\b(?:no|not|never|without|false|ne|pas|jamais|sans|non)\b|(?:^|\s)(?:لا|ليس|لم|لن|دون|غير)(?=\s|$)/gu) || []).map(x => x.trim()).join('|');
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
  const nodes = records.map(r=>({raw:r,urls:sourcesOf(r),body:describeContent(r)}));
  const {find,union} = unionFind(nodes.length), edges = [];
  for (let i=0;i<nodes.length;i++) for(let j=0;j<i;j++) {
    const method=nodes[i].urls.some(u=>nodes[j].urls.includes(u))?'same_source_url':mirrors(nodes[i].body,nodes[j].body);
    if(method){union(i,j);edges.push({i,j,method});}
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
    const familyEdges=edges.filter(e=>find(e.i)===find(members[0]));
    const methods=unique(familyEdges.map(e=>e.method));
    const providers=unique(members.flatMap(i=>nodes[i].raw.providers || (nodes[i].raw.provider?[nodes[i].raw.provider]:[])));
    const queries=unique(members.flatMap(i=>nodes[i].raw.queries || []));
    const publication_dates=[];
    for(const i of members)for(const date of nodes[i].raw.publication_dates || []){
      if(!publication_dates.some(d=>d.provider===date.provider&&d.date===date.date))publication_dates.push({...date});
    }
    const out={...first,content:contentOf(selected),source_urls,providers,
      evidence_family:'content-'+index,mirror_count:Math.max(0,source_urls.length-1),
      duplicate_method:methods.length===1?methods[0]:methods.length?'transitive_family':null};
    if(source_urls.length>1)out.alternate_urls=source_urls.filter(u=>u!==first.url);
    if(queries.length)out.queries=queries;
    if(publication_dates.length)out.publication_dates=publication_dates;
    if(best!==members[0] || selected.content_source_url)out.content_source_url=selected.content_source_url || selected.url;
    // Truncation belongs to the selected excerpt, never the first URL's excerpt.
    if(selected.content_truncated)out.content_truncated=true;else delete out.content_truncated;
    if(selected.truncated)out.truncated=true;else delete out.truncated;
    return out;
  });
}
const GLOSSARY = [
  {en: 'screen protector', ar: 'واقي شاشة', fr: "protection d'écran"},
  {en: 'artificial intelligence', ar: 'الذكاء الاصطناعي', fr: 'intelligence artificielle'},
  {en: 'free credits', ar: 'رصيد مجاني', fr: 'crédits gratuits'},
  {en: 'open source', ar: 'مفتوح المصدر', fr: 'code source ouvert'},
  {en: 'documentation', ar: 'توثيق', fr: 'documentation'},
  {en: 'benchmark', ar: 'اختبار الأداء', fr: 'test de performance'},
  {en: 'news', ar: 'أخبار', fr: 'actualités'},
  {en: 'price', ar: 'سعر', fr: 'prix'},
  {en: 'supplier', ar: 'مورد', fr: 'fournisseur'},
  {en: 'warranty', ar: 'ضمان', fr: 'garantie'},
  {en: 'research', ar: 'بحث', fr: 'recherche'},
  {en: 'evacuation', ar: 'إجلاء', fr: 'évacuation'},
];
const escapeRegex = text => text.replace(/[.*+?^$}{()|[\]\\]/g, '\\$&');
export function expandQueries(queries, {expansion_languages = [], query_translations = []} = {}) {
  const originals = unique((queries || []).map(q => String(q).trim()).filter(Boolean)).slice(0, 4);
  const expanded = [...originals], expansions = [];
  const add = (query, language, method, original_query) => {
    query = String(query || '').trim();
    if (!query || query.length > 500 || expanded.includes(query) || expanded.length >= 4) return;
    expanded.push(query); expansions.push({query, language, method, original_query});
  };
  for (const row of query_translations.slice(0, 12)) {
    if (row && ['ar', 'en', 'fr'].includes(row.language) &&
        (!row.original_query || originals.includes(row.original_query))) {
      add(row.query, row.language, 'caller_supplied_translation', row.original_query || null);
    }
  }
  for (const language of unique(expansion_languages).filter(l => ['ar', 'en', 'fr'].includes(l))) {
    for (const query of originals) {
      // Preserve the semantics of quoted strings and query operators. Callers can
      // supply explicit translations for queries requiring these constructs.
      if (/["“”«»]|[:(){}]|\b(?:OR|AND|NOT)\b|(?:^|\s)[+-]\S/.test(query)) continue;
      const candidates = [];
      for (const row of GLOSSARY) for (const phrase of unique(Object.values(row))) {
        const regex = new RegExp('(?<![\\p{L}\\p{N}])' + escapeRegex(phrase) + '(?![\\p{L}\\p{N}])', 'giu');
        for (const match of query.matchAll(regex)) {
          if (normalizeContent(match[0]) !== normalizeContent(row[language])) candidates.push({start:match.index,end:match.index+match[0].length,text:row[language]});
        }
      }
      candidates.sort((a,b) => a.start-b.start || (b.end-b.start)-(a.end-a.start));
      let last=0, translated='', changed=false;
      for (const c of candidates) {
        if (c.start < last) continue;
        translated += query.slice(last, c.start) + c.text;
        last = c.end; changed = true;
      }
      if (changed) add(translated + query.slice(last), language, 'curated_term_substitution', query);
    }
  }
  return {queries:expanded, expansions, notes:[
    'Curated substitutions are query variants, not complete translations; original queries are retained.',
    'Names, numbers and text outside matched glossary terms are unchanged. Quoted/operator queries require caller translations.',
    'At most four distinct queries are executed per call; expansion uses no inference or network requests.'
  ]};
}
function hostname(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}
function mentions(text, phrase) {
  const needle = normalizeContent(phrase);
  if (!needle) return false;
  if (/^[-+]?\p{Nd}+(?:[.,]\p{Nd}+)*(?:%)?$/u.test(needle)) {
    // Compare whole literal numeric tokens. Punctuation-delimited decimal,
    // grouping and percentage suffixes are part of the value, not boundaries.
    const tokens = normalizeContent(text).match(/(?<![\p{L}\p{N}])[-+]?\p{Nd}+(?:[.,]\p{Nd}+)*(?:%)?(?![\p{L}\p{N}])/gu) || [];
    return tokens.includes(needle);
  }
  return new RegExp('(?<![\\p{L}\\p{N}])' + escapeRegex(needle) + '(?![\\p{L}\\p{N}])', 'u').test(normalizeContent(text));
}
function autoClaims(results) {
  const claims = [];
  for (const r of results.slice(0, 20)) {
    // Automatic extraction groups only near-identical sentence templates. It
    // intentionally does not infer entities, measurement units or event dates.
    for (const sentence of contentOf(r).slice(0,12000).split(/(?<=[.!?؟])\s+|\n+/u)) {
      const nums = [...sentence.matchAll(/(?<![\p{L}\p{N}])[-+]?\p{Nd}+(?:[.,\u066b\u066c]\p{Nd}+)*(?:%|٪)?(?![\p{L}\p{N}])/gu)];
      const normalized = normalizeContent(sentence);
      if (nums.length !== 1 || normalized.length < 30 || normalized.length > 350) continue;
      const n = nums[0], template = normalizeContent(sentence.slice(0,n.index) + '{value}' + sentence.slice(n.index+n[0].length));
      claims.push({subject:template, metric:'literal_sentence_template', value:n[0], unit:'literal', time:'unspecified',
        source_url:r.url, quote:sentence.trim(), extraction:'numeric_template_candidate'});
      if (claims.length >= 20) return claims;
    }
  }
  return claims;
}
export function verifyClaims(results = [], claims = [], selectedFamilies = []) {
  const families = dedupeContent(results), byUrl = new Map();
  const {find,union}=unionFind(families.length);
  const familyByUrl=new Map();
  for(let i=0;i<families.length;i++)for(const url of families[i].source_urls)familyByUrl.set(url,i);
  // Only the internal third argument supplies trusted selected-family grouping.
  // Ignore evidence_family fields on untrusted raw records and caller claims.
  for(const selected of selectedFamilies.slice(0,100)){
    const ids=[...new Set(sourcesOf(selected).map(url=>familyByUrl.get(url)).filter(i=>i!==undefined))];
    for(let i=1;i<ids.length;i++)union(ids[0],ids[i]);
  }
  for(let i=0;i<families.length;i++)for(const url of families[i].source_urls){
    byUrl.set(url,{...families[i],evidence_family:'verification-'+find(i)});
  }
  const automaticInput = claims.length===0;
  const input = automaticInput ? autoClaims(results) : claims.slice(0,20);
  const groups = new Map(), rejected = [];
  for (const claim of input) {
    const subject = String(claim?.subject || '').trim(), metric=String(claim?.metric || '').trim();
    const value = String(claim?.value ?? '').trim(), url=sourceUrl(claim?.source_url);
    const source = byUrl.get(url), quote=String(claim?.quote || '').trim();
    if (!subject || !metric || !value || !source || !quote) {
      rejected.push({source_url:url, reason:'missing_context_source_or_quote'}); continue;
    }
    // Attribute evidence to the actual input result. An alias does not provide
    // permission to relabel an excerpt as another publisher's independent claim.
    const original = results.find(r => sourceUrl(r.url) === url && normalizeContent(contentOf(r)).includes(normalizeContent(quote)));
    if (!original || !mentions(quote,value)) {
      rejected.push({source_url:url, reason:'quotation_or_value_not_in_source'}); continue;
    }
    const automatic = automaticInput;
    if (!automatic && (!mentions(quote,subject) || !mentions(quote,metric) ||
        claim.unit && !mentions(quote,claim.unit) || claim.time && !mentions(quote,claim.time))) {
      rejected.push({source_url:url, reason:'claim_context_not_in_quotation'}); continue;
    }
    const key=JSON.stringify([normalizeContent(subject),normalizeContent(metric),normalizeContent(claim.unit || ''),
      normalizeContent(claim.time || ''),automatic]);
    if (!groups.has(key)) groups.set(key,{subject,metric,unit:claim.unit||null,time:claim.time||null,values:new Map(),automatic});
    const group=groups.get(key),normalizedValue=normalizeContent(value);
    if (!group.values.has(normalizedValue)) group.values.set(normalizedValue,{value,evidence:[]});
    const evidence=group.values.get(normalizedValue).evidence;
    if (!evidence.some(e=>e.source_url===url)) evidence.push({source_url:url,quote:quote.slice(0,500),
      hostname:hostname(url),evidence_family:source.evidence_family,providers:original.providers || (original.provider ? [original.provider] : [])});
  }
  const out=[...groups.values()].slice(0,20).map(g=>{
    const values=[...g.values.values()].map(v=>{
      const fs=new Set(v.evidence.map(e=>e.evidence_family)), hosts=new Set(v.evidence.map(e=>e.hostname));
      const independent=Math.min(fs.size,hosts.size);
      return {...v,distinct_content_families:fs.size,distinct_hostnames:hosts.size,
        corroboration_candidate:independent>=2,independent_source_count_heuristic:independent};
    });
    return {subject:g.subject,metric:g.metric,unit:g.unit,time:g.time,values,
      status:values.length>1?'conflict_candidate':values.some(v=>v.corroboration_candidate)?'corroboration_candidate':'single_evidence_family',
      extraction:g.automatic?'numeric_template_candidate':'caller_supplied_context',requires_review:true};
  });
  return {claims:out,conflicts:out.filter(g=>g.status==='conflict_candidate'),polarity_conflicts:polarityDisagreements(results,byUrl),sources:credibilitySignals(results,byUrl),rejected,
    method:'attributed_quote_and_context_comparison',truth_verified:false,limitations:[
      'Provider agreement is not independent evidence. Mirrors and duplicate content count as one evidence family.',
      'Distinct hostnames are only an independence heuristic; common ownership, syndication and source copying may remain undetected.',
      'Numeric template candidates may compare different events, units or times; inspect the quotations before drawing conclusions.',
      'Quoted presence and matching context do not establish semantic entailment or truth. No source is declared authoritative.'
    ]};
}

// These are observable provenance signals, not an authority or truth score.
function credibilitySignals(results,byUrl){
 return results.slice(0,20).flatMap(r=>{
  const url=sourceUrl(r?.url);if(!url)return [];
  const host=hostname(url),government=/(^|\.)gov(?:\.[a-z]{2})?$/.test(host)||/(^|\.)(?:gouv\.fr|gov\.uk)$/.test(host);
  const academic=/(^|\.)(?:edu|ac)(?:\.[a-z]{2})?$/.test(host);
  return [{source_url:url,hostname:host,domain_category:government?'government_domain_pattern':academic?'academic_domain_pattern':host==='github.com'?'repository_platform':'other_domain',
   authority_verified:false,truth_verified:false,evidence_family:byUrl.get(url)?.evidence_family||null,
   content_completeness:r.content_truncated||r.truncated?'truncated':'unspecified',
   suspicious_content:injectionIndicators(contentOf(r)).length>0,
   limitations:['Domain category does not establish expertise, first-hand evidence or independence.']}];
 });
}
function polarityTemplate(sentence){
 let text=normalizeContent(sentence).replace(/[.!?؟]+$/u,'').trim();
 if(text.length<25||text.length>350||words(text).length<5)return null;
 // Qualified/conditional statements are not the same proposition as absolutes.
 if(/\b(?:may|might|could|would|sometimes|possibly|allegedly|reportedly|if|unless|except|peut|pourrait|probablement|si|jamais)\b/u.test(text)||/(?:^|\s)(?:قد|ربما|اذا|إلا|الا)(?=\s|$)/u.test(text)||/\bnot only\b/u.test(text))return null;
 let negative=false;
 const changes=[
  [/\b(is|are|was|were|does|do|did|can|will|has|have|must|should)\s+not\b/gu,'$1'],
  [/\bne\s+([\p{L}]+)\s+pas\b/gu,'$1'],
  [/\bn['’]([\p{L}]+)\s+pas\b/gu,'$1'],
  [/(^|\s)لا\s+(?=\p{L})/gu,'$1']
 ];
 for(const [regex,replacement] of changes){
  const next=text.replace(regex,replacement);
  if(next!==text){if(negative)return null;negative=true;text=next;}
 }
 if(/\b(?:not|never|no|ne|pas|sans)\b/u.test(text)||/(?:^|\s)(?:لا|لم|لن|ليس|ليست|دون)(?=\s|$)/u.test(text))return null;
 // Require an explicit predicate for positive sentences. Exact templates avoid
 // guessing subject/entity equivalence or collapsing different dates and scopes.
 if(!negative&&!/\b(?:is|are|was|were|does|do|did|can|will|has|have|must|should|est|sont|était|étaient|a|ont)\b/u.test(text)&&!/(?:^|\s)(?:يدعم|تدعم|متاح|متاحة)(?=\s|$)/u.test(text))return null;
 return {template:text,polarity:negative?'negative':'positive'};
}
function polarityDisagreements(results,byUrl){
 const groups=new Map();
 for(const r of results.slice(0,20)){
  const url=sourceUrl(r?.url),family=byUrl.get(url);
  if(!url||!family||injectionIndicators(contentOf(r)).length)continue;
  for(const sentence of contentOf(r).slice(0,12000).split(/(?<=[.!?؟])\s+|\n+/u)){
   const parsed=polarityTemplate(sentence);if(!parsed)continue;
   if(!groups.has(parsed.template))groups.set(parsed.template,[]);
   const evidence=groups.get(parsed.template);
   if(evidence.length<20&&!evidence.some(e=>e.source_url===url&&e.polarity===parsed.polarity))
    evidence.push({source_url:url,quote:sentence.trim().slice(0,500),polarity:parsed.polarity,evidence_family:family.evidence_family,hostname:hostname(url)});
  }
 }
 return [...groups].filter(([,rows])=>new Set(rows.map(r=>r.polarity)).size===2).slice(0,20).map(([template,evidence])=>({
  template,evidence,status:'disagreement_candidate',method:'exact_scoped_negation_template',requires_review:true,truth_verified:false,
  distinct_content_families:new Set(evidence.map(e=>e.evidence_family)).size,
  limitations:['Literal opposite polarity is a disagreement candidate, not proof that either source is false.','Only exact normalized templates are compared; paraphrases, implied negation and entity equivalence are not inferred.']
 }));
}
