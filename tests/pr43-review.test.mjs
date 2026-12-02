import test from 'node:test';
import assert from 'node:assert/strict';
import {originCandidates,sourceIdentity,independenceUnit,sameSite} from '../src/core/source-identity.js';
import {verifyClaims,temporalContext,assertionFeatures} from '../src/core/evidence-analysis.js';
import {verifyPassages,LEGAL_RESTRICTION_STATUSES} from '../src/research/passages.js';

const article='Storage latency is measured in milliseconds across the cluster. '.repeat(8);
const shell='Please enable JavaScript to view this site.';
const run=(args,deps)=>verifyPassages({},{query:'storage latency',...args},deps);
const http=(status,extra={})=>Object.assign(Error('HTTP '+status),{code:'UPSTREAM_HTTP',status,...extra});
const restricted=status=>e=>e.code==='SOURCE_ACCESS_RESTRICTED'&&e.status===status;

// 1. Access restrictions before Reader (HTML and PDF)
test('restricted statuses include 403 and never reach Reader on the HTML path',async()=>{
 assert.deepEqual([...LEGAL_RESTRICTION_STATUSES],[401,402,403,407,451]);
 for(const status of LEGAL_RESTRICTION_STATUSES){
  const reader=async()=>assert.fail('reader must not be called');
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>{throw http(status);},reader}),restricted(status));
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>{throw Object.assign(Error('x'),{code:'DIRECT_READ_FAILED',http_status:status});},reader}),restricted(status));
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>{throw Object.assign(Error('x'),{code:'DIRECT_READ_FAILED',cause:{status}});},reader}),restricted(status));
  // A page object carrying the status, including a low-quality one that would trigger the degraded path.
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>({url:'https://example.com/a',content:article,status}),reader}),restricted(status));
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>({url:'https://example.com/a',content:shell,http_status:status}),reader}),restricted(status));
  await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>({url:'https://example.com/a',content:'',status}),reader}),restricted(status));
 }
 const ok=await run({url:'https://example.com/a'},{direct:async()=>({url:'https://example.com/a',content:article,status:200}),reader:async()=>assert.fail('unused')});
 assert.equal(ok.extraction,'direct');
});
test('restricted statuses never reach Reader on the PDF path',async()=>{
 for(const status of LEGAL_RESTRICTION_STATUSES){
  const reader=async()=>assert.fail('reader must not be called');
  // .pdf URL
  await assert.rejects(run({url:'https://example.com/r.pdf'},{pdf:async()=>{throw http(status);},reader}),restricted(status));
  await assert.rejects(run({url:'https://example.com/r.pdf'},{pdf:async()=>{throw Object.assign(Error('x'),{code:'PDF_FAIL',cause:{status}});},reader}),restricted(status));
  // direct returned PDF content, then the PDF fetch is refused
  const direct=async()=>({url:'https://example.com/doc',content_type:'application/pdf',content:'%PDF'});
  await assert.rejects(run({url:'https://example.com/doc'},{direct,pdf:async()=>{throw http(status);},reader}),restricted(status));
 }
 // Unrestricted PDF failures keep the existing Reader fallback.
 const r=await run({url:'https://example.com/r.pdf'},{pdf:async()=>{throw http(503);},reader:async()=>({url:'https://example.com/r.pdf',content:article})});
 assert.equal(r.extraction,'jina_reader');
});
test('a restricted status skips the reader in the degraded and reader-failure paths too',async()=>{
 let calls=0;
 const reader=async()=>{calls++;throw Object.assign(Error('x'),{code:'JINA_UNAVAILABLE'});};
 await assert.rejects(run({url:'https://example.com/a'},{direct:async()=>({url:'https://example.com/a',content:'Storage menu.',status:403}),reader}),restricted(403));
 assert.equal(calls,0);
});

