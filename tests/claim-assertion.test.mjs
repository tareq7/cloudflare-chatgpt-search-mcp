import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyClaims,assertionFeatures} from '../src/core/evidence-analysis.js';
const pair=(a,b,valueA='100',valueB='100',time='2025')=>{
 const rows=[{url:'https://one.example/',content:a},{url:'https://two.example/',content:b}];
 const claims=rows.map((r,i)=>({subject:'Acme',metric:'revenue',value:i?valueB:valueA,unit:'USD',time,source_url:r.url,quote:r.content}));
 return verifyClaims(rows,claims);
};
test('same literal value affirmed and denied is not corroboration',()=>{
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was not 100 USD in 2025.');
 assert.equal(r.conflicts[0].status,'polarity_conflict_candidate');
 assert.equal(r.claims[0].values[0].independent_source_count_heuristic,1);
 assert.equal(r.truth_verified,false);
});
test('forecasts and bounds do not produce numeric conflicts',()=>{
 for(const b of ['Analysts expect Acme revenue of 120 USD in 2025.','Acme revenue was more than 120 USD in 2025.','Acme revenue was approximately 120 USD in 2025.']){
  const r=pair('Acme revenue was 100 USD in 2025.',b,'100','120');
  assert.equal(r.conflicts.length,0,b);assert.equal(r.assertion_review.length,1,b);
 }
});
test('a prior period mentioned in a quote does not establish the claimed current value',()=>{
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was 120 USD in 2025, up from 80 USD in 2024.','100','80');
 assert.equal(r.conflicts.length,0);assert.ok(r.assertion_review[0].values[1].evidence[0].assertion.flags.includes('time_context_uncertain'));
});
test('polarity cues handle French and Arabic without treating every nearby word as negation',()=>{
 assert.ok(assertionFeatures('Le revenu ne fut pas 100 USD en 2025.','100','2025').negation_candidate);
 assert.ok(assertionFeatures('\u0648\u0644\u0645 \u062a\u0628\u0644\u063a \u0627\u0644\u0645\u0628\u064a\u0639\u0627\u062a 100 \u062f\u0648\u0644\u0627\u0631 \u0641\u064a 2025.','100','2025').negation_candidate);
 assert.ok(assertionFeatures('In May 2025, Acme revenue was 100 USD.','100','2025').plain_assertion);
 assert.ok(assertionFeatures('Acme turnover was 100 USD in 2025, but profit was not reported.','100','2025').plain_assertion);
});
test('automatic numeric templates group simple adjacent negation for review',()=>{
 const r=verifyClaims([{url:'https://one.example/',content:'The reported manufacturing capacity is 100 units daily.'},{url:'https://two.example/',content:'The reported manufacturing capacity is not 100 units daily.'}]);
 assert.equal(r.conflicts.length,1);assert.equal(r.conflicts[0].status,'polarity_conflict_candidate');
});
test('a high relevance score never changes evidence assertion polarity',()=>{
 const a={url:'https://one.example/',content:'The reported manufacturing capacity is 100 units daily.',relevance_score:0.01};
 const b={url:'https://two.example/',content:'The reported manufacturing capacity is not 100 units daily.',relevance_score:0.99};
 assert.equal(verifyClaims([a,b]).conflicts[0].status,'polarity_conflict_candidate');
});

