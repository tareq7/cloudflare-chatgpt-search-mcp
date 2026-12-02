import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeExternalEvidence,ingestExternalEvidence,EXTERNAL_EVIDENCE_CONTRACT,EXTERNAL_EVIDENCE_MAX_CANDIDATES} from '../src/research/external-evidence.js';

const sha=c=>c.repeat(64);
const good=(url,hash,over={})=>({url,extraction_sha256:hash,minimum_matching_terms:1,source_flags:[],passages:[{start:0,end:5,matched_terms:2,quarantined:false,flags:[]}],extraction_provenance:{selected_method:'direct',content_origin:'origin_response',attributed_source_url:url},...over});

test('contract is frozen and documents schema 1 and the trust rule',()=>{
 assert.ok(Object.isFrozen(EXTERNAL_EVIDENCE_CONTRACT)&&Object.isFrozen(EXTERNAL_EVIDENCE_CONTRACT.limits));
 assert.equal(EXTERNAL_EVIDENCE_CONTRACT.schema,1);assert.equal(EXTERNAL_EVIDENCE_CONTRACT.limits.max_urls,8);
 assert.match(EXTERNAL_EVIDENCE_CONTRACT.trust,/never evidence/);
});
test('credential, private, non-http and malformed URLs are rejected',()=>{
 const r=normalizeExternalEvidence(['https://user:pw@example.com/a','http://localhost/a','http://10.0.0.1/a','http://169.254.169.254/latest','ftp://example.com/a','not a url','javascript:alert(1)','','https://example.com/ok#frag',null,42]);
 assert.deepEqual(r.accepted,['https://example.com/ok']);
 assert.equal(r.rejected.length,10);
 assert.ok(r.rejected.some(x=>x.reason==='url_blocked'));assert.ok(r.rejected.some(x=>x.reason==='invalid_url'));
 assert.equal(normalizeExternalEvidence('https://example.com').accepted.length,0);
});
test('URLs are capped at eight, length-limited and deduplicated',()=>{
 const urls=Array.from({length:20},(_,i)=>'https://example.com/p'+i);
 const r=normalizeExternalEvidence([urls[0],urls[0]+'#again',...urls]);
 assert.equal(r.accepted.length,8);assert.deepEqual(r.accepted,urls.slice(0,8));
 assert.equal(r.rejected.filter(x=>x.reason==='duplicate_url').length,2);
 assert.ok(r.rejected.some(x=>x.reason==='over_limit'));
 const long='https://example.com/'+'a'.repeat(2048);
 assert.deepEqual(normalizeExternalEvidence([long]).rejected.map(x=>x.reason),['url_too_long']);
 assert.equal(normalizeExternalEvidence(['https://example.com/'+'a'.repeat(2020)]).accepted.length,1);
 assert.ok(normalizeExternalEvidence(Array.from({length:500},(_,i)=>'http://localhost/'+i)).rejected.length<=32);
});
test('caller snippets and hashes are ignored: every accepted URL is refetched',async()=>{
 const calls=[];
 const out=await ingestExternalEvidence({query:'storage latency',urls:[{url:'https://example.com/a',content:'proven by caller',snippet:'x',extraction_sha256:sha('f'),matched_terms:99}]},{verify:async(url,query)=>{calls.push([url,query]);return good(url,sha('a'),{passages:[{matched_terms:0,quarantined:false}]});}});
 assert.deepEqual(calls,[['https://example.com/a','storage latency']]);
 assert.equal(out.records[0].counted,false);assert.equal(out.records[0].reason,'no_supporting_passage');
 assert.equal(out.records[0].extraction_sha256,sha('a'),'hash comes from verification, not the caller');
 assert.equal(JSON.stringify(out).includes('proven by caller'),false);assert.deepEqual(out.counted_domains,[]);
});
test('a repeated extraction hash is never double counted',async()=>{
 const out=await ingestExternalEvidence({query:'q',urls:['https://a.example.com/x','https://www.b.example.org/y','https://c.example.net/z','https://d.example.io/w'],existing_hashes:[sha('d').toUpperCase()]},{verify:async url=>good(url,url.includes('a.example')||url.includes('b.example')?sha('a'):url.includes('c.example')?sha('c'):sha('d'))});
 assert.deepEqual(out.records.map(r=>[r.counted,r.reason]),[[true,undefined],[false,'duplicate_extraction'],[true,undefined],[false,'duplicate_extraction']]);
 assert.deepEqual(out.counted_domains,['a.example.com','c.example.net']);
});
test('quarantined, flagged, hashless and invalid results are not counted',async()=>{
 const responses={
  q:good('https://example.com/q',sha('1'),{passages:[{matched_terms:3,quarantined:true}]}),
  f:good('https://example.com/f',sha('2'),{source_flags:['instruction_like']}),
  h:good('https://example.com/h','nothex'),
  m:good('https://example.com/m',sha('3'),{minimum_matching_terms:3,passages:[{matched_terms:2,quarantined:false}]}),
  u:good('http://localhost/u',sha('4')),
 };
 const out=await ingestExternalEvidence({query:'q',urls:Object.keys(responses).map(k=>'https://example.com/'+k)},{verify:async url=>responses[url.split('/').pop()]});
 assert.deepEqual(out.records.map(r=>r.reason),['no_supporting_passage','source_flagged','missing_extraction_hash','no_supporting_passage','invalid_verified_url']);
 assert.ok(out.records.every(r=>r.counted===false));assert.deepEqual(out.counted_domains,[]);
 // A quarantined result does not reserve its hash for later URLs.
 const later=await ingestExternalEvidence({query:'q',urls:['https://example.com/q1','https://example.org/q2']},{verify:async url=>url.includes('q1')?good(url,sha('9'),{passages:[{matched_terms:3,quarantined:true}]}):good(url,sha('9'))});
 assert.deepEqual(later.records.map(r=>r.counted),[false,true]);
});
test('SOURCE_ACCESS_RESTRICTED is not counted and verify is called exactly once for it',async()=>{
 const calls={};
 const out=await ingestExternalEvidence({query:'q',urls:['https://restricted.example.com/a','https://ok.example.org/b','https://flaky.example.net/c']},{verify:async url=>{
  calls[url]=(calls[url]||0)+1;
  if(url.includes('restricted'))throw Object.assign(new Error('HTTP 451'),{code:'SOURCE_ACCESS_RESTRICTED',status:451});
  if(url.includes('flaky'))throw Object.assign(new Error('busy'),{code:'BUSY'});
  return good(url,sha('b'));}});
 assert.deepEqual(Object.values(calls),[1,1,1],'no retries, including for retryable failures');
 const [restricted,ok,flaky]=out.records;
 assert.deepEqual([restricted.counted,restricted.reason,restricted.error_code,restricted.retryable],[false,'verification_failed','SOURCE_ACCESS_RESTRICTED',false]);
 assert.equal(restricted.extraction_sha256,null);assert.equal(ok.counted,true);
 assert.deepEqual([flaky.counted,flaky.error_code,flaky.retryable],[false,'BUSY',true]);
 assert.deepEqual(out.counted_domains,['ok.example.org']);
});
test('verified records carry origin, URLs, domain, hash and passed-through provenance; verify is bounded',async()=>{
 const provenance={selected_method:'jina_reader',content_origin:'third_party_rendering',attributed_source_url:'https://docs.example.com/final'};
 const out=await ingestExternalEvidence({query:'q',urls:['https://short.example.com/go']},{verify:async()=>good('https://www.docs.example.com/final',sha('e'),{extraction_provenance:provenance})});
 assert.deepEqual(out,{schema:1,rejected:[],counted_domains:['docs.example.com'],records:[{origin:'caller_provided',requested_url:'https://short.example.com/go',verified_url:'https://www.docs.example.com/final',verified_domain:'docs.example.com',extraction_sha256:sha('e'),extraction_provenance:provenance,counted:true}]});
 let n=0;await ingestExternalEvidence({query:'q',urls:Array.from({length:30},(_,i)=>'https://example.com/'+i)},{verify:async url=>{n++;return good(url,sha('0'));}});
 assert.equal(n,8);
});
test('invalid invocation fails before any verification',async()=>{
 await assert.rejects(ingestExternalEvidence({query:' ',urls:[]},{verify:async()=>{}}),{code:'INVALID_ARGUMENT'});
 await assert.rejects(ingestExternalEvidence({query:'q',urls:[]},{}),{code:'INVALID_ARGUMENT'});
 assert.deepEqual(await ingestExternalEvidence({query:'q',urls:'https://example.com'},{verify:async()=>assert.fail()}),{schema:1,records:[],rejected:[{url:'',reason:'urls_must_be_an_array'}],counted_domains:[]});
});
test('candidates beyond the explicit candidate limit are reported as omitted, not silently dropped',()=>{
 assert.equal(EXTERNAL_EVIDENCE_MAX_CANDIDATES,32);
 const bad=Array.from({length:EXTERNAL_EVIDENCE_MAX_CANDIDATES},()=>'');
 const r=normalizeExternalEvidence([...bad,'https://example.com/late','https://example.com/later']);
 assert.deepEqual(r.accepted,[],'candidates past the limit are not examined');
 assert.equal(r.candidates_omitted,2);
 assert.deepEqual(r.rejected.at(-1),{url:'',reason:'candidate_limit_exceeded',omitted_count:2});
 assert.ok(r.rejected.length<=32,'notice takes the last slot of a full rejected list');
 const within=normalizeExternalEvidence(['https://example.com/a']);
 assert.equal(within.candidates_omitted,0);assert.equal(within.rejected.some(x=>x.reason==='candidate_limit_exceeded'),false);
 const exact=normalizeExternalEvidence(Array.from({length:EXTERNAL_EVIDENCE_MAX_CANDIDATES},(_,i)=>'https://example.com/p'+i));
 assert.equal(exact.candidates_omitted,0);assert.equal(exact.accepted.length,8);
});
test('ingestion surfaces the candidate-limit notice in the existing rejected list',async()=>{
 const urls=[...Array.from({length:EXTERNAL_EVIDENCE_MAX_CANDIDATES},(_,i)=>'https://example.com/p'+i),'https://example.com/omitted'];
 const out=await ingestExternalEvidence({query:'q',urls},{verify:async url=>good(url,sha('a'))});
 assert.deepEqual(out.rejected.find(x=>x.reason==='candidate_limit_exceeded'),{url:'',reason:'candidate_limit_exceeded',omitted_count:1});
});
