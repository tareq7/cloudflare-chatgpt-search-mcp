import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyClaims,assertionFeatures} from '../src/core/evidence-analysis.js';
// PR41/PR44 review findings 1-8. These exercise the exported lexical assertion analysis directly (no network, no stubs).
const f=(quote,value='100',time='2025')=>assertionFeatures(quote,value,time);
const uncertain=(feature,label)=>{assert.equal(feature.plain_assertion,false,label);assert.equal(feature.negation_candidate,false,label);};
const pair=(a,b,valueA='100',valueB='100',time='2025',metric='revenue')=>{
 const rows=[{url:'https://one.example/',content:a},{url:'https://two.example/',content:b}];
 return verifyClaims(rows,rows.map((r,i)=>({subject:'Acme',metric,value:i?valueB:valueA,unit:'USD',time,source_url:r.url,quote:r.content})));
};
test('1. signed range endpoints carrying units are range endpoints (ASCII and Unicode minus)',()=>{
 for(const [q,v] of [['Acme profit was -5% to +3% in 2025.','-5%'],['Acme profit was -5% to +3% in 2025.','+3%'],['Acme profit was −5% to +3% in 2025.','-5%'],['Acme profit was −5% to +3% in 2025.','+3%'],
  ['Temperature moved −2 °C–+1 °C in 2025.','-2'],['Temperature moved −2 °C–+1 °C in 2025.','+1'],['Temperature moved -2 °C to +1 °C in 2025.','+1'],
  ['Result was $-1bn to $2bn in 2025.','-1bn'],['Result was $-1bn to $2bn in 2025.','$2bn'],['Result was $-1bn to $2bn in 2025.','$-1bn'],['Profit was between -5% and +3% in 2025.','+3%'],['Profit was −5%–−3% in 2025.','-3%']])
  assert.ok(f(q,v).flags.includes('comparison_or_approximation_cue'),q+' '+v);
 // A lone signed value, with or without a unit, is still an ordinary assertion; the unicode minus is the sign.
 for(const [q,v] of [['Profit was -5% in 2025.','-5%'],['Profit was −5% in 2025.','-5%'],['Profit was +3% in 2025.','+3%'],['Result was $2bn in 2025.','$2bn'],['Temperature was −2 °C in 2025.','-2 °c']])
  assert.equal(f(q,v).plain_assertion,true,q);
 // Unit-bearing values now get bound cues too.
 assert.ok(f('Temperature was more than 2 °C in 2025.','2 °c').flags.includes('comparison_or_approximation_cue'));
 const r=pair('Acme revenue was -5% USD in 2025.','Acme revenue was −5% to +3% USD in 2025.','-5%','+3%');
 assert.equal(r.conflicts.length,0);assert.equal(r.assertion_review.length,1);
});
test('2. "Tesla projects" is a forecast verb; a bare-name "projects in Texas" is left uncertain; determiner nouns stay plain',()=>{
 for(const q of ['Tesla projects revenue of 100 in 2025.','Tesla projects in Texas had revenue of 100 in 2025.','Tesla projects that revenue will reach 100 in 2025.','Panama projects revenue of 100 in 2025.'])
  assert.ok(f(q).flags.includes('hedging_or_forecast_cue'),q),uncertain(f(q),q);
 // "a" or "ill" ending a name is not a determiner.
 for(const q of ['Bill will report revenue of 100 in 2025.','Nokia will report revenue of 100 in 2025.','Tesla will report revenue of 100 in 2025.','Ahmad shall report revenue of 100 in 2025.'])assert.ok(f(q).flags.includes('hedging_or_forecast_cue'),q);
 for(const q of ['The projects revenue was 100 in 2025.','Revenue of the projects was 100 in 2025.','A project in Texas had revenue of 100 in 2025.','His will left 100 in 2025.'])assert.equal(f(q).flags.includes('hedging_or_forecast_cue'),false,q);
});
test('3. pronoun "this/that will" is a forecast; the noun "will of" is not',()=>{
 for(const q of ['This will reach 100 in 2025.','That will bring revenue to 100 in 2025.','Analysts say this will be 100 in 2025.'])assert.ok(f(q).flags.includes('hedging_or_forecast_cue'),q);
 for(const q of ['This will of 100 owners was recorded in 2025.','Her last will left 100 in 2025.'])assert.equal(f(q).flags.includes('hedging_or_forecast_cue'),false,q);
});
test('4. contracted negation groups with its affirmative variant in automatic templates (straight and curly apostrophes)',()=>{
 for(const [neg,aff] of [["isn't","is"],["wasn’t","was"],["aren't","are"],["hasn’t","has"],["can’t","can"],["didn't","did"]])for(const be of ['','be ']){
  const r=verifyClaims([{url:'https://one.example/',content:'The reported manufacturing capacity '+aff+' '+be+'100 units daily.'},{url:'https://two.example/',content:'The reported manufacturing capacity '+neg+' '+be+'100 units daily.'}]);
  assert.equal(r.conflicts.length,1,neg+' '+be);assert.equal(r.conflicts[0].status,'polarity_conflict_candidate',neg+' '+be);
 }
});
test('4b. mirror detection does not treat a contracted denial as an identical body',async()=>{
 const {dedupeContent}=await import('../src/core/evidence-analysis.js');
 const filler=Array.from({length:300},(_,i)=>'term'+i).join(' ');
 const body=word=>'The reported manufacturing capacity of the western plant '+word+' 100 units daily according to the latest operations summary. '+filler;
 const rows=[{url:'https://one.example/',content:body('is')},{url:'https://two.example/',content:body("isn't")}];
 // Identical wording but for the negation is not a mirror; identical bodies still are.
 assert.equal(dedupeContent([rows[0],{url:'https://three.example/',content:body('is')}]).length,1);
 assert.equal(dedupeContent(rows).length,2);
});
test('5. unrelated refusals to comment and denials do not flip polarity; they are qualified',()=>{
 for(const q of ['The company declined to comment; revenue was 100 in 2025.','Revenue was 100 in 2025, and the company did not comment.','The company denied reporting that revenue was 100 in 2025.','Revenue was 100 in 2025 but the company refused to comment.',
  "Acme didn't comment on revenue of 100 in 2025.",'Acme said there was no comment on revenue of 100 in 2025.','La société a démenti un revenu de 100 en 2025.','رفضت الشركة التعليق وكانت الإيرادات 100 في 2025.'])
  uncertain(f(q),q);
 assert.equal(f('Revenue was 100 in 2025.').plain_assertion,true);
 // "declined" alone is a trend verb, not a refusal.
 assert.equal(f('Revenue declined to 100 in 2025.').flags.includes('negation_cue'),false);
 const r=pair('Acme revenue was 100 USD in 2025.','Acme revenue was 100 USD in 2025; the company declined to comment.');
 assert.equal(r.conflicts.length,0);assert.equal(r.claims[0].values[0].negation_candidate_count,0);assert.equal(r.claims[0].values[0].independent_source_count_heuristic,1);
});
test('6. missed targets, rumours, "false that" and opposite direction are qualified, never support or contradiction',()=>{
 assert.ok(f('Revenue missed target of 100 in 2025.').flags.includes('comparison_or_approximation_cue'));
 assert.ok(f('Revenue fell short of the 100 forecast in 2025.').flags.includes('comparison_or_approximation_cue'));
 for(const q of ['Rumour: revenue was 100 in 2025.','Rumors say revenue was 100 in 2025.','Revenue was allegedly 100 in 2025.','Revenue was unconfirmed at 100 in 2025.','Selon des rumeurs, le revenu était de 100 en 2025.','شائعة أن الإيرادات 100 في 2025.'])assert.ok(f(q).flags.includes('hedging_or_forecast_cue'),q);
 for(const q of ['It is false that revenue was 100 in 2025.','Revenue was 100 in 2025, which is false.','A false claim that revenue was 100 in 2025.','Revenue of 100 in 2025 was a hoax.']){uncertain(f(q),q);assert.ok(f(q).flags.includes('ambiguous_negation_scope'),q);}
 for(const q of ['Revenue missed target of 100 in 2025.','Rumour: revenue was 100 in 2025.','It is false that revenue was 100 in 2025.'])uncertain(f(q),q);
 // Direction: quotations of the same claimed value that move in opposite directions are qualified.
 const up=pair('Acme revenue rose 12% USD in 2025.','Acme revenue fell 12% USD in 2025.','12%','12%');
 assert.equal(up.conflicts.length,0);assert.equal(up.claims[0].values[0].plain_assertion_count,0);assert.equal(up.claims[0].values[0].corroboration_candidate,false);
 assert.ok(up.claims[0].values[0].evidence.every(e=>e.assertion.flags.includes('direction_mismatch')&&!e.assertion.plain_assertion));
 const same=pair('Acme revenue rose 12% USD in 2025.','Acme revenue increased 12% USD in 2025.','12%','12%');
 assert.equal(same.claims[0].values[0].plain_assertion_count,2);assert.equal(same.claims[0].values[0].corroboration_candidate,true);
 assert.ok(f('Revenue rose 12% after falling 3% in 2025.','12%').flags.includes('direction_ambiguous'));
});
test('7. French elided bounds are bounds; "pas seulement" is not a negation',()=>{
 for(const [bound,value] of [["pas plus d’","100"],["pas plus d'","100"],["pas moins d’","100"],["plus d’","100"],["moins d'","100"]]){
  const x=f('Le revenu n’est '+bound+value+' en 2025.');
  assert.equal(x.flags.includes('negation_cue'),false,bound);assert.ok(x.flags.includes('comparison_or_approximation_cue'),bound);assert.equal(x.plain_assertion,false,bound);
 }
 for(const q of ['Le revenu n’est pas seulement 100 en 2025.',"Le revenu n'est pas seulement 100 en 2025."])assert.equal(f(q).flags.includes('negation_cue'),false,q);
 assert.equal(f('Le revenu n’est pas 100 en 2025.').negation_candidate,true);
});
test('8. qualifier and negation scope stop at nested brackets, quotes, dashes and Arabic delimiters',()=>{
 // Nested and delimiter-containing qualifiers do not split or leak into the value clause.
 assert.equal(f('Revenue (est. (audited) value) was 100 in 2025.').plain_assertion,true);
 assert.equal(f('Revenue (see note 3; unaudited) was 100 in 2025.').flags.includes('ambiguous_value_scope'),false);
 for(const q of ['Revenue (not audited; see (note 3)) was 100 in 2025.','Revenue (reported (not final)) was 100 in 2025.','Revenue “not confirmed” was 100 in 2025.','Revenue was 100 — not audited — in 2025.','Revenue—not audited—was 100 in 2025.'])
  {uncertain(f(q),q);assert.ok(f(q).flags.includes('negation_cue'),q);}
 assert.ok(f('Revenue [estimated (unaudited)] was 100 in 2025.').flags.includes('hedging_or_forecast_cue'));
 assert.ok(f('Revenue (forecast (final)) was 100 in 2025.').flags.includes('hedging_or_forecast_cue'));
 // A dateline dash keeps the time context; a dash joining numbers stays a range.
 assert.equal(f('Paris, 12 May 2025 — Acme revenue was 100.').plain_assertion,true);
 assert.ok(f('Revenue was 80—100 in 2025.').flags.includes('comparison_or_approximation_cue'));
 // Negation does not scope across a dash, quote or colon.
 for(const q of ['Revenue was not — as noted — 100 in 2025.','Not: revenue was 100 in 2025.'])uncertain(f(q),q);
 assert.equal(f('Revenue was not 100 in 2025.').negation_candidate,true);
 // Arabic punctuation delimits scope.
 for(const q of ['لم تعلق الشركة، وكانت الإيرادات 100 في 2025.','لم تنشر الأرباح؛ كانت الإيرادات 100 في 2025.','هل لم تنشر؟ كانت الإيرادات 100 في 2025.'])
  assert.equal(f(q).negation_candidate,false,q);
 // Arabic conjunction ambiguity (standalone and prefixed و, أو, لكن) yields uncertain, never a negation candidate.
 for(const q of ['لم تنشر الشركة الأرباح وكانت الإيرادات 100 في 2025.','لم تنشر الشركة أو كانت الإيرادات 100 في 2025.','لم تنشر وكانت الإيرادات 100 في 2025.'])
  {const x=f(q);assert.equal(x.negation_candidate,false,q);assert.equal(x.plain_assertion,false,q);}
 // لكن / ولكن remain clause breaks: a denial before them is not scoped to a value after them.
 for(const q of ['لم تنشر الشركة لكن الإيرادات 100 في 2025.','لم تنشر الشركة ولكن الإيرادات 100 في 2025.'])assert.equal(f(q).negation_candidate,false,q);
 // A direct Arabic denial of the value is still a negation candidate.
 assert.equal(f('لم تبلغ الإيرادات 100 في 2025.').negation_candidate,true);
});