// 2. Intermediary unwrapping never throws and preserves encoded query/fragment
test('r.jina.ai unwrapping tolerates malformed percent sequences',()=>{
 assert.doesNotThrow(()=>originCandidates('https://r.jina.ai/https://example.com/%E0%A4%A'));
 assert.equal(originCandidates('https://r.jina.ai/https://example.com/%E0%A4%A')[0].url,'https://example.com/%E0%A4%A');
 assert.deepEqual(originCandidates('https://r.jina.ai/https%3A%2F%2Fexample.com%2F%E0%A4%A'),[]);
 assert.equal(independenceUnit('https://r.jina.ai/https://example.com/%E0%A4%A'),'example.com');
});
test('wrapped origin query and fragment stay verbatim; only a wholly encoded URL is decoded',()=>{
 assert.equal(originCandidates('https://r.jina.ai/https://example.com/a?x=1%26y%3D2%23z#sec')[0].url,'https://example.com/a?x=1%26y%3D2%23z#sec');
 assert.equal(originCandidates('https://r.jina.ai/https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%23f')[0].url,'https://example.com/a?x=1#f');
 assert.equal(originCandidates('https://web.archive.org/web/2024/https://example.com/a?q=%26#frag')[0].url,'https://example.com/a?q=%26#frag');
 assert.equal(originCandidates('https://archive.today/20240101000000/https://example.com/a?b=%3D#f')[0].url,'https://example.com/a?b=%3D#f');
 assert.equal(originCandidates('https://example-com.cdn.ampproject.org/c/s/example.com/a?x=%26#h')[0].url,'https://example.com/a?x=%26#h');
 assert.equal(originCandidates('https://webcache.googleusercontent.com/search?q=cache:https://example.com/a%3Fx%3D1%23h')[0].url,'https://example.com/a?x=1#h');
 assert.equal(originCandidates('https://webcache.googleusercontent.com/search?q=cache:abc123:example.com/a')[0].url,'https://example.com/a');
 assert.equal(originCandidates('https://www-example-com.translate.goog/p?a=1&_x_tr_sl=en#s')[0].url,'https://www.example.com/p?a=1#s');
 // The outer identity URL still drops its own fragment.
 assert.equal(sourceIdentity('https://example.com/a#frag').url,'https://example.com/a');
 assert.equal(sourceIdentity('https://r.jina.ai/https://example.com/a#frag').origin_candidates[0].url,'https://example.com/a#frag');
});
test('source identity helpers never throw on arbitrary strings',()=>{
 const inputs=['','%','%E0%A4%A','https://','http://[::1','https://r.jina.ai/','https://r.jina.ai/%','https://r.jina.ai/https%3A%E0%A4%A','https://r.jina.ai/https%3A%2F%2F%ZZ',
  'https://web.archive.org/web/1/','https://web.archive.org/web/1/%','https://archive.today/newest/%E0%A4%A','https://webcache.googleusercontent.com/search?q=cache:%E0%A4%A','https://webcache.googleusercontent.com/search?q=%',
  'https://x.cdn.ampproject.org/c/s/','https://-.translate.goog/%','https://a.translate.goog/\u0000','\ud800','javascript:alert(1)','https://user:pw@r.jina.ai/https://example.com','https://r.jina.ai/ftp://example.com','null','\n'];
 for(const input of inputs){
  assert.doesNotThrow(()=>{originCandidates(input);sourceIdentity(input);independenceUnit(input);sameSite(input,input);},JSON.stringify(input));
 }
});

// 3. Absence is inconclusive unless completeness is verified
test('a direct HTML JavaScript shell never yields a conclusive absence',async()=>{
 const direct=async()=>({url:'https://example.com/app',content:shell});
 const r=await run({url:'https://example.com/app',quote:'Storage latency is 18 ms'},{direct,reader:async()=>({url:'https://example.com/app',content:'Unrelated menu text.'})});
 assert.equal(r.extraction,'direct');assert.equal(r.extraction_provenance.selection,'direct_text_after_reader_not_better');
 assert.equal(r.truncation.quote_absence_conclusive,false);assert.equal(r.absence_conclusive,false);
 assert.equal(r.quote_status,'not_found_in_unverified_extraction');assert.equal(r.quote_excerpt_status,'not_found_in_unverified_extraction');
});
test('a JavaScript shell kept after Reader failure does not read as conclusive absence',async()=>{
 const direct=async()=>({url:'https://example.com/app',content:shell});
 const r=await run({url:'https://example.com/app',quote:'Storage latency is 18 ms'},{direct,reader:async()=>{throw Object.assign(Error('x'),{code:'JINA_UNAVAILABLE'});}});
 assert.equal(r.extraction_provenance.selection,'direct_text_after_reader_failed');
 assert.equal(r.truncation.quote_absence_conclusive,false);assert.equal(r.quote_status,'not_found_in_unverified_extraction');
});
test('reader output, short direct text and PDFs with unreadable pages are not conclusive',async()=>{
 const viaReader=await run({url:'https://example.com/app',quote:'absent quotation'},{direct:async()=>({url:'https://example.com/app',content:shell}),reader:async()=>({url:'https://example.com/app',content:article})});
 assert.equal(viaReader.extraction,'jina_reader');assert.equal(viaReader.quote_status,'not_found_in_unverified_extraction');assert.equal(viaReader.absence_conclusive,false);
 const short=await run({url:'https://example.com/s',quote:'absent quotation'},{direct:async()=>({url:'https://example.com/s',content:'Storage latency: 18 ms.'})});
 assert.equal(short.extraction,'direct');assert.equal(short.truncation.quote_absence_conclusive,false);assert.equal(short.quote_status,'not_found_in_unverified_extraction');
 const pdf={url:'https://example.com/r.pdf',content:article,page_map:[{page:1,start:0,end:article.length}],document_pages:2,mapped_pages:1,unreadable_pages:[2],truncated:true,source_truncated:true};
 const unreadable=await run({url:'https://example.com/r.pdf',quote:'absent quotation'},{pdf:async()=>pdf});
 assert.equal(unreadable.truncation.quote_absence_conclusive,false);assert.notEqual(unreadable.quote_status,'not_found_in_extracted_text');
 const readable=await run({url:'https://example.com/r.pdf',quote:'absent quotation'},{pdf:async()=>({...pdf,unreadable_pages:[],truncated:false,source_truncated:false})});
 assert.equal(readable.truncation.quote_absence_conclusive,false);assert.equal(readable.quote_status,'not_found_in_unverified_extraction');
});
test('full direct text is not conclusive and truncation keeps its status',async()=>{
 const full=await run({url:'https://example.com/d',quote:'absent quotation'},{direct:async()=>({url:'https://example.com/d',content:article})});
 assert.equal(full.truncation.quote_absence_conclusive,false);assert.equal(full.absence_conclusive,false);assert.equal(full.quote_status,'not_found_in_unverified_extraction');
 const cut=await run({url:'https://example.com/d',quote:'absent quotation'},{direct:async()=>({url:'https://example.com/d',content:article,truncated:true})});
 assert.equal(cut.quote_status,'not_found_in_truncated_extraction');assert.equal(cut.truncation.quote_absence_conclusive,false);
});
test('verifyClaims requires explicit verified completeness to establish absence',()=>{
 const base={url:'https://one.example/a',content:'In 2025, Acme revenue was 100 USD.'};
 const c={subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:base.url,quote:'Missing quotation 100.'};
 const reject=r=>verifyClaims([r],[c]).rejected[0];
 assert.equal(reject(base).absence_not_established,true);
 assert.equal(reject({...base,absence_conclusive:true}).absence_not_established,undefined);
 assert.equal(reject({...base,truncation:{quote_absence_conclusive:true}}).absence_not_established,undefined);
 const cut=reject({...base,source_truncated:true,absence_conclusive:true});
 assert.equal(cut.absence_not_established,true);assert.equal(cut.source_excerpt_truncated,true);
 assert.equal(reject({...base,truncation:{quote_absence_conclusive:false}}).absence_not_established,true);
});

