import test from 'node:test';
import assert from 'node:assert/strict';
import {registrableDomain,originCandidates,sourceIdentity,independenceUnit,sameSite} from '../src/core/source-identity.js';
import {verifyClaims,temporalContext,assertionFeatures} from '../src/core/evidence-analysis.js';
import {verifyPassages,extractionQuality,LEGAL_RESTRICTION_STATUSES} from '../src/research/passages.js';

test('registrable domains follow the embedded PSL subset and report their basis',()=>{
 const cases=[
  ['news.bbc.co.uk','bbc.co.uk','psl_subset_icann'],['www.moh.gov.sa','moh.gov.sa','psl_subset_icann'],
  ['a.b.example.com','example.com','single_label_tld'],['foo.github.io','foo.github.io','psl_subset_private'],
  ['x.y.ministry.gov.zz','ministry.gov.zz','heuristic_cc_second_level'],['EXAMPLE.COM.','example.com','single_label_tld'],
 ];
 for(const [host,domain,basis] of cases){const r=registrableDomain(host);assert.equal(r.registrable_domain,domain,host);assert.equal(r.basis,basis,host);}
 assert.equal(registrableDomain('co.uk').registrable_domain,null);assert.equal(registrableDomain('co.uk').basis,'public_suffix_only');
 assert.equal(registrableDomain('github.io').basis,'private_suffix_platform_apex');
 assert.equal(registrableDomain('1.2.3.4').basis,'ip_address');assert.equal(registrableDomain('').basis,'invalid');
});
test('hosting tenants are distinct; subdomains of one site are not',()=>{
 assert.equal(sameSite('https://alice.github.io/a','https://bob.github.io/b'),false);
 assert.equal(sameSite('https://news.example.com/a','https://blog.example.com/b'),true);
 assert.equal(sameSite('https://a.example.co.uk/','https://b.other.co.uk/'),false);
});
test('intermediary URLs yield origin candidates only, never relabelled sources',()=>{
 const wb=originCandidates('https://web.archive.org/web/20240101000000/https://www.reuters.com/a');
 assert.deepEqual(wb.map(c=>[c.url,c.via]),[['https://www.reuters.com/a','internet_archive']]);
 assert.equal(originCandidates('https://www-example-com.translate.goog/p?a=1&_x_tr_sl=en')[0].url,'https://www.example.com/p?a=1');
 assert.equal(originCandidates('https://my--site-org.translate.goog/')[0].url,'https://my-site.org/');
 assert.equal(originCandidates('https://example-com.cdn.ampproject.org/c/s/example.com/amp/a')[0].url,'https://example.com/amp/a');
 assert.equal(originCandidates('https://r.jina.ai/https://foo.org/a')[0].url,'https://foo.org/a');
 assert.deepEqual(originCandidates('https://example.com/web/2024/https://x.org'),[]);
 assert.deepEqual(originCandidates('https://web.archive.org/web/2024/javascript:alert(1)'),[]);
 const id=sourceIdentity('https://web.archive.org/web/2024/https://www.reuters.com/a');
 assert.equal(id.hostname,'web.archive.org');assert.equal(id.independence_unit,'reuters.com');assert.equal(id.independence_basis,'intermediary_origin_candidate');
 assert.equal(independenceUnit('not a url'),'');
});

const row=(url,value,time='2025',extra={})=>({url,content:'In '+time+', Acme revenue was '+value+' USD.',providers:['jina'],...extra});
const claim=(r,value,time='2025')=>({subject:'Acme',metric:'revenue',value,unit:'USD',time,source_url:r.url,quote:r.content});
test('subdomains of one registrable domain are one independence unit',()=>{
 const a=row('https://news.example.com/a','100'),b=row('https://blog.example.com/b','100');
 const r=verifyClaims([a,b],[claim(a,'100'),claim(b,'100')]);
 const v=r.claims[0].values[0];
 assert.equal(v.distinct_hostnames,2);assert.equal(v.distinct_registrable_domains,1);
 assert.equal(v.independent_source_count_heuristic,1);assert.equal(v.corroboration_candidate,false);
 assert.equal(v.evidence[0].registrable_domain,'example.com');
 const c=row('https://other.example.org/c','100');
 assert.equal(verifyClaims([a,c],[claim(a,'100'),claim(c,'100')]).claims[0].status,'corroboration_candidate');
});
test('an archived copy of an origin does not corroborate that origin',()=>{
 const a=row('https://www.reuters.com/a','100'),b=row('https://web.archive.org/web/2025/https://www.reuters.com/a','100');
 const v=verifyClaims([a,b],[claim(a,'100'),claim(b,'100')]).claims[0].values[0];
 assert.equal(v.independent_source_count_heuristic,1);
 const archived=v.evidence.find(e=>e.source_url===b.url);
 assert.equal(archived.source_url,b.url,'attribution stays with the retrieved URL');
 assert.equal(archived.origin_candidates[0].registrable_domain,'reuters.com');
});

