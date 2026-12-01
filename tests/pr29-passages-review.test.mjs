import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPassages,queryTerms,verifyPassages} from '../src/research/passages.js';
const n=s=>String(s).normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
test('decomposed accent and contextual Greek lowercase quotations get a source-anchored passage',()=>{
 for(const [source,quote] of [
  ['cafe\u0301 prix re\u0301duit','CAFÉ PRIX RÉDUIT'],
  ['ΟΣ τελικός','ος τελικός'],
  ['\uFFB1\uFFC2 rapport','마 rapport']
 ]){
  const content='unrelated introduction. '.repeat(50)+source+' unrelated closing. '.repeat(30);
  const r=selectPassages(content,'unmatched query terms',{quote,max_passages:1});
  assert.equal(r.quote_status,'present_in_extracted_text');
  assert.equal(r.passages.length,1);
  assert.equal(r.passages[0].quote_match,true);
  assert.ok(n(r.passages[0].untrusted_excerpt).includes(n(quote)));
  assert.equal(content.slice(r.passages[0].start,r.passages[0].end),r.passages[0].untrusted_excerpt);
 }
});
test('a long quotation crossing fixed windows is returned whole with a hard 3000-character excerpt bound',()=>{
 const quote=('source quotation detail '.repeat(115)).trim();
 assert.ok(quote.length>2600&&quote.length<3000);
 const content='unrelated prefix '.repeat(45)+quote+' unrelated suffix '.repeat(30);
 const r=selectPassages(content,'unmatched query terms',{quote,max_passages:1});
 assert.equal(r.quote_status,'present_in_extracted_text');
 assert.equal(r.passages.length,1);assert.equal(r.passages[0].quote_match,true);
 assert.ok(r.passages[0].untrusted_excerpt.includes(quote));
 assert.ok(r.passages[0].untrusted_excerpt.length<=3000);
 assert.equal(r.quote_excerpt_status,'complete_in_returned_passage');
});
test('quotation presence beyond excerpt capacity reports the limitation instead of implying an anchored quote',()=>{
 const quote='long quotation content '.repeat(170);
 const r=selectPassages(quote,'unmatched query terms',{quote,max_passages:1});
 assert.equal(r.quote_status,'present_in_extracted_text');
 assert.equal(r.quote_excerpt_status,'exceeds_excerpt_limit');
 assert.equal(r.passages.some(p=>p.quote_match),false);
});
test('single CJK query terms match inside source runs while long query scoring stays bigram-based',()=>{
 const one=selectPassages('国内米価格の調査結果です。','米',{max_passages:1});
 assert.equal(one.passages.length,1);assert.equal(one.passages[0].matched_terms,1);
 const mixed=selectPassages('国内米の価格について調査しました。','米 価格',{max_passages:1});
 assert.equal(mixed.passages.length,1);assert.equal(mixed.passages[0].matched_terms,2);
 assert.deepEqual(queryTerms('米価格'),['米価','価格']);
 const unrelated=selectPassages('米 値段 価 格 研 究 方 法 比 較','米価格研究方法比較',{max_passages:1});
 assert.equal(unrelated.passages.length,0);
});
test('normalization mapping is bounded for compatibility-expansion-heavy source text',()=>{
 const content='\uFDFA'.repeat(20000)+' café quotation';
 const r=selectPassages(content,'unmatched query terms',{quote:'café quotation',max_passages:1});
 assert.equal(r.quote_status,'present_in_extracted_text');
 assert.ok(r.passages.every(p=>p.untrusted_excerpt.length<=3000));
 assert.ok(['complete_in_returned_passage','normalization_map_limit'].includes(r.quote_excerpt_status));
});

test('oversized first quote does not hide a later bounded occurrence',()=>{
 const quote=('source quotation detail '.repeat(55)).trim();
 const first=quote.replaceAll(' ',' '.repeat(12));
 const content=first+' filler '.repeat(400)+quote+' end';
 const r=selectPassages(content,'unmatched query terms',{quote,max_passages:1});
 assert.equal(r.quote_status,'present_in_extracted_text');
 assert.equal(r.quote_excerpt_status,'complete_in_returned_passage');
 assert.ok(r.passages[0].untrusted_excerpt.includes(quote));
 assert.ok(r.passages[0].start>=first.length);
});

test('long quote preserves returned excerpt and offsets while rerank documents stay bounded',async()=>{
 const quote='source quotation detail '.repeat(100).trim();
 const content='independent storage latency evidence. '.repeat(70)+quote+' storage latency observations. '.repeat(70);
 let calls=0;
 const r=await verifyPassages({}, {url:'https://example.com/report',query:'storage latency',quote,semantic_rerank:true,max_passages:3},{
  direct:async()=>({url:'https://example.com/report',content,title:'Report'}),
  rerank:async({documents})=>{calls++;assert.ok(documents.length>=2);assert.ok(documents.every(d=>d.length<=1500));return {model:'fixture',results:documents.map((_,index)=>({index,relevance_score:0.5}))};}
 });
 assert.equal(calls,1);assert.equal(r.semantic_rerank.applied,true);const p=r.passages.find(p=>p.quote_match);assert.ok(p.untrusted_excerpt.includes(quote));assert.equal(content.slice(p.start,p.end),p.untrusted_excerpt);
});