// 4. Exact quote preserved over a better-scoring Reader
test('an exact quote in degraded direct text is preserved and Reader is not called',async()=>{
 const text='Menu. Latency is 18 ms.';
 let calls=0;
 const r=await run({url:'https://example.com/s',quote:'latency is 18 ms'},{direct:async()=>({url:'https://example.com/s',content:text}),
  reader:async()=>{calls++;return {url:'https://example.com/s',content:article};}});
 assert.equal(calls,0);assert.equal(r.extraction,'direct');assert.equal(r.extraction_provenance.selection,'direct_text_exact_quote_preserved');
 assert.equal(r.quote_status,'present_in_extracted_text');assert.equal(r.extraction_provenance.content_origin,'origin_response');
 // Typographic variants use the shared quotation normalization.
 const curly=await run({url:'https://example.com/s',quote:'It’s “fine”'},{direct:async()=>({url:'https://example.com/s',content:'Menu. It\'s "fine".'}),reader:async()=>assert.fail('unused')});
 assert.equal(curly.extraction_provenance.selection,'direct_text_exact_quote_preserved');
 // Without the quote in direct text the Reader is still tried.
 const other=await run({url:'https://example.com/s',quote:'absent quotation'},{direct:async()=>({url:'https://example.com/s',content:text}),reader:async()=>({url:'https://example.com/s',content:article})});
 assert.equal(other.extraction,'jina_reader');
});

// 5. Sufficient reader beats degraded direct
test('a sufficient Reader is selected over insufficient direct text even with fewer matched terms',async()=>{
 const direct=async()=>({url:'https://example.com/s',content:'Storage latency.'.repeat(3)+' enable JavaScript to continue'});
 const sufficient=async()=>({url:'https://example.com/s',content:'Cluster throughput is measured in operations. '.repeat(8)+' latency'});
 const r=await run({url:'https://example.com/s'},{direct,reader:sufficient});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.extraction_provenance.selection,'reader_after_low_quality_direct');
 // Not applicable when Reader output is an access challenge.
 const blocked=await run({url:'https://example.com/s'},{direct,reader:async()=>({url:'https://example.com/s',content:'Just a moment... verify you are human. '.repeat(10)})});
 assert.equal(blocked.extraction,'direct');
 // Tie-breaking remains when both are insufficient.
 const worse=await run({url:'https://example.com/s'},{direct:async()=>({url:'https://example.com/s',content:'Storage menu.'}),reader:async()=>({url:'https://example.com/s',content:'Unrelated menu text.'})});
 assert.equal(worse.extraction_provenance.selection,'direct_text_after_reader_not_better');
});

