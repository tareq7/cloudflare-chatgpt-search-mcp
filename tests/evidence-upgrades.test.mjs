import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyClaims} from '../src/core/evidence-analysis.js';
const source=(host,content)=>({url:'https://'+host+'/report',content,providers:['jina']});
test('same-scope nonnumeric polarity disagreement is attributed without a truth verdict',()=>{
 const a=source('one.example','Acme storage supports encrypted backups for enterprise accounts.');
 const b=source('two.example','Acme storage does not support encrypted backups for enterprise accounts.');
 // Exact grammatical template comparisons abstain on support/supports morphology.
 assert.equal(verifyClaims([a,b]).polarity_conflicts.length,0);
 const c=source('three.example','Acme storage does support encrypted backups for enterprise accounts.');
 const result=verifyClaims([c,b]);
 assert.equal(result.polarity_conflicts.length,1);
 assert.equal(result.polarity_conflicts[0].status,'disagreement_candidate');
 assert.equal(result.polarity_conflicts[0].truth_verified,false);
 assert.deepEqual(new Set(result.polarity_conflicts[0].evidence.map(e=>e.source_url)),new Set([c.url,b.url]));
});
test('different scopes, qualifications and conditional negation are not contradictions',()=>{
 const positive=source('one.example','Acme storage is available for enterprise accounts in France.');
 for(const content of [
  'Acme storage is not available for enterprise accounts in Germany.',
  'Acme storage might not be available for enterprise accounts in France.',
  'Acme storage is not only available for enterprise accounts in France.',
  'If configured incorrectly Acme storage is not available for enterprise accounts in France.'
 ])assert.equal(verifyClaims([positive,source('two.example',content)]).polarity_conflicts.length,0,content);
});
test('French and Arabic same-template negation stays multilingual and conservative',()=>{
 for(const [yes,no] of [
 ['Le stockage Acme est disponible pour tous les comptes professionnels.','Le stockage Acme n’est pas disponible pour tous les comptes professionnels.'],
 ['خدمة اكمي تدعم النسخ الاحتياطي المشفر لجميع الحسابات التجارية.','خدمة اكمي لا تدعم النسخ الاحتياطي المشفر لجميع الحسابات التجارية.']
 ])assert.equal(verifyClaims([source('one.example',yes),source('two.example',no)]).polarity_conflicts.length,1);
});
test('credibility output reports domain observations and never asserts trust from a title',()=>{
 const a={...source('service-public.gouv.fr','Information about residence applications.'),title:'Official guidance'};
 const b={...source('fake.example','Official authoritative documents.'),title:'Official government documentation'};
 const result=verifyClaims([a,b]);
 assert.equal(result.sources[0].domain_category,'government_domain_pattern');
 assert.equal(result.sources[1].domain_category,'other_domain');
 assert(result.sources.every(s=>s.authority_verified===false&&s.truth_verified===false));
 assert.equal(result.sources[1].trust_score,undefined);
});