test('temporal context reports relative cues without resolving them',()=>{
 const t=temporalContext('Revenue rose 5% last year, reaching 100.',{published_date:'2025-03-01T00:00:00Z'});
 assert.deepEqual(t.relative_cues,['last year']);assert.equal(t.resolution,'relative_unresolved');
 assert.deepEqual(t.reference_date_candidate,{date:'2025-03-01',basis:'provider_reported_publication_date',applied:false});
 assert.ok(t.flags.includes('relative_time_cue'));
 const anchored=temporalContext('In 2025, Acme revenue was 100, reported today.',{time:'2025'});
 assert.equal(anchored.resolution,'explicit_claim_time');assert.deepEqual(anchored.flags,[],'an explicit claim year anchors present-tense wording');
 assert.ok(temporalContext('Revenue so far in 2025 is 100.',{time:'2025'}).flags.includes('relative_time_cue'),'period-shifting cues are never anchored');
 assert.ok(temporalContext('الإيرادات في العام الماضي 100').flags.includes('relative_time_cue'));
 assert.ok(temporalContext("Le chiffre d'affaires de l'année dernière est 100.").flags.includes('relative_time_cue'));
 assert.equal(temporalContext('Acme revenue was 100 USD.').resolution,'none');
 for(const text of ['Acme, as often reported, earned 100.','The pastry year 2025 earned 100.','Snowfall was 100 cm.'])assert.deepEqual(temporalContext(text).relative_cues,[],text);
});
test('relative-time evidence is excluded from plain-assertion counts and conflicts',()=>{
 const f=assertionFeatures('Acme revenue was 100 USD last year.','100');
 assert.equal(f.plain_assertion,false);assert.ok(f.flags.includes('relative_time_cue'));
 const a={url:'https://one.example/a',content:'Acme revenue is currently 100 USD.',published_date:'2024-06-01'};
 const b={url:'https://two.example/b',content:'Acme revenue is currently 120 USD.',published_date:'2025-06-01'};
 const r=verifyClaims([a,b],[{subject:'Acme',metric:'revenue',value:'100',unit:'USD',source_url:a.url,quote:a.content},{subject:'Acme',metric:'revenue',value:'120',unit:'USD',source_url:b.url,quote:b.content}]);
 assert.equal(r.conflicts.length,0,'different unresolved "currently" references are not a conflict');
 assert.equal(r.assertion_review.length,1);
 assert.equal(r.claims[0].values[0].evidence[0].assertion.temporal.reference_date_candidate.date,'2024-06-01');
 assert.ok(r.limitations.some(l=>/Relative time cues/.test(l)));
});
test('quotation absence in a truncated excerpt is not reported as conclusive',()=>{
 const a={url:'https://one.example/a',content:'In 2025, Acme revenue was 100 USD.',content_truncated:true};
 const r=verifyClaims([a],[{...claim(a,'100'),quote:'In 2025, Acme revenue was 100 USD. Later text.'}]);
 assert.equal(r.rejected[0].reason,'quotation_or_value_not_in_source');
 assert.equal(r.rejected[0].absence_not_established,true);
 const full={url:'https://one.example/b',content:'In 2025, Acme revenue was 100 USD.'};
 const missing=verifyClaims([full],[{...claim(full,'100'),quote:'Missing quotation 100.'}]).rejected[0];
 assert.equal(missing.absence_not_established,true,'completeness is not asserted by an untruncated excerpt alone');assert.equal(missing.source_excerpt_truncated,undefined);
 const verified={...full,truncation:{quote_absence_conclusive:true}};
 assert.equal(verifyClaims([verified],[{...claim(verified,'100'),quote:'Missing quotation 100.'}]).rejected[0].absence_not_established,undefined);
});

