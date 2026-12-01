import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeContent,dedupeContent,expandQueries,verifyClaims} from '../src/core/evidence-analysis.js';
const body = 'A detailed article reports careful observations about the screen protector manufacturing process and quality assurance. The team checked each panel before delivery and documented the results for customers. Warranty terms remain available on the official product page.';
test('normalization removes Arabic marks but preserves French accents, numbers and negation',()=>{
  assert.equal(normalizeContent('أَخْبَارُ الـيَوْم  55'), 'اخبار اليوم 55');
  assert.equal(normalizeContent('Écran PAS 120'), 'écran pas 120');
});
test('content mirrors retain URLs and providers in one evidence family',()=>{
  const result=dedupeContent([{url:'https://one.example/article',content:body,providers:['jina']},
    {url:'https://two.example/copy',content:body.toUpperCase(),providers:['tavily']}]);
  assert.equal(result.length,1); assert.equal(result[0].mirror_count,1);
  assert.deepEqual(result[0].providers,['jina','tavily']);
  assert.deepEqual(result[0].source_urls,['https://one.example/article','https://two.example/copy']);
});
test('short snippets, changed quantities and changed negation are not merged',()=>{
  assert.equal(dedupeContent([{url:'https://one.example/',content:'same short sentence'},{url:'https://two.example/',content:'same short sentence'}]).length,2);
  const long=body.repeat(4);
  assert.equal(dedupeContent([{url:'https://one.example/',content:long+' Price is 100 USD.'},{url:'https://two.example/',content:long+' Price is 120 USD.'}]).length,2);
  assert.equal(dedupeContent([{url:'https://one.example/',content:long+' This is approved.'},{url:'https://two.example/',content:long+' This is not approved.'}]).length,2);
});
test('near identical articles merge only with matching sensitive tokens',()=>{
  const long=Array.from({length:30},(_,i)=>body+' Section '+i+'. ').join(' ');
  const rows=dedupeContent([{url:'https://one.example/',content:long+' Verified locally.'},{url:'https://two.example/',content:long+' Verified independently.'}]);
  assert.equal(rows.length,1); assert.equal(rows[0].duplicate_method,'near_identical_body');
});
test('English glossary expands Arabic and French while preserving names and numbers',()=>{
  const result=expandQueries(['Samsung screen protector price 55'],{expansion_languages:['ar','fr']});
  assert.deepEqual(result.queries,['Samsung screen protector price 55','Samsung واقي شاشة سعر 55',"Samsung protection d'écran prix 55"]);
  assert(result.expansions.every(x=>x.method==='curated_term_substitution'));
});
test('French and Arabic glossary expands into English',()=>{
  assert(expandQueries(['Samsung سعر 55'],{expansion_languages:['en']}).queries.includes('Samsung price 55'));
  assert(expandQueries(['Samsung prix 55'],{expansion_languages:['ar']}).queries.includes('Samsung سعر 55'));
});
test('operators, quotes, unknown terms and hard query cap are preserved',()=>{
  for(const query of ['site:example.com price','"screen protector" price','price OR warranty','Samsung 55 RTX4070']) {
    assert.deepEqual(expandQueries([query],{expansion_languages:['ar','fr']}).queries,[query]);
  }
  assert.equal(expandQueries(['news','price','warranty','supplier'],{expansion_languages:['ar','fr']}).queries.length,4);
});
test('explicit translations take precedence and retain original query',()=>{
  const result=expandQueries(['price site:example.com'],{query_translations:[{query:'سعر site:example.com',language:'ar',original_query:'price site:example.com'}],expansion_languages:['fr']});
  assert.deepEqual(result.queries,['price site:example.com','سعر site:example.com']);
});
const row=(host,value,time='2025',extra='')=>({url:'https://'+host+'/article',content:'Acme revenue was '+value+' USD in '+time+'. '+extra,providers:['jina','tavily']});
const claim=(r,value,time='2025')=>({subject:'Acme',metric:'revenue',value,unit:'USD',time,source_url:r.url,quote:r.content.split('. ')[0]+'.'});
test('structured conflicting numeric claims require review and matching context',()=>{
  const a=row('one.example','100'),b=row('two.example','120');
  const result=verifyClaims([a,b],[claim(a,'100'),claim(b,'120')]);
  assert.equal(result.conflicts.length,1); assert.equal(result.conflicts[0].values.length,2);
  assert.equal(result.conflicts[0].requires_review,true); assert.equal(result.truth_verified,false);
});
test('different reporting periods and units never create numeric conflict',()=>{
  const a=row('one.example','100','2024'),b=row('two.example','120','2025');
  assert.equal(verifyClaims([a,b],[claim(a,'100','2024'),claim(b,'120','2025')]).conflicts.length,0);
  const altered={...claim(b,'120'),unit:'EUR'};
  assert.equal(verifyClaims([b],[altered]).rejected[0].reason,'claim_context_not_in_quotation');
});
test('multiple providers of one source are not corroboration',()=>{
  const a=row('one.example','100');
  const result=verifyClaims([a],[claim(a,'100')]);
  assert.equal(result.claims[0].status,'single_evidence_family');
  assert.equal(result.claims[0].values[0].independent_source_count_heuristic,1);
});
test('mirrored long articles never count as independent corroboration',()=>{
  const a=row('one.example','100','2025',body),b=row('two.example','100','2025',body);
  const result=verifyClaims([a,b],[{...claim(a,'100'),quote:a.content},{...claim(b,'100'),quote:b.content}]);
  assert.equal(result.claims[0].status,'single_evidence_family');
  assert.equal(result.claims[0].values[0].distinct_content_families,1);
});
test('distinct excerpts on different hosts yield only a corroboration candidate',()=>{
  const a=row('one.example','100'), b=row('two.example','100','2025','This separate excerpt includes a different attribution.');
  const result=verifyClaims([a,b],[claim(a,'100'),claim(b,'100')]);
  assert.equal(result.claims[0].status,'corroboration_candidate');
  assert.equal(result.truth_verified,false);
});
test('forged, missing and unrelated quotation evidence is rejected',()=>{
  const a=row('one.example','100');
  for(const altered of [{...claim(a,'100'),quote:'Acme revenue was 999 USD in 2025.'},{...claim(a,'100'),source_url:'https://unknown.example/'},{...claim(a,'100'),subject:'Other'}]) {
    const result=verifyClaims([a],[altered]); assert.equal(result.claims.length,0); assert.equal(result.rejected.length,1);
  }
});
test('automatic candidates compare a single numeric sentence template conservatively',()=>{
  const a={url:'https://one.example/',content:'The reported manufacturing capacity is 100 units daily.'},
    b={url:'https://two.example/',content:'The reported manufacturing capacity is 120 units daily.'};
  const result=verifyClaims([a,b]);
  assert.equal(result.conflicts.length,1); assert.equal(result.claims[0].extraction,'numeric_template_candidate');
  assert.equal(result.truth_verified,false);
});
test('automatic extraction refuses multi-number contexts instead of inferring entity/time',()=>{
  assert.equal(verifyClaims([row('one.example','100','2025')]).claims.length,0);
});

