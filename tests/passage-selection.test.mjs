import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPassages,verifyPassages,LEGACY_SELECTION,PASSAGE_SELECTION,foldPlural} from '../src/research/passages.js';
import {searchAndVerify} from '../src/research/orchestrate.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

const filler=n=>'filler '.repeat(n).trim();
const ranges=r=>r.passages.map(p=>[p.start,p.end,p.matched_terms]);
// One setting on top of the legacy settings, whatever the default is.
const only=setting=>({selection:{...LEGACY_SELECTION,...setting}}),legacy={selection:LEGACY_SELECTION};
const SIX='alpha bravo charlie delta echo foxtrot';
// Two windows far apart, each with 2 of the 6 query terms (threshold 3).
const twoShort='Alpha and bravo appear here. '+filler(200)+'. Charlie and delta appear here. '+filler(200)+'.';

test('passage selection: the default is PASSAGE_SELECTION and LEGACY_SELECTION keeps the grid windows',()=>{
 assert.deepEqual(Object.keys(PASSAGE_SELECTION),Object.keys(LEGACY_SELECTION));
 assert.ok(Object.isFrozen(LEGACY_SELECTION)&&Object.isFrozen(PASSAGE_SELECTION));
 const content='Storage latency first. '+filler(150)+'. The benchmark measured storage latency under load. '+filler(150)+'.';
 for(const options of [{},{quote:'the benchmark measured storage latency'},{quote:'absent quotation'},{max_passages:1}])
  assert.deepEqual(selectPassages(content,'storage benchmark latency',{...options,selection:PASSAGE_SELECTION}),selectPassages(content,'storage benchmark latency',options));
 // Fixed 900-character windows every 600 characters, ranked by count then position.
 assert.deepEqual(ranges(selectPassages(content,'storage benchmark latency',legacy)),[[600,1500,3],[0,900,2]]);
 const quoted=selectPassages(content,'storage benchmark latency',{...legacy,quote:'the benchmark measured storage latency'});
 assert.deepEqual(quoted.passages.map(p=>[p.start,p.end,p.matched_terms,p.quote_match]),[[974,1212,3,true],[0,900,2,false]]);
});

test('passage selection: an unknown setting or value throws',()=>{
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:{windows:'paragraph'}}),/Unknown passage selection setting windows=paragraph/);
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:{colour:'blue'}}),/Unknown passage selection setting colour/);
 assert.throws(()=>selectPassages('storage latency','storage latency',{selection:null}),TypeError);
});

test('passage selection: terms content leaves function words out of the query terms',()=>{
 const content='Vitamin supplements are required by growing bones.';
 const base=selectPassages(content,'vitamin is required by bones',legacy);
 const k1=selectPassages(content,'vitamin is required by bones',only({terms:'content'}));
 assert.equal(base.query_term_count,5);assert.equal(k1.query_term_count,3);
 assert.equal(k1.minimum_matching_terms,2);assert.equal(k1.passages[0].matched_terms,3);
 // A query of function words only keeps its terms.
 assert.equal(selectPassages('it is by them','it is by them',only({terms:'content'})).query_term_count,4);
});

test('passage selection: plural folding matches therapies with therapy and still matches Kubernetes',()=>{
 assert.equal(selectPassages('Therapy reduced pain.','therapies pain',legacy).passages.length,0);
 const folded=selectPassages('Therapy reduced pain.','therapies pain',only({folding:'plural'}));
 assert.equal(folded.passages.length,1);assert.equal(folded.passages[0].matched_terms,2);
 assert.equal(foldPlural('kubernetes'),'kubernete');
 assert.equal(selectPassages('Kubernetes clusters scale out.','Kubernetes cluster',only({folding:'plural'})).passages[0].matched_terms,2);
 // Duplicates after folding count once.
 assert.equal(selectPassages('Cells divide.','cells cell divide',only({folding:'plural'})).query_term_count,2);
});

test('passage selection: page_idf ranks a rare-term window above an earlier common-term window with the same count',()=>{
 const content=['Common alpha here. '+filler(160)+'.',...Array.from({length:4},()=>'Common words. '+filler(130)+'.'),'Alpha bravo here. '+filler(100)+'.'].join(' ');
 const at=content.indexOf('Alpha bravo');
 const base=selectPassages(content,'common alpha bravo',legacy),idf=selectPassages(content,'common alpha bravo',only({weighting:'page_idf'}));
 assert.equal(base.passages[0].start,0);
 const top=idf.passages[0];
 assert.ok(top.start<=at&&top.end>=at+'Alpha bravo'.length);
 // Ranking changes; the threshold and matched_terms stay counts.
 assert.equal(top.matched_terms,2);assert.equal(idf.minimum_matching_terms,base.minimum_matching_terms);
 assert.deepEqual(idf.passages.map(p=>p.start).sort((a,b)=>a-b),base.passages.map(p=>p.start).sort((a,b)=>a-b));
});