test('terminal punctuation is not a numeric continuation',()=>{
 assert.ok(assertionFeatures('In 2025, Acme revenue was 100.','100','2025').plain_assertion);
 assert.ok(assertionFeatures('In 2025, Acme revenue was 100, reported today.','100','2025').plain_assertion);
 for(const text of ['In 2025, Acme revenue was 100.5.','In 2025, Acme revenue was 100,000.'])assert.equal(assertionFeatures(text,'100','2025').plain_assertion,false);
});
const flagsOf=(quote,value='100',time='2025')=>assertionFeatures(quote,value,time);
test('contracted negation (straight and curly apostrophes) is a negation cue, never a plain assertion',()=>{
 for(const word of ['wasn','isn','didn','doesn','don','aren','weren','hasn','haven','hadn','won','can','couldn','shouldn','wouldn'])for(const apostrophe of ["'",'’']){
  const f=flagsOf('Acme revenue '+word+apostrophe+'t be 100 USD in 2025.');
  assert.ok(f.flags.includes('negation_cue'),word+apostrophe);assert.equal(f.plain_assertion,false,word+apostrophe);
 }
 assert.ok(flagsOf('Acme revenue wasn’t 100 USD in 2025.').negation_candidate);
 assert.ok(flagsOf("Acme revenue n't 100 USD in 2025.").flags.includes('negation_cue'));
 assert.equal(flagsOf('Acme revenue was 100 USD in 2025 and Don Smith agreed.').plain_assertion,true);
});
test('contracted-negation source does not corroborate an affirmative source',()=>{
 for(const apostrophe of ["'",'’']){
  const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue wasn'+apostrophe+'t 100 USD in 2025.');
  assert.equal(r.claims[0].values[0].independent_source_count_heuristic,1);
  assert.equal(r.conflicts[0].status,'polarity_conflict_candidate');assert.equal(r.truth_verified,false);
 }
});
test('either endpoint of a numeric range is not an exact value',()=>{
 const ranged=[['between 80 and 100','100'],['between 80 and 100','80'],['from 80 to 100','100'],['from 80 to 100','80'],['80-100','100'],['80-100','80'],['80–100','100'],['80–100','80'],['80—100','100'],['80—100','80'],['100-120','100'],['100-120','120'],['100 to 120','100'],['100 to 120','120']];
 for(const [range,value] of ranged){
  const f=flagsOf('Acme revenue was '+range+' USD in 2025.',value);
  assert.ok(f.flags.includes('comparison_or_approximation_cue'),range+' '+value);assert.equal(f.plain_assertion,false,range+' '+value);
 }
 assert.equal(flagsOf('Acme revenue was -100 USD in 2025.','-100').plain_assertion,true);
 assert.equal(flagsOf('Acme revenue was 100 USD in Q1-2025.').plain_assertion,true);
 assert.equal(flagsOf('Acme revenue was 100 USD on 2025-03-01.','100','unspecified').plain_assertion,true);
 assert.equal(flagsOf('Acme revenue was 100 USD in 2025 and 120 USD later.').flags.includes('comparison_or_approximation_cue'),false);
});
test('a range endpoint does not produce a numeric conflict',()=>{
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was 80-120 USD in 2025.','100','120');
 assert.equal(r.conflicts.length,0);assert.equal(r.assertion_review.length,1);
});
test('month May and the noun project are not forecast cues; modal and verb forms still are',()=>{
 for(const q of ['In May, Acme revenue was 100 USD in 2025.','Acme revenue was 100 USD since May 2025.','Revenue of May, 100 USD, was reported for 2025.','The project revenue was 100 USD in 2025.','Acme revenue in the projects was 100 USD in 2025.'])
  assert.equal(flagsOf(q).flags.includes('hedging_or_forecast_cue'),false,q);
 for(const q of ['Acme may report revenue of 100 USD in 2025.','Acme projects revenue of 100 USD in 2025.','Acme revenue is projected to be 100 USD in 2025.','Acme revenue was projected at 100 USD in 2025.','Acme revenue in May may reach 100 USD in 2025.','Acme will project 100 USD in revenue in 2025.'])
  assert.equal(flagsOf(q).flags.includes('hedging_or_forecast_cue'),true,q);
});