test('swapping quantities never creates a near-mirror family',()=>{
  const long=Array.from({length:30},(_,i)=>body+' Section '+i+'. ').join(' ');
  const a={url:'https://one.example/',content:long+' Acme produced 100 panels while Beta produced 200 panels.'};
  const b={url:'https://two.example/',content:long+' Acme produced 200 panels while Beta produced 100 panels.'};
  assert.equal(dedupeContent([a,b]).length,2);
});
test('overlapping source URLs merge every connected family transitively',()=>{
  const a={url:'https://one.example/',content:'Short independent snippet A',providers:['jina']};
  const b={url:'https://two.example/',content:'Short independent snippet B',providers:['tavily']};
  const bridge={...a,source_urls:[b.url],providers:['you_free']};
  const rows=dedupeContent([a,b,bridge]);
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].source_urls,[a.url,b.url]);
  assert.deepEqual(rows[0].providers,['jina','tavily','you_free']);
});
test('a later sameURL full excerpt connects an earlier snippet to its mirror',()=>{
  const short={url:'https://one.example/',content:'A short teaser',content_truncated:true};
  const fullMirror={url:'https://two.example/',content:body};
  const fullOriginal={url:short.url,content:body};
  const rows=dedupeContent([short,fullMirror,fullOriginal]);
  assert.equal(rows.length,1);assert.equal(rows[0].content,body);
  assert.equal(rows[0].content_truncated,undefined);
  assert.equal(rows[0].content_source_url,fullMirror.url);
});
test('clipped prefixes are never body mirror evidence',()=>{
  const rows=dedupeContent([{url:'https://one.example/',content:body,content_truncated:true},{url:'https://two.example/',content:body,content_truncated:true}]);
  assert.equal(rows.length,2);
});
test('shortX fullY fullX cannot create false corroboration',()=>{
  const short=row('one.example','100');short.content_truncated=true;
  const fullY=row('two.example','100','2025',body);
  const fullX=row('one.example','100','2025',body);
  const result=verifyClaims([short,fullY,fullX],[claim(short,'100'),claim(fullY,'100')]);
  assert.equal(result.claims[0].values[0].distinct_content_families,1);
  assert.equal(result.claims[0].status,'single_evidence_family');
});
test('selected trusted families preserve mirror grouping across shorter raw snippets',()=>{
  const a=row('one.example','100'),b=row('two.example','100');
  const selected=[{...a,source_urls:[a.url,b.url]}];
  const result=verifyClaims([a,b],[claim(a,'100'),claim(b,'100')],selected);
  assert.equal(result.claims[0].status,'single_evidence_family');
  assert.equal(result.claims[0].values[0].distinct_content_families,1);
  assert.equal(result.claims[0].values[0].evidence.length,2);
});
test('untrusted evidence_family values cannot assert or split internal families',()=>{
  const a={...row('one.example','100'),evidence_family:'fake-family'};
  const b={...row('two.example','100','2025','An independently worded source.'),evidence_family:'fake-family'};
  const result=verifyClaims([a,b],[claim(a,'100'),claim(b,'100')]);
  assert.equal(result.claims[0].status,'corroboration_candidate');
});
test('spoofed automatic extraction marker does not bypass caller context checks',()=>{
  const a=row('one.example','100');
  const spoof={...claim(a,'100'),subject:'Unrelated',metric:'unrelated',extraction:'numeric_template_candidate'};
  const result=verifyClaims([a],[spoof]);
  assert.equal(result.claims.length,0);assert.equal(result.rejected[0].reason,'claim_context_not_in_quotation');
});