const article='Storage latency is measured in milliseconds across the cluster. '.repeat(8);
test('quality-triggered fallback replaces a JavaScript shell with Reader text and records provenance',async()=>{
 let readerCalls=0;
 const r=await verifyPassages({}, {url:'https://example.com/app',query:'storage latency'},{
  direct:async()=>({url:'https://example.com/app',content:'Please enable JavaScript to view this site.'}),
  reader:async()=>{readerCalls++;return {url:'https://example.com/app',title:'App',content:article};}});
 assert.equal(readerCalls,1);assert.equal(r.extraction,'jina_reader');assert.equal(r.fallback_reason,'LOW_EXTRACTION_QUALITY');
 const p=r.extraction_provenance;
 assert.equal(p.selection,'reader_after_low_quality_direct');assert.equal(p.content_origin,'third_party_rendering');
 assert.equal(p.attributed_source_url,'https://example.com/app');assert.equal(p.intermediary.provider,'jina-reader');
 assert.deepEqual(p.attempts.map(a=>[a.method,a.outcome]),[['direct','low_quality'],['jina_reader','selected']]);
 assert.ok(p.attempts[0].quality.flags.includes('javascript_shell'));
 assert.equal(r.truncation.quote_absence_conclusive,false,'third-party rendering never proves absence');
});
test('sufficient direct text never dispatches Reader',async()=>{
 const r=await verifyPassages({}, {url:'https://example.com/doc',query:'storage latency'},{
  direct:async()=>({url:'https://example.com/doc',content:article}),reader:async()=>assert.fail('must not call Reader')});
 assert.equal(r.extraction,'direct');assert.equal(r.extraction_provenance.selection,'direct_text');assert.equal(r.extraction_provenance.content_origin,'origin_response');
 assert.equal(r.truncation.basis,'none');assert.equal(r.truncation.quote_absence_conclusive,false,'extracted HTML text is not a verified complete representation');assert.equal(r.fallback_reason,undefined);
});
test('low-quality direct text is kept when Reader fails or is not better',async()=>{
 const direct=async()=>({url:'https://example.com/s',content:'Storage menu.'});
 const failed=await verifyPassages({}, {url:'https://example.com/s',query:'storage latency'},{direct,reader:async()=>{throw Object.assign(Error('x'),{code:'JINA_UNAVAILABLE'});}});
 assert.equal(failed.extraction,'direct');assert.equal(failed.extraction_provenance.selection,'direct_text_after_reader_failed');
 assert.equal(failed.extraction_provenance.attempts[1].reason,'JINA_UNAVAILABLE');
 const worse=await verifyPassages({}, {url:'https://example.com/s',query:'storage latency'},{direct,reader:async()=>({url:'https://example.com/s',content:'Unrelated menu text.'})});
 assert.equal(worse.extraction,'direct');assert.equal(worse.extraction_provenance.selection,'direct_text_after_reader_not_better');
 await assert.rejects(verifyPassages({}, {url:'https://example.com/s',query:'storage latency'},{direct,reader:async()=>{throw Object.assign(Error('x'),{code:'DEADLINE_EXCEEDED'});}}),{code:'DEADLINE_EXCEEDED'});
});
test('origin authentication, payment and legal refusals never trigger Reader fallback',async()=>{
 assert.deepEqual([...LEGAL_RESTRICTION_STATUSES],[401,402,403,407,451]);
 for(const status of LEGAL_RESTRICTION_STATUSES){
  await assert.rejects(verifyPassages({}, {url:'https://example.com/paywalled',query:'storage latency'},{
   direct:async()=>{throw Object.assign(Error('HTTP '+status),{code:'UPSTREAM_HTTP',status});},reader:async()=>assert.fail('must not bypass origin restriction')}),
   e=>e.code==='SOURCE_ACCESS_RESTRICTED'&&e.status===status);
 }
 // Transient or generic failures keep the existing Reader fallback.
 const r=await verifyPassages({}, {url:'https://example.com/flaky',query:'storage latency'},{
  direct:async()=>{throw Object.assign(Error('HTTP 503'),{code:'UPSTREAM_HTTP',status:503});},reader:async()=>({url:'https://example.com/flaky',content:article})});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.extraction_provenance.attempts[0].status,503);assert.equal(r.extraction_provenance.selection,'reader_after_direct_unavailable');
});
test('truncation reports its basis and limit',async()=>{
 const chars=await verifyPassages({}, {url:'https://example.com/long',query:'storage latency',quote:'absent quotation'},{
  direct:async()=>({url:'https://example.com/long',content:article,truncated:true,source_truncated:false})});
 assert.equal(chars.truncation.basis,'character_limit');assert.equal(chars.truncation.character_limit,50000);assert.equal(chars.truncation.quote_absence_conclusive,false);
 assert.equal(chars.quote_status,'not_found_in_truncated_extraction');
 const bytes=await verifyPassages({}, {url:'https://example.com/long',query:'storage latency'},{
  direct:async()=>({url:'https://example.com/long',content:article,truncated:true,source_truncated:true})});
 assert.equal(bytes.truncation.basis,'byte_limit');
});
test('extraction quality is lexical and bounded',()=>{
 assert.equal(extractionQuality({content:''},'storage latency').sufficient,false);
 assert.equal(extractionQuality({content:'Storage latency: 18 ms.'},'storage latency').sufficient,true,'short but on-topic text is kept');
 assert.equal(extractionQuality({content:'Home About Contact'},'storage latency').sufficient,false);
 assert.equal(extractionQuality({content:'x '.repeat(2000)},'storage latency').sufficient,true,'long text without terms is not discarded');
});