// 6. Curly apostrophes
test('typographic apostrophes match French temporal cues without altering quotes',()=>{
 for(const ap of ['’','‘','ʼ']){
  assert.ok(temporalContext(`Le chiffre d${ap}affaires de l${ap}année dernière est 100.`).flags.includes('relative_time_cue'),'année'+ap.codePointAt(0));
  assert.ok(temporalContext(`Le chiffre est de 100 jusqu${ap}à présent.`).flags.includes('relative_time_cue'));
  assert.ok(temporalContext(`Le chiffre est de 100 l${ap}an dernier.`).flags.includes('relative_time_cue'));
  assert.deepEqual(temporalContext(`Le chiffre est de 100 aujourd${ap}hui.`).relative_cues,['aujourd\'hui']);
 }
 const quote='Le chiffre d’affaires de l’année dernière est 100.';
 const f=assertionFeatures(quote,'100');
 assert.equal(f.plain_assertion,false);assert.ok(f.flags.includes('relative_time_cue'));
 const claim={subject:'chiffre d’affaires',metric:'chiffre',value:'100',source_url:'https://one.example/a',quote};
 const r=verifyClaims([{url:claim.source_url,content:quote}],[claim]);
 assert.equal(r.claims[0].values[0].evidence[0].quote,quote);
});

// 7. Relative shift precedence
test('a period-shifting cue outranks a matching explicit year',()=>{
 const t=temporalContext('Revenue in 2023 rose 5% compared with last year.',{time:'2023'});
 assert.notEqual(t.resolution,'explicit_claim_time');assert.equal(t.resolution,'relative_shift_with_explicit_year');
 assert.ok(t.flags.includes('relative_time_cue'));assert.deepEqual(t.relative_cues,['last year']);
 const f=assertionFeatures('Last year, 2023 revenue was 100 USD.','100','2023');
 assert.equal(f.plain_assertion,false);assert.equal(f.temporal.resolution,'relative_shift_with_explicit_year');
 for(const text of ['Revenue in 2023 was 100, up on l\'an dernier.','الإيرادات في 2023 كانت 100 مقارنة مع العام الماضي','Revenue for 2023 is 100, next quarter 120.','Revenue in 2023 year to date is 100.']){
  const x=temporalContext(text,{time:'2023'});assert.equal(x.resolution,'relative_shift_with_explicit_year',text);assert.ok(x.flags.includes('relative_time_cue'),text);
 }
 assert.equal(temporalContext('Revenue last year was 100.',{time:'2023'}).resolution,'relative_unresolved');
 // Present-tense cues keep their anchored behavior.
 const present=temporalContext('In 2025, Acme revenue was 100, reported today.',{time:'2025'});
 assert.equal(present.resolution,'explicit_claim_time');assert.deepEqual(present.flags,[]);
});

// 8. Registrable domains vs independence units
test('distinct registrable domains are separate from independence units',()=>{
 const row=(url)=>({url,content:'In 2025, Acme revenue was 100 USD.',providers:['jina']});
 const claim=r=>({subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:r.url,quote:r.content});
 const a=row('https://example.com/a'),b=row('https://web.archive.org/web/2025/https://example.com/a');
 const v=verifyClaims([a,b],[claim(a),claim(b)]).claims[0].values[0];
 assert.equal(v.distinct_independence_units,1);assert.equal(v.distinct_registrable_domains,2);assert.equal(v.independent_source_count_heuristic,1);
 const c=row('https://news.example.com/c'),d=row('https://blog.example.com/d');
 const w=verifyClaims([c,d],[claim(c),claim(d)]).claims[0].values[0];
 assert.equal(w.distinct_registrable_domains,1);assert.equal(w.distinct_independence_units,1);assert.equal(w.distinct_hostnames,2);
 // Hosts without a registrable domain fall back to the hostname.
 const e=row('http://10.0.0.1/e'),f=row('http://10.0.0.2/f');
 assert.equal(verifyClaims([e,f],[claim(e),claim(f)]).claims[0].values[0].distinct_registrable_domains,2);
});

// 9. excerpt_truncated honours source_truncated
test('evidence entries report excerpt_truncated when the source was truncated',()=>{
 const r={url:'https://one.example/a',content:'In 2025, Acme revenue was 100 USD.',source_truncated:true};
 const claim={subject:'Acme',metric:'revenue',value:'100',unit:'USD',time:'2025',source_url:r.url,quote:r.content};
 assert.equal(verifyClaims([r],[claim]).claims[0].values[0].evidence[0].excerpt_truncated,true);
 assert.equal(verifyClaims([{...r,source_truncated:false}],[claim]).claims[0].values[0].evidence[0].excerpt_truncated,undefined);
});
