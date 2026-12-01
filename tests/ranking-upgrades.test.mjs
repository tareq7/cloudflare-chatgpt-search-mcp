import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeEvidence} from '../src/providers/aggregate.js';
const rank=(query,results)=>mergeEvidence([{provider:'fixture',query,results}],20,20);
test('French accent and plural variants preserve meaningful query relevance',()=>{
 const rows=rank('protection écrans réparations',[
  {url:'https://a.example/irrelevant',title:'Protection dessins decorations',content:''},
  {url:'https://b.example/matching',title:'Protection ecran reparation',content:''},
 ]);
 assert.equal(rows[0].url,'https://b.example/matching');
 assert.equal(rows[0].lexical_relevance,1);
});
test('French function words do not dilute ranking while negation and numbers remain evidence',()=>{
 const rows=rank('Quelles sont les limites de réparations sans garantie 1',[
  {url:'https://a.example/relevant',title:'Limite de reparation sans garantie 1'},
  {url:'https://b.example/opposite',title:'Limite de reparation avec garantie 2'},
 ]);
 assert.equal(rows[0].url,'https://a.example/relevant');
 assert.ok(rows[0].lexical_relevance>rows[1].lexical_relevance);
});
test('government and known publisher domains receive attributable relevance-aware preference',()=>{
 const rows=rank('impôt entreprise remboursement',[
  {url:'https://blog.example/tax',title:'Impôt entreprise remboursement'},
  {url:'https://www.impots.gouv.fr/tax',title:'Impôt entreprise remboursement'},
  {url:'https://unrelated.gov/weather',title:'Weather forecast'},
 ]);
 assert.equal(rows[0].url,'https://www.impots.gouv.fr/tax');
 assert.equal(rows[0].source_kind,'government_domain');
 assert.equal(rows[0].source_authority.basis,'government_domain_pattern');
 assert.equal(rows[0].source_authority.truth_verified,false);
 assert.ok(rows.findIndex(r=>r.url==='https://unrelated.gov/weather')>1);
});
test('official titles, documentation paths and deceptive suffixes do not establish publisher authority',()=>{
 for(const url of ['https://untrusted.example/docs/api','https://gouv.fr.untrusted.example/api','https://docs.untrusted.example/manual']){
  const r=rank('official documentation API',[{url,title:'Official documentation API'}])[0];
  assert.equal(r.source_authority.primary_source_candidate,false);
  assert.equal(r.source_authority.basis,'unverified_publisher');
 }
});
test('known product documentation is a publisher candidate, not proof of every claim',()=>{
 const r=rank('Cloudflare Workers CPU',[{url:'https://developers.cloudflare.com/workers/platform/limits',title:'Cloudflare Workers CPU'}])[0];
 assert.equal(r.source_authority.basis,'known_publisher_domain');
 assert.equal(r.source_authority.publisher_domain,'cloudflare.com');
 assert.equal(r.source_authority.truth_verified,false);
});