test('passage selection: sentence windows return an evidence sentence that straddles offset 900 whole',()=>{
 const sentences='Some filler sentence goes here. '.repeat(27),evidence='Alpha bravo begins this evidence sentence and runs past the boundary at nine hundred.';
 const content=sentences+evidence+' '+sentences,at=content.indexOf(evidence);
 assert.ok(at<900&&at+evidence.length>900);
 const base=selectPassages(content,'alpha bravo',legacy);
 assert.deepEqual(base.passages[0].start,0);assert.ok(base.passages[0].end<at+evidence.length);
 const top=selectPassages(content,'alpha bravo',only({windows:'sentence'})).passages[0];
 assert.ok(top.start<=at&&top.end>=at+evidence.length);assert.ok(top.end-top.start<=900);
 assert.equal(content.slice(top.start-2,top.start),'. ');assert.equal(content[top.end-1],'.');
 assert.equal(top.untrusted_excerpt,content.slice(top.start,top.end));
 // Unpunctuated text keeps the grid starts.
 const flat='storage latency '.repeat(150);
 assert.deepEqual(selectPassages(flat,'storage latency',only({windows:'sentence'})).passages.map(p=>p.start),[0,600,1200]);
});

test('passage selection: the relaxed fallback marks windows one term short and never weaker ones',()=>{
 const relaxed=only({fallback:'relaxed'}).selection;
 assert.equal(selectPassages(twoShort,SIX,legacy).passages.length,0);
 const r=selectPassages(twoShort,SIX,{selection:relaxed});
 assert.equal(r.minimum_matching_terms,3);assert.ok(r.passages.length>=2);
 for(const p of r.passages){assert.equal(p.fallback_match,true);assert.ok(p.matched_terms<r.minimum_matching_terms);assert.equal(p.matched_terms,2);}
 // The bar max(2, min - 1) equals the threshold here, so a single-term window is never returned.
 assert.equal(selectPassages('storage is common.','storage benchmark latency',{selection:relaxed}).passages.length,0);
 // A window reaching the threshold, or a found quote, leaves the fallback unused.
 const threshold=selectPassages('Alpha bravo charlie here. '+filler(200)+'. Alpha bravo again.',SIX,{selection:relaxed});
 assert.equal(threshold.passages.length,1);assert.ok(threshold.passages.every(p=>!('fallback_match' in p)&&p.matched_terms>=3));
 const quoted=selectPassages(twoShort,SIX,{quote:'charlie and delta appear here',selection:relaxed});
 assert.equal(quoted.quote_status,'present_in_extracted_text');assert.equal(quoted.passages[0].quote_match,true);
 assert.ok(quoted.passages.every(p=>p.quote_match&&!('fallback_match' in p)));
});

test('verify_passages never sends fallback-only passages for semantic ranking',async()=>{
 const r=await verifyPassages({}, {url:'https://example.com/doc',query:SIX,semantic_rerank:true},{
  direct:async()=>({url:'https://example.com/doc',content:twoShort}),selection:{...LEGACY_SELECTION,fallback:'relaxed'},
  rerank:async()=>assert.fail('must not rank fallback passages')});
 assert.ok(r.passages.length>=2);assert.ok(r.passages.every(p=>p.fallback_match));
 assert.equal(r.semantic_rerank.applied,false);
});

test('verify_passages on a PDF: a quote found in one page run rules out fallback passages from another',async()=>{
 // Page 1 holds the quote spread over more than the excerpt limit; page 3 has only windows one term short.
 const words=Array.from({length:20},(_,i)=>'word'+String.fromCharCode(97+i)),quote=words.join(' '),first=words.join(' '.repeat(200)),content=first+'\n'+twoShort;
 const url='https://example.com/report.pdf',page={url,content,page_map:[{page:1,start:0,end:first.length+1},{page:3,start:first.length+1,end:content.length}],document_pages:3,mapped_pages:2,unreadable_pages:[2],document_sha256:'0'.repeat(64),layout_flags:[],layout_uncertain_pages:[]};
 const pdf=async()=>page,reader=async()=>assert.fail('Reader not needed');
 const single=selectPassages(content,SIX,{quote});
 assert.equal(single.quote_excerpt_status,'exceeds_excerpt_limit');assert.equal(single.passages.length,0);
 const quoted=await verifyPassages({}, {url,query:SIX,quote},{pdf,reader});
 assert.equal(quoted.quote_status,'present_in_extracted_text');assert.equal(quoted.quote_excerpt_status,'exceeds_excerpt_limit');
 assert.deepEqual(quoted.passages,[]);
 // Without the quote the same PDF returns the marked fallback passages of page 3.
 const plain=await verifyPassages({}, {url,query:SIX},{pdf,reader});
 assert.ok(plain.passages.length>=2&&plain.passages.every(p=>p.fallback_match===true&&p.page_start===3));
});