test('ArabicIndic and EasternArabicIndic digits normalize without changing quantities',()=>{
 assert.equal(normalizeContent('١٠٠ ۱۲۰ ١٬٠٠٠ ١٫٥ ١٠٪'),'100 120 1,000 1.5 10%');
});
test('long articles with different ArabicIndic quantities remain separate',()=>{
 const long=Array.from({length:30},(_,i)=>body+' Section '+i+'. ').join(' ');
 const a={url:'https://one.example/',content:long+' بلغت مبيعات الشركة ١٠٠ منتج.'};
 const b={url:'https://two.example/',content:long+' بلغت مبيعات الشركة ٢٠٠ منتج.'};
 assert.equal(dedupeContent([a,b]).length,2);
});
test('numeric claim100 cannot match100000, grouped100000 or decimal100',()=>{
 for(const reported of ['100000','100,000','100.0','١٠٠٬٠٠٠','١٠٠٫٠']){
  const a=row('one.example',reported);
  const result=verifyClaims([a],[claim(a,'100')]);
  assert.equal(result.claims.length,0,reported);
  assert.equal(result.rejected[0].reason,'quotation_or_value_not_in_source',reported);
 }
 const exact=row('one.example','100');
 assert.equal(verifyClaims([exact],[claim(exact,'100')]).claims.length,1);
});
test('exact equivalent ArabicIndic quantities can support literal numeric claims',()=>{
 const a=row('one.example','١٠٠');
 assert.equal(verifyClaims([a],[claim(a,'100')]).claims.length,1);
});
test('automatic extraction finds ArabicIndic numerical template candidates',()=>{
 const a={url:'https://one.example/',content:'The reported manufacturing capacity is ١٠٠ units daily.'};
 const b={url:'https://two.example/',content:'The reported manufacturing capacity is ٢٠٠ units daily.'};
 const result=verifyClaims([a,b]);
 assert.equal(result.conflicts.length,1);
 assert.deepEqual(result.conflicts[0].values.map(v=>v.value),['١٠٠','٢٠٠']);
});
test('numeric percentage matching never accepts a larger or fractional value',()=>{
 for(const reported of ['1000%','100.0%','100,000%']){
  const a=row('one.example',reported);
  assert.equal(verifyClaims([a],[claim(a,'100%')]).claims.length,0);
 }
 const a=row('one.example','100%');
 assert.equal(verifyClaims([a],[claim(a,'100%')]).claims.length,1);
 const b=row('two.example','١٠٠٪');
 assert.equal(verifyClaims([b],[claim(b,'100%')]).claims.length,1);
});

test('claim quotation accepts equivalent typographic punctuation without changing quantities',()=>{
 const url='https://example.com/claim';
 const rows=[{url,content:'Acme’s revenue was 100 USD in 2025—reported.'}];
 const result=verifyClaims(rows,[{subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:url,quote:"Acme's revenue was 100 USD in 2025-reported."}]);
 assert.equal(result.claims.length,1);
});
