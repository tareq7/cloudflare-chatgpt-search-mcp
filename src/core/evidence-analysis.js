// Local evidence signals are attributed observations, never a truth verdict.
export function normalizeContent(text) {
  return String(text || '').normalize('NFKC').toLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[آأإ]/g, 'ا').replace(/\s+/gu, ' ').trim();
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
  return (normalizeContent(text).match(/[-+]?\d+(?:[.,]\d+)*(?:%|٪)?|\b(?:no|not|never|without|false|ne|pas|jamais|sans|non)\b|(?:^|\s)(?:لا|ليس|لم|لن|دون|غير)(?=\s|$)/gu) || []).map(x => x.trim()).sort().join('|');
}
function mirrors(a, b) {
  if(a.content_truncated||b.content_truncated||a.truncated||b.truncated)return null;
  const at = normalizeContent(contentOf(a)), bt = normalizeContent(contentOf(b));
  const aw = words(at), bw = words(bt);
  // Short search snippets and headlines cannot establish duplicated articles.
  if (at.length < 160 || bt.length < 160 || aw.length < 25 || bw.length < 25) return null;
  if (at === bt) return 'exact_normalized_body';
  if (aw.length < 80 || bw.length < 80 || at.length > 50000 || bt.length > 50000 ||
      Math.min(aw.length, bw.length) / Math.max(aw.length, bw.length) < 0.92 ||
      sensitiveTokens(at) !== sensitiveTokens(bt)) return null;
  const as = shingleSet(aw), bs = shingleSet(bw);
  let overlap = 0;
  for (const s of as) if (bs.has(s)) overlap++;
  return overlap / (as.size + bs.size - overlap) >= 0.94 ? 'near_identical_body' : null;
}
export function dedupeContent(results = []) {
  const out = [];
  for (const raw of results.slice(0, 100)) {
    if (!raw || !sourceUrl(raw.url)) continue;
    const source_urls = sourcesOf(raw);
    let match, method;
    for (const entry of out) {
      method = source_urls.some(u => entry.source_urls.includes(u)) ? 'same_source_url' : mirrors(entry, raw);
      if (method) { match = entry; break; }
    }
    if (!match) {
      out.push({...raw, source_urls, providers: unique(raw.providers || (raw.provider ? [raw.provider] : [])),
        evidence_family: 'content-' + out.length, mirror_count: Math.max(0, source_urls.length - 1),
        duplicate_method: null});
      continue;
    }
    match.source_urls = unique([...match.source_urls, ...source_urls]);
    match.alternate_urls = unique([...(match.alternate_urls || []), ...source_urls.filter(u => u !== match.url)]);
    match.providers = unique([...match.providers, ...(raw.providers || (raw.provider ? [raw.provider] : []))]);
    match.queries = unique([...(match.queries || []), ...(raw.queries || [])]);
    match.mirror_count = match.source_urls.length - 1;
    match.duplicate_method = method;
    // Keep the best available excerpt, preserving its attribution.
    if (contentOf(raw).length > contentOf(match).length) {
      match.content = contentOf(raw);
      match.content_source_url = raw.content_source_url || raw.url;
    }
  }
  return out;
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
  return new RegExp('(?<![\\p{L}\\p{N}])' + escapeRegex(needle) + '(?![\\p{L}\\p{N}])', 'u').test(normalizeContent(text));
}
function autoClaims(results) {
  const claims = [];
  for (const r of results.slice(0, 20)) {
    // Automatic extraction groups only near-identical sentence templates. It
    // intentionally does not infer entities, measurement units or event dates.
    for (const sentence of contentOf(r).slice(0,12000).split(/(?<=[.!?؟])\s+|\n+/u)) {
      const nums = [...sentence.matchAll(/(?<![\p{L}\p{N}])[-+]?\d+(?:[.,]\d+)*(?:%|٪)?(?![\p{L}\p{N}])/gu)];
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
export function verifyClaims(results = [], claims = []) {
  const families = dedupeContent(results), byUrl = new Map();
  for (const r of families) for (const url of r.source_urls) byUrl.set(url, r);
  const input = claims.length ? claims.slice(0,20) : autoClaims(results);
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
    const automatic = claim.extraction === 'numeric_template_candidate';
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
  return {claims:out,conflicts:out.filter(g=>g.status==='conflict_candidate'),rejected,
    method:'attributed_quote_and_context_comparison',truth_verified:false,limitations:[
      'Provider agreement is not independent evidence. Mirrors and duplicate content count as one evidence family.',
      'Distinct hostnames are only an independence heuristic; common ownership, syndication and source copying may remain undetected.',
      'Numeric template candidates may compare different events, units or times; inspect the quotations before drawing conclusions.',
      'Quoted presence and matching context do not establish semantic entailment or truth. No source is declared authoritative.'
    ]};
}