test('verify_passages on a PDF: threshold passages of one page run leave out fallback passages of another',async()=>{
 // Page 1 has a window with 3 of the 6 terms (the threshold); page 3 has only windows one term short.
 const first='Alpha bravo charlie appear on page one. '+filler(20)+'.',content=first+'\n'+twoShort;
 const url='https://example.com/mixed.pdf',page={url,content,page_map:[{page:1,start:0,end:first.length+1},{page:3,start:first.length+1,end:content.length}],document_pages:3,mapped_pages:2,unreadable_pages:[2],document_sha256:'0'.repeat(64),layout_flags:[],layout_uncertain_pages:[]};
 assert.ok(selectPassages(twoShort,SIX).passages.every(p=>p.fallback_match===true));
 const r=await verifyPassages({}, {url,query:SIX},{pdf:async()=>page,reader:async()=>assert.fail('Reader not needed')});
 assert.equal(r.extraction,'pdf_text_layer');assert.ok(r.passages.length>=1);
 assert.ok(r.passages.every(p=>!('fallback_match' in p)&&p.matched_terms>=r.minimum_matching_terms&&p.page_start===1));
 assert.ok(TOOL_OUTPUT_SCHEMAS.verify_passages.safeParse(r).success);
});

test('passage selection default: unpunctuated text gets the overlapping grid windows and terms across offset 600',()=>{
 const flat='storage latency '.repeat(150);
 assert.deepEqual(ranges(selectPassages(flat,'storage latency')),[[0,900,2],[600,1500,2],[1200,2100,2]]);
 assert.deepEqual(ranges(selectPassages(flat,'storage latency')),ranges(selectPassages(flat,'storage latency',legacy)));
 // 4 of 8 query terms (the threshold) at offsets 582-606; charlie runs across offset 600.
 const text='lorem '.repeat(97)+'alpha bravo charlie delta '+'lorem '.repeat(200),query='alpha bravo charlie delta echo foxtrot golf hotel';
 assert.equal(text.slice(594,601),'charlie');
 const r=selectPassages(text,query);
 assert.equal(r.minimum_matching_terms,4);
 assert.deepEqual(ranges(r).slice(0,1),[[0,900,4]]);assert.ok(!('fallback_match' in r.passages[0]));
 assert.deepEqual(ranges(r),ranges(selectPassages(text,query,legacy)));
});

test('passage selection default: sentence-aligned windows and a marked relaxed fallback',async()=>{
 assert.deepEqual(PASSAGE_SELECTION,{terms:'base',folding:'none',weighting:'count',windows:'sentence',fallback:'relaxed'});
 const sentences='Some filler sentence goes here. '.repeat(27),evidence='Alpha bravo begins this evidence sentence and runs past the boundary at nine hundred.';
 const content=sentences+evidence+' '+sentences,at=content.indexOf(evidence);
 const top=selectPassages(content,'alpha bravo').passages[0];
 assert.ok(top.start<=at&&top.end>=at+evidence.length&&top.end-top.start<=900);
 const r=selectPassages(twoShort,SIX);
 assert.ok(r.passages.length&&r.passages.every(p=>p.fallback_match===true&&p.matched_terms===r.minimum_matching_terms-1));
 assert.equal(selectPassages('storage is common.','storage benchmark latency').passages.length,0);
 const v=await verifyPassages({}, {url:'https://example.com/doc',query:SIX},{direct:async()=>({url:'https://example.com/doc',content:twoShort})});
 assert.ok(v.passages.every(p=>p.fallback_match===true));
 assert.ok(TOOL_OUTPUT_SCHEMAS.verify_passages.safeParse(v).success);
});

