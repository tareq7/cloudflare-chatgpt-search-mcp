import {quoteNorm} from './quote-normalization.js';
import {sourceIdentity,SOURCE_IDENTITY_LIMITATIONS} from './source-identity.js';
// Local evidence signals are attributed observations, never a truth verdict.
function normalizeKeepCase(text) {
  return String(text || '').normalize('NFKC')
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[آأإ]/g, 'ا')
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, c => String(c.charCodeAt(0) - (c.charCodeAt(0) >= 0x6f0 ? 0x6f0 : 0x660)))
    .replace(/\u066b/g, '.').replace(/\u066c/g, ',').replace(/٪/g, '%')
    .replace(/\s+/gu, ' ').trim();
}
export function normalizeContent(text) { return normalizeKeepCase(text).toLowerCase(); }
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
// These are conservative lexical cues, not a natural-language inference model.
// Keep qualified evidence for inspection, but do not count it as an assertion.
const negationCue=/(?<![\p{L}\p{N}])(?:not(?!\s+only\b)|never|\p{L}*n['\u2019]t|no(?!\s+(?:less|more)\s+than\b)|cannot|pas(?!\s+(?:seulement(?![\p{L}\p{N}])|(?:moins|plus)\s+de(?![\p{L}\p{N}])|(?:moins|plus)\s+d['\u2019]))|jamais|aucun|aucune|(?:[\u0648\u0641])?(?:\u0644\u0645|\u0644\u0646|\u0644\u064a\u0633|\u0644\u064a\u0633\u062a|\u0644\u0627))(?![\p{L}\p{N}])/gu;
const hedgeCue=/(?<![\p{L}\p{N}])(?:expect(?:s|ed|ing)?|forecast(?:s|ed)?|predict(?:s|ed)?|projected|(?<!(?:the|this|that|these|those|a|an|our|its|their|my|your|each|every|all|many|several|some|new|same|\p{Nd}+)\s)projects?|estimated|might|could|would|(?<!(?:the|this|that|these|those|a|an|our|its|their|my|your|his|her|free|good|ill|last|own|living)\s)(?:will|shall)(?!\s+(?:of|and\s+testament)(?![\p{L}\p{N}]))|likely|probably|perhaps|pr\u00e9voit|pr\u00e9vu|estime|pourrait|probablement|\u064a\u062a\u0648\u0642\u0639|\u062a\u062a\u0648\u0642\u0639|\u0645\u062a\u0648\u0642\u0639|\u0633\u0648\u0641|\u0631\u0628\u0645\u0627)(?![\p{L}\p{N}])/u;
// Capitalized "May" after in/of/since... or before a comma/number is the month.
// Lowercase "may" remains a modal hedge. Needs case-preserved text.
function modalMay(clause){
 for(const m of clause.matchAll(/(?<![\p{L}\p{N}])may(?![\p{L}\p{N}])/giu)){
  const before=clause.slice(0,m.index),after=clause.slice(m.index+3);
  if(/^\s+\p{Nd}/u.test(after))continue;
  if(m[0]==='May'&&(/^\s*,/.test(after)||/(?<![\p{L}\p{N}])(?:in|of|since|during|until|by|from|early|late|mid)\s+$/i.test(before)))continue;
  return true;
 }
 return false;
}
// Parentheses are not clause boundaries: a parenthesized qualifier belongs to the clause it sits in (see splitQualifiers).
const clauseBreak=/[;\u061b]|\s+(?:but|mais|while|whereas|up from|down from|compared (?:with|to)|versus|alors que|contre|\u0628\u064a\u0646\u0645\u0627|\u0645\u0642\u0627\u0628\u0644|\u0648?\u0644\u0643\u0646)\s+|(?<=[.!?\u061f])\s+/iu;
const boundBefore=/(?:\b(?:more than|less than|at least|at most|no less than|no more than|not only|pas seulement|non seulement|over|under|about|around|approximately|between|up to|plus de|moins de|au moins|au plus|environ|entre)\s*|(?:\u0627\u0643\u062b\u0631 \u0645\u0646|\u0627\u0642\u0644 \u0645\u0646|\u062d\u0648\u0627\u0644\u064a|\u0646\u062d\u0648|\u0628\u064a\u0646)\s*|[<>~\u2248\u2264\u2265]\s*)$/u;
// Relative time expressions are reported, never resolved to calendar dates:
// the reference point (publication, update or crawl time) is not established.
const shiftCue=/(?<![\p{L}\p{N}])(?:(?:last|next|previous|prior|coming|past) (?:year|quarter|month|week|fiscal year)|(?:recent|past|last) (?:\p{Nd}+ |few |several )?(?:years|decades?)|ces (?:\p{Nd}+ |dix )?derni\u00e8res (?:ann\u00e9es|d\u00e9cennies)|la derni\u00e8re d\u00e9cennie|year[- ]to[- ]date|ytd|so far|to date|as of|since last|l'année (?:dernière|prochaine|passée)|l'an (?:dernier|prochain|passé)|jusqu'à présent|(?:العام|السنة|الشهر) (?:الماضي|الماضية|المقبل|القادم)|حتى الان)(?![\p{L}\p{N}])/gu;
const presentCue=/(?<![\p{L}\p{N}])(?:currently|presently|now|today|this (?:year|quarter|month|week)|recently|latest|actuellement|aujourd'hui|cette année|récemment|حاليا|اليوم|الان|هذا العام|مؤخرا)(?![\p{L}\p{N}])/gu;
export function temporalContext(text,{time,published_date}={}){
 // Typographic apostrophes are folded for cue matching only; quotes are never rewritten.
 const clause=normalizeContent(text).replace(/[أإآ]/g,'ا').replace(/[\u2018\u2019\u201b\u02bc\u2032]/g,"'");
 const explicit_years=unique(clause.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g)||[]);
 const shift=unique([...clause.matchAll(shiftCue)].map(m=>m[0])),present=unique([...clause.matchAll(presentCue)].map(m=>m[0]));
 const claimTime=time&&String(time)!=='unspecified'?String(time):null;
 const anchored=!!claimTime&&explicit_years.length===1&&mentions(clause,claimTime);
 const flags=[];
 // Period-shifting cues make any explicit year ambiguous. Present-tense cues
 // only matter when no single explicit year anchors the clause.
 if(shift.length)flags.push('relative_time_cue');
 else if(present.length&&!anchored&&explicit_years.length!==1)flags.push('relative_time_cue');
 const date=typeof published_date==='string'&&/^\d{4}-\d{2}-\d{2}/.test(published_date)?published_date.slice(0,10):null;
 return {explicit_years:explicit_years.slice(0,6),relative_cues:[...shift,...present].slice(0,6),claim_time:claimTime,
  // A period-shifting cue outranks an explicit year: the year may describe the shifted period.
  resolution:shift.length?(explicit_years.length?'relative_shift_with_explicit_year':'relative_unresolved'):anchored?'explicit_claim_time':explicit_years.length?'explicit_year_unmatched':present.length?'relative_unresolved':'none',
  reference_date_candidate:(shift.length||present.length)&&date?{date,basis:'provider_reported_publication_date',applied:false}:null,flags};
}
const numberToken='[-+]?\\p{Nd}+(?:[.,]\\p{Nd}+)*%?';
const rangeBefore=new RegExp('(?:(?<![\\p{L}\\p{N}])'+numberToken+'\\s*[-\u2013\u2014]|(?<![\\p{L}\\p{N}])'+numberToken+'\\s+(?:to|\u00e0)|(?:between|entre)\\s+'+numberToken+'\\s+(?:and|et))\\s*$','u');
const rangeAfter=/^\s*(?:[-\u2013\u2014]|to\s|\u00e0\s)\s*[-+]?\p{Nd}/u;
// Either endpoint of a numeric range is not an exact value. ISO dates are not ranges.
function rangeEndpoint(clause,m){
 for(const d of clause.matchAll(/(?<!\p{Nd})\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}(?!\p{Nd})/gu))if(m.index>=d.index&&m.index<d.index+d[0].length)return false;
 const unsigned=!/^[-+]/.test(m[0]);
 return rangeAfter.test(clause.slice(m.index+m[0].length))||(unsigned&&rangeBefore.test(clause.slice(0,m.index)));
}
function polarityTemplate(template){
 // Group simple adjacent polarity variants for review. Do not remove negation
 // from arbitrary clauses or change the original quotation.
 return template.replace(/(?<![\p{L}\p{N}])(?:not|pas|(?:[\u0648\u0641])?\u0644\u0627)\s+(?=\{value\})/gu,'');
}
// A parenthesized group that does not contain the value is a qualifier of the clause it sits in.
// Returns the clause text with those groups blanked out, plus the qualifier texts.
function splitQualifiers(clause,needle){
 const qualifiers=[];
 const main=clause.replace(/\([^()]*\)|\[[^\[\]]*\]/g,group=>{
  const inner=group.slice(1,-1);
  if(mentions(inner,needle))return ' '+inner+' ';
  qualifiers.push(inner);return ' ';
 }).replace(/[()\[\]]/g,' ');
 return {main,qualifiers};
}
// Words that end a negation's scope before the value: a comma or coordinating or subordinating word
// starts a new predicate, so a denial before it does not deny the value ("did not comment, and revenue rose 12%").
const scopeBoundary=/[,،]|(?<![\p{L}\p{N}])(?:and|or|that|because|which|who|whether|et|ou|que|qui|parce|و|أن|ان|الذي|التي)(?![\p{L}\p{N}])/u;
const MAX_SCOPE_WORDS=5;
// A negation cue is directly scoped to the value when it precedes the value, no boundary
// intervenes and only a few words separate them. Anything else is unclear scope.
function negationScopesValue(clause,cue,spans){
 const end=cue.index+cue[0].length;
 return spans.some(span=>{
  if(span.index<end)return false;
  const between=clause.slice(end,span.index);
  return !scopeBoundary.test(between)&&(between.match(/[\p{L}\p{N}]+/gu)||[]).length<=MAX_SCOPE_WORDS;
 });
}
function valueSpans(clause,needle,token){
 if(token)return [...clause.matchAll(/(?<![\p{L}\p{N}])[-+]?\p{Nd}+(?:[.,]\p{Nd}+)*(?:%)?(?![\p{L}\p{N}])/gu)].filter(m=>m[0]===needle);
 return [...clause.matchAll(new RegExp('(?<![\\p{L}\\p{N}])'+escapeRegex(needle)+'(?![\\p{L}\\p{N}])','gu'))];
}
export function assertionFeatures(quote,value,time,{published_date}={}){
 const normalized=normalizeKeepCase(quote),needle=normalizeContent(value);
 const casedClauses=normalized.split(clauseBreak).filter(c=>mentions(c,needle));
 const flags=new Set();
 if(casedClauses.length!==1)flags.add('ambiguous_value_scope');
 const {main:casedMain,qualifiers}=splitQualifiers(casedClauses[0]??normalized,needle);
 const clause=casedMain.toLowerCase();
 const token=/^[-+]?\p{Nd}+(?:[.,]\p{Nd}+)*(?:%)?$/u.test(needle);
 const spans=valueSpans(clause,needle,token);
 const negative=[...clause.matchAll(negationCue)];
 if(negative.length)flags.add('negation_cue');
 if(negative.length>1||negative.some(cue=>!negationScopesValue(clause,cue,spans)))flags.add('ambiguous_negation_scope');
 if(hedgeCue.test(clause)||modalMay(casedMain))flags.add('hedging_or_forecast_cue');
 for(const q of qualifiers){
  // Qualifier text cannot be tied to the value syntactically: a denial inside it is review-only, never a confirmed negation.
  if([...q.toLowerCase().matchAll(negationCue)].length){flags.add('negation_cue');flags.add('ambiguous_negation_scope');}
  if(hedgeCue.test(q.toLowerCase())||modalMay(q))flags.add('hedging_or_forecast_cue');
 }
 if(token){
  const matches=spans;
  if(matches.length!==1)flags.add('ambiguous_value_scope');
  if(matches.some(m=>boundBefore.test(clause.slice(0,m.index))||rangeEndpoint(clause,m)))flags.add('comparison_or_approximation_cue');
 }
 // Several distinct years (ranges, "between X and Y") are ambiguous with or without a claim time.
 const years=new Set(clause.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g)||[]);
 if(years.size>1||time&&String(time)!=='unspecified'&&!mentions(clause,time))flags.add('time_context_uncertain');
 // Temporal cues come from the whole clause, qualifiers included; temporalContext does its own lowercase normalization.
 const temporal=temporalContext(casedClauses[0]??normalized,{time,published_date});
 for(const f of temporal.flags)flags.add(f);
 const all=[...flags];
 return {plain_assertion:all.length===0,negation_candidate:all.length===1&&all[0]==='negation_cue',flags:all,temporal,method:'lexical_scope_review'};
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
      const n = nums[0], template = polarityTemplate(normalizeContent(sentence.slice(0,n.index) + '{value}' + sentence.slice(n.index+n[0].length)));
      claims.push({subject:template, metric:'literal_sentence_template', value:n[0], unit:'literal', time:'unspecified',
        source_url:r.url, quote:sentence.trim(), extraction:'numeric_template_candidate'});
      if (claims.length >= 20) return claims;
    }
  }
  return claims;
}
// Keep literal quotation matching strict. Locale punctuation can encode either
// decimals or digit grouping; an overlapping interpretation is reason to review
// formatting, not to claim equivalence or disagreement.
function numericInterpretations(raw){
 const normalized=normalizeContent(raw);
 if(!/^[+-]?\d+(?:[.,]\d+)*%?$/.test(normalized))return new Set();
 const pct=normalized.endsWith('%')?'%':'',sign=normalized.startsWith('-')?'-':'',body=normalized.replace(/^[+-]/,'').replace(/%$/,'');
 const values=new Set();
 const canonical=(whole,fraction='')=>{whole=whole.replace(/^0+(?=\d)/,'');fraction=fraction.replace(/0+$/,'');values.add((whole==='0'&&!fraction?'':sign)+whole+(fraction?'.'+fraction:'')+pct);};
 if(/^\d+$/.test(body))canonical(body);
 if(/^\d+[.,]\d+$/.test(body)){const [whole,fraction]=body.split(/[.,]/);canonical(whole,fraction);}
 if(/^\d{1,3}(?:,\d{3})+$/.test(body)||/^\d{1,3}(?:\.\d{3})+$/.test(body))canonical(body.replace(/[.,]/g,''));
 if(/^\d{1,3}(?:,\d{3})+\.\d+$/.test(body)){const [whole,fraction]=body.split('.');canonical(whole.replace(/,/g,''),fraction);}
 if(/^\d{1,3}(?:\.\d{3})+,\d+$/.test(body)){const [whole,fraction]=body.split(',');canonical(whole.replace(/\./g,''),fraction);}
 return values;
}
function formattingOverlap(values){
 if(values.length<2)return false;
 let common=numericInterpretations(values[0].value);
 for(const row of values.slice(1)){const next=numericInterpretations(row.value);common=new Set([...common].filter(v=>next.has(v)));if(!common.size)return false;}
 return common.size>0;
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
    const original = results.find(r => sourceUrl(r.url) === url && quoteNorm(normalizeContent(contentOf(r))).includes(quoteNorm(normalizeContent(quote))));
    if (!original || !mentions(quote,value)) {
      // A truncated excerpt cannot establish absence from the full source.
      // Absence is only established when the matching result explicitly reports verified completeness.
      const matching=results.filter(r=>sourceUrl(r.url)===url);
      const truncated=matching.some(r=>r.content_truncated||r.truncated||r.source_truncated||r.truncation?.source_truncated);
      const verifiedComplete=!truncated&&matching.length>0&&matching.every(r=>r.absence_conclusive===true||r.truncation?.quote_absence_conclusive===true);
      rejected.push({source_url:url, reason:'quotation_or_value_not_in_source',...(truncated?{source_excerpt_truncated:true}:{}),...(!verifiedComplete?{absence_not_established:true}:{})}); continue;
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
    const published=original.published_date||(original.publication_dates?.length===1?original.publication_dates[0].date:null);
    const assertion=assertionFeatures(quote,value,claim.time,{published_date:published});
    const identity=sourceIdentity(url);
    if (!evidence.some(e=>e.source_url===url&&e.quote===quote.slice(0,500)&&JSON.stringify(e.assertion)===JSON.stringify(assertion))) evidence.push({source_url:url,quote:quote.slice(0,500),assertion,
      hostname:hostname(url),registrable_domain:identity?.registrable_domain??null,independence_unit:identity?.independence_unit||hostname(url),
      ...(identity?.origin_candidates?{origin_candidates:identity.origin_candidates}:{}),
      ...(original.content_truncated||original.truncated||original.source_truncated||original.truncation?.source_truncated?{excerpt_truncated:true}:{}),
      evidence_family:source.evidence_family,providers:original.providers || (original.provider ? [original.provider] : [])});
  }
  const out=[...groups.values()].slice(0,20).map(g=>{
    const values=[...g.values.values()].map(v=>{
      const fs=new Set(v.evidence.map(e=>e.evidence_family)), hosts=new Set(v.evidence.map(e=>e.hostname));
      const asserted=v.evidence.filter(e=>e.assertion.plain_assertion);
      // Subdomains of one registrable domain and intermediary copies of one
      // origin count once; the minimum across family, host and site is kept.
      const independent=Math.min(new Set(asserted.map(e=>e.evidence_family)).size,new Set(asserted.map(e=>e.hostname)).size,new Set(asserted.map(e=>e.independence_unit)).size);
      return {...v,distinct_content_families:fs.size,distinct_hostnames:hosts.size,distinct_registrable_domains:new Set(v.evidence.map(e=>e.registrable_domain||e.hostname)).size,distinct_independence_units:new Set(v.evidence.map(e=>e.independence_unit)).size,
        corroboration_candidate:independent>=2,independent_source_count_heuristic:independent,plain_assertion_count:asserted.length,negation_candidate_count:v.evidence.filter(e=>e.assertion.negation_candidate).length};
    });
    const assertedValues=values.filter(v=>v.plain_assertion_count>0);
    const polarityConflict=values.some(v=>v.plain_assertion_count>0&&v.negation_candidate_count>0);
    const qualified=values.some(v=>v.evidence.some(e=>!e.assertion.plain_assertion));
    const status=polarityConflict?'polarity_conflict_candidate':assertedValues.length>1?(formattingOverlap(assertedValues)?'numeric_format_review_candidate':'conflict_candidate'):qualified?'assertion_review_candidate':values.some(v=>v.corroboration_candidate)?'corroboration_candidate':'single_evidence_family';
    return {subject:g.subject,metric:g.metric,unit:g.unit,time:g.time,values,status,
      extraction:g.automatic?'numeric_template_candidate':'caller_supplied_context',requires_review:true};
  });
  return {claims:out,conflicts:out.filter(g=>['conflict_candidate','polarity_conflict_candidate'].includes(g.status)),assertion_review:out.filter(g=>g.status==='assertion_review_candidate'),format_review:out.filter(g=>g.status==='numeric_format_review_candidate'),rejected,
    method:'attributed_quote_and_context_comparison',truth_verified:false,limitations:[
      'Provider agreement is not independent evidence. Mirrors and duplicate content count as one evidence family.',
      'Distinct hostnames are only an independence heuristic; common ownership, syndication and source copying may remain undetected.',
      'Numeric template candidates may compare different events, units or times; inspect the quotations before drawing conclusions.',
      'Numeric formatting overlap is ambiguous: inspect original locale, unit and precision; no equivalence is asserted.',
      'Lexical negation, forecast, comparison and time cues exclude qualified evidence from plain-assertion counts. They are review candidates, not semantic entailment or calibrated contradiction judgments.',
      'Quoted presence and matching context do not establish semantic entailment or truth. No source is declared authoritative.',
      'Relative time cues (e.g. last year, currently, so far) are reported but never resolved to dates; such evidence is excluded from plain-assertion counts.',
      ...SOURCE_IDENTITY_LIMITATIONS
    ]};
}
