import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceKind,institutionalDomain} from '../src/core/source-kind.js';
import {evidenceGaps} from '../src/research/session.js';
import {verifyPassages} from '../src/research/passages.js';
import {fetchPage} from '../src/search.js';
import {verifyClaims} from '../src/core/evidence-analysis.js';
import {routeProviders} from '../src/core/provider-routing.js';
test('publisher categories respect domain boundaries and avoid bare ccTLD misclassification',()=>{
 for(const host of ['economie.gouv.fr','mhlw.go.jp','canada.gc.ca','gob.mx','army.mil','usa.gov','gov.uk'])assert.equal(sourceKind(host),'government_domain',host);
 for(const host of ['who.int','ec.europa.eu','worldbank.org'])assert.equal(sourceKind(host),'intergovernmental_domain',host);
 for(const host of ['ox.ac.uk','mit.edu'])assert.equal(sourceKind(host),'academic_domain',host);
 for(const host of ['shop.ac','evil.gov.uk.example.com','fakewho.int','who.int.example.com'])assert.equal(institutionalDomain(host),false,host);
});
test('research term coverage distinguishes exact and inflected signals without asserting entailment',()=>{
 const state={query:'\u0645\u0639\u062f\u0644 \u0627\u0644\u0636\u0631\u064a\u0628\u0629 \u0627\u0644\u0633\u0639\u0648\u062f\u064a\u0629',min_domains:1,sources:[{verified_domain:'example.com',verification:{minimum_matching_terms:1,source_flags:[],passages:[{matched_terms:1,untrusted_excerpt:'\u0636\u0631\u064a\u0628\u0629 \u0627\u0644\u0645\u0645\u0644\u0643\u0629 \u0627\u0644\u0633\u0639\u0648\u062f\u064a\u0629 \u0628\u0645\u0639\u062f\u0644 \u0645\u062d\u062f\u062f',semantic_relevance:0.7,quarantined:false}]}}]};
 const result=evidenceGaps(state);assert.deepEqual(result.missing_terms,[]);assert.deepEqual(result.exact_covered_terms,['\u0627\u0644\u0633\u0639\u0648\u062f\u064a\u0629']);assert.equal(result.semantic_ranked_passages,1);assert.equal(result.lexical_coverage_only,true);
});
test('quote absence in a truncated PDF is explicitly inconclusive',async()=>{
 const result=await verifyPassages({}, {url:'https://example.com/paper.pdf',query:'storage latency',quote:'storage latency 23 ms'}, {pdf:async()=>{throw Error('PDF fixture unavailable')},reader:async()=>({url:'https://example.com/paper.pdf',title:'Fixture',content:'storage latency results were reported.',truncated:true})});
 assert.equal(result.quote_status,'not_found_in_truncated_extraction');assert.equal(result.quote_excerpt_status,'not_found_in_truncated_extraction');assert.equal(result.source_page_mapping,'unavailable');assert.equal(result.source_truncated,true);
});
test('direct PDF content type rejection is typed for fallback',async()=>{
 const original=globalThis.fetch;globalThis.fetch=async()=>new Response('not a readable PDF',{headers:{'content-type':'application/pdf'}});
 try{await assert.rejects(fetchPage({},{url:'https://example.com/download'}),{code:'PDF_CONTENT'});}finally{globalThis.fetch=original;}
});

test('numeric formatting ambiguity is reported without pretending it is a contradiction or equivalence',()=>{
 const make=(value,host)=>({url:'https://'+host+'/',content:'The reported manufacturing capacity is '+value+' units daily.'});
 const same=verifyClaims([make('1,200','one.example'),make('1200','two.example')]);
 assert.equal(same.conflicts.length,0);assert.equal(same.format_review.length,1);assert.equal(same.truth_verified,false);
 const different=verifyClaims([make('1,200','one.example'),make('2200','two.example')]);
 assert.equal(different.conflicts.length,1);assert.equal(different.format_review.length,0);
});
test('automatic routing skips undated GDELT only for strict date filters; explicit selection is honored',()=>{
 assert.ok(routeProviders({},['football news'],{}).providers.includes('gdelt'));
 assert.ok(!routeProviders({},['football news'],{require_published_date:true}).providers.includes('gdelt'));
 assert.deepEqual(routeProviders({},['football news'],{require_published_date:true,providers:['gdelt']}).providers,['gdelt']);
});