test('search_and_verify: fallback-only passages give the same claim verification as no passages',async()=>{
 const excerpt='Cloudflare Workers Free plan CPU limit is 10 ms per request.';
 const run=passages=>searchAndVerify({},{queries:['cloudflare free cpu limit'],verify_top:1,verify_claims:true,claims:[{subject:'Cloudflare Workers Free plan',metric:'CPU limit',value:10,source_url:'https://developers.cloudflare.com/workers/limits',quote:excerpt}]},{
  search:async()=>({queries:['cloudflare free cpu limit'],routing:{category:'technical',providers:['tavily'],reason:'configured_broad_indexes'},providers:[{provider:'tavily',query:'cloudflare free cpu limit'}],errors:[],partial:false,
   results:[{url:'https://developers.cloudflare.com/workers/limits',title:'Limits',content:'Limits page.',independence_unit:'cloudflare.com',queries:['cloudflare free cpu limit']}]}),
  verify:async(_env,a)=>({url:a.url,title:'Limits',extraction:'direct',source_flags:[],minimum_matching_terms:3,passages}),
 });
 const passage={start:0,end:excerpt.length,matched_terms:2,quote_match:false,flags:[],quarantined:false,untrusted_excerpt:excerpt};
 const none=await run([]),fallback=await run([{...passage,fallback_match:true}]),strict=await run([{...passage,matched_terms:3}]);
 assert.ok(TOOL_OUTPUT_SCHEMAS.search_and_verify.safeParse(fallback).success);
 assert.deepEqual(fallback.claim_verification,none.claim_verification);
 assert.notDeepEqual(strict.claim_verification,none.claim_verification);
});

// segmentHitsOf tokenizes all sentence segments in one pass, joined with U+0000, and
// credits each hit to its segment by counting the delimiters. Each returned window's
// matched_terms must equal the query terms that its own text contains, also on text
// where joining could change tokens (final sigma, a combining mark starting a segment,
// CJK and Arabic) and on text that already contains U+0000 (read segment by segment).
test('passage selection: one-pass segment tokenization gives each window the terms of its own text',async()=>{
 const {evidenceTokens,queryTerms}=await import('../src/research/passages.js');
 const segments=['ΟΔΟΣ ΣΟΦΟΣ.','\u0301accent marks start here.','东京大学的研究成果。','مدينة الرياض عاصمة.','Storage latency rose.','Benchmark results differ.','Το σύστημα ΟΔΟΣ.'];
 const query='οδος σοφος accent 东京 研究 الرياض عاصمة storage latency benchmark σύστημα';
 const q=queryTerms(query);
 for(const text of [Array(6).fill(segments.join('\n')).join('\n'+filler(150)+'.\n'),Array(6).fill(segments.join('\n')+'\u0000').join('\n'+filler(150)+'.\n')]){
  const r=selectPassages(text,query,{max_passages:40,selection:PASSAGE_SELECTION});
  assert.ok(r.passages.length>=3,'several windows returned');
  for(const p of r.passages){
   const own=new Set(evidenceTokens(text.slice(p.start,p.end)));
   assert.equal(p.matched_terms,q.filter(t=>own.has(t)).length,JSON.stringify([p.start,p.end,text.includes('\u0000')]));
  }
 }
});

// Review of PR #92: a window that starts on an ordinary sentence and holds both pieces of a
// cut long run must count a query term that the cut splits, as the window's text contains it.
test('passage selection: a query term split by a 600-character cut is matched in a window holding both pieces',()=>{
 let content='Alpha bravo. ';
 while(content.length<597)content+='lorem ';
 content=content.slice(0,596)+' storage '+'ipsum '.repeat(30).trim()+'. Then more.';
 assert.ok(content.slice(590,610).includes('storage')&&content.indexOf('storage')<600&&content.indexOf('storage')+7>600);
 const r=selectPassages(content,'alpha bravo charlie delta echo storage',{selection:PASSAGE_SELECTION});
 assert.equal(r.minimum_matching_terms,3);
 const first=r.passages[0];
 assert.ok(first&&first.start===0&&first.matched_terms===3&&!first.fallback_match,JSON.stringify(r.passages.map(p=>[p.start,p.end,p.matched_terms,p.fallback_match])));
});

// Review of PR #92: a long punctuation run with no whitespace after it must be scanned once.
test('passage selection: a long punctuation run without whitespace stays linear',()=>{
 const time=n=>{const text='alpha bravo '+'.'.repeat(n)+'x',t=process.hrtime.bigint();selectPassages(text,'alpha bravo',{selection:PASSAGE_SELECTION});return Number(process.hrtime.bigint()-t)/1e6;};
 time(1000);
 const ms=time(49000);
 assert.ok(ms<250,'49,000 periods took '+ms.toFixed(0)+' ms');
 // Sentence ends are unchanged: a run counts only when whitespace (or a CJK stop or newline) ends it.
 const r=selectPassages('One two.Three four.) Five six... seven','one two three four five six seven',{max_passages:5,selection:PASSAGE_SELECTION});
 assert.ok(r.passages.length>=1);
});