// --- PR41 review-fix regression tests ---
test('an unrelated denial that does not scope the value is not a negation candidate or polarity conflict',()=>{
 for(const [q,value] of [['Revenue rose 12% in 2024, and the company did not comment.','12%'],['No analysts were surprised that revenue rose 12% in 2024.','12%'],
  ['Le revenu a augmenté de 12% en 2024, et la société n’a pas commenté.','12%'],['ارتفعت الإيرادات 12% في 2024، ولم تعلق الشركة.','12%']]){
  const f=flagsOf(q,value,'2024');
  assert.equal(f.negation_candidate,false,q);assert.equal(f.plain_assertion,false,q);assert.ok(f.flags.includes('ambiguous_negation_scope'),q);
 }
 const r=pair('Acme revenue rose 12% USD in 2024.','Acme revenue rose 12% USD in 2024, and the company did not comment.','12%','12%','2024');
 assert.notEqual(r.claims[0].status,'polarity_conflict_candidate');assert.equal(r.conflicts.length,0);
 // Scoped denials remain negation candidates.
 for(const q of ['Revenue did not rise 12% in 2024.','Revenue was not 12% in 2024.','Le revenu n’a pas atteint 12% en 2024.','لم تبلغ الإيرادات 12% في 2024.'])assert.equal(flagsOf(q,'12%','2024').negation_candidate,true,q);
 assert.equal(pair('Acme revenue was 12% USD in 2024.','Acme revenue was not 12% USD in 2024.','12%','12%','2024').conflicts[0].status,'polarity_conflict_candidate');
});
test('parenthesized qualifiers keep contributing hedge and negation flags to the value clause',()=>{
 const hedged=['Revenue of 12% (estimated) in 2024.','Revenue of 12% in 2024 [forecast].','Le revenu de 12% (prévu) en 2024.','الإيرادات 12% (متوقع) في 2024.'];
 for(const q of hedged)assert.ok(flagsOf(q,'12%','2024').flags.includes('hedging_or_forecast_cue'),q);
 for(const q of ['Revenue of 12% (not audited) in 2024.','Le revenu de 12% (pas audité) en 2024.','الإيرادات 12% (لم تدقق) في 2024.']){
  const f=flagsOf(q,'12%','2024');
  assert.ok(f.flags.includes('negation_cue'),q);assert.equal(f.plain_assertion,false,q);assert.equal(f.negation_candidate,false,q);
 }
 for(const q of ['Revenue was 12% in 2024 (see note 3).','Revenue (12%) rose in 2024.'])assert.equal(flagsOf(q,'12%','2024').plain_assertion,true,q);
 assert.equal(pair('Acme revenue was 12% USD in 2024.','Acme revenue of 12% USD (estimated) in 2024.','12%','12%','2024').claims[0].values[0].plain_assertion_count,1);
});
test('English will and shall are forecast cues; noun will and goodwill are not',()=>{
 for(const q of ['Revenue will reach 12% in 2024.','Revenue shall reach 12% in 2024.','Analysts say growth will be 12% in 2024.'])assert.ok(flagsOf(q,'12%','2024').flags.includes('hedging_or_forecast_cue'),q);
 for(const q of ['The will of 12% of owners was recorded in 2024.','Goodwill was 12% of assets in 2024.','Her free will and 12% of votes in 2024.','Her last will left 12% in 2024.'])assert.equal(flagsOf(q,'12%','2024').flags.includes('hedging_or_forecast_cue'),false,q);
});
test('French pas seulement is not negation and pas moins/plus de is a bound; plain pas stays negation',()=>{
 const seulement=flagsOf('Le revenu n’est pas seulement 12% en 2024.','12%','2024');
 assert.equal(seulement.flags.includes('negation_cue'),false);
 // "Not only X" is non-exclusive: neither a negation nor an exact claim for X.
 assert.ok(seulement.flags.includes('comparison_or_approximation_cue'));assert.equal(seulement.plain_assertion,false);
 assert.equal(seulement.negation_candidate,false);
 for(const bound of ['pas moins de','pas plus de']){
  const f=flagsOf('Le revenu n’est '+bound+' 12% en 2024.','12%','2024');
  assert.equal(f.flags.includes('negation_cue'),false,bound);assert.ok(f.flags.includes('comparison_or_approximation_cue'),bound);assert.equal(f.plain_assertion,false,bound);
 }
 assert.equal(flagsOf('Le revenu n’est pas 12% en 2024.','12%','2024').negation_candidate,true);
 assert.equal(flagsOf('Le revenu ne fut pas 12% en 2024.','12%','2024').negation_candidate,true);
 // English counterparts.
 assert.equal(flagsOf('Revenue was not only 12% in 2024.','12%','2024').flags.includes('negation_cue'),false);
 for(const q of ['Revenue was not only 12% in 2024.','Le revenu est non seulement 12% en 2024.','Le revenu n\u2019est pas seulement 12% en 2024.']){
  const f=flagsOf(q,'12%','2024');
  assert.equal(f.flags.includes('negation_cue'),false,q);assert.ok(f.flags.includes('comparison_or_approximation_cue'),q);assert.equal(f.plain_assertion,false,q);
 }
 assert.ok(flagsOf('Revenue was no more than 12% in 2024.','12%','2024').flags.includes('comparison_or_approximation_cue'));
});
test('French mais and Arabic لكن/ولكن end the clause so negation and hedges do not leak',()=>{
 for(const q of ['Le revenu était de 12% en 2024, mais la marge n’est pas publiée.','La marge n’est pas publiée, mais le revenu était de 12% en 2024.',
  'Le revenu était de 12% en 2024 mais la direction prévoit une baisse.','Le revenu était de 12% en 2024 mais la marge pourrait baisser.',
  'كانت الإيرادات 12% في 2024 لكن الأرباح لم تنشر.','الأرباح لم تنشر، ولكن الإيرادات كانت 12% في 2024.','الأرباح لم تنشر لكنّ الإيرادات كانت 12% في 2024.','الأرباح لم تنشر لكن الإيرادات كانت 12% في 2024.','كانت الإيرادات 12% في 2024 ولكن الأرباح متوقع أن تنخفض.'])
  assert.equal(flagsOf(q,'12%','2024').plain_assertion,true,q);
 // The cue is still found when it modifies the value's own clause.
 assert.equal(flagsOf('Le revenu n’est pas 12% en 2024, mais la marge est publiée.','12%','2024').negation_candidate,true);
 assert.equal(flagsOf('الإيرادات لم تكن 12% في 2024 لكن الأرباح نشرت.','12%','2024').negation_candidate,true);
 // Arabic words that merely contain the letters are not boundaries (no \b / substring split).
 assert.equal(flagsOf('الإيرادات لكنيسة 12% في 2024.','12%','2024').flags.includes('ambiguous_value_scope'),false);
});
test('multi-year and open-ended time spans are flagged even without a claim time',()=>{
 // flagsOf defaults an undefined time to 2025, so call assertionFeatures directly.
 const noTime=(q,v,time)=>assertionFeatures(q,v,time);
 for(const time of [undefined,'unspecified'])for(const q of ['Revenue was 12% over 2019-2023.','Revenue was 12% between 2020 and 2024.','Revenue was 12% in 2020 and again in 2024.']){
  const f=noTime(q,'12%',time);
  assert.ok(f.flags.includes('time_context_uncertain'),q);assert.equal(f.plain_assertion,false,q);
 }
 for(const q of ['Revenue was 12% in recent years.','Revenue was 12% over the past decade.','Revenue was 12% over the last 5 years.','Le revenu \u00e9tait de 12% ces dix derni\u00e8res ann\u00e9es.','Le revenu \u00e9tait de 12% ces derni\u00e8res ann\u00e9es.']){
  const f=noTime(q,'12%',undefined);
  assert.ok(f.flags.includes('relative_time_cue'),q);assert.equal(f.plain_assertion,false,q);
 }
 // A single year or no year stays a plain assertion; a claim time that is absent from the clause is still flagged.
 assert.equal(noTime('Revenue was 12% in 2024.','12%',undefined).plain_assertion,true);
 assert.equal(noTime('Revenue was 12% in 2024.','12%','2023').flags.includes('time_context_uncertain'),true);
 assert.equal(noTime('Revenue was 12% in 2024, 2024 again.','12%','2024').flags.includes('time_context_uncertain'),false);
});
