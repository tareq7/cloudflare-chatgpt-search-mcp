import test from 'node:test';
import assert from 'node:assert/strict';
import {scholarlySearch} from '../src/providers/verticals.js';
const paper='<entry><id>http://arxiv.org/abs/1706.03762v1</id><published>2017-06-12T00:00:00Z</published><title>Attention Is All You Need</title><summary>Transformer architecture.</summary></entry>';
const atom=content=>new Response('<feed xmlns="http://www.w3.org/2005/Atom">'+content+'</feed>',{headers:{'content-type':'application/atom+xml'}});
async function mocked(fn,body){const before=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=before;}}
test('D04: plain title search includes a phrase and explicitly ANDed terms, preserving date constraints',async()=>{
 await mocked(async url=>{
  const u=new URL(url),q=u.searchParams.get('search_query');
  assert.equal(u.hostname,'export.arxiv.org');
  assert.match(q,/ti:"Attention Is All You Need"/);
  assert.match(q,/all:Attention AND all:Is AND all:All AND all:You AND all:Need/);
  assert.match(q,/AND submittedDate:\[201701010000 TO 201712312359\]/);
  return atom(paper);
 },async()=>{
  const r=await scholarlySearch({},{query:'Attention Is All You Need',source:'arxiv',start_year:2017,end_year:2017,limit:3});
  assert.equal(r.results[0].arxiv_id,'1706.03762v1');
 });
});
test('D04: explicit title and author fields are not prefixed with all:',async()=>{
 for(const [query,expected] of [['ti:"Attention Is All You Need"','ti:"Attention Is All You Need"'],['au:Vaswani Ashish','au:"Vaswani Ashish"']]){
  await mocked(async url=>{assert.equal(new URL(url).searchParams.get('search_query'),expected);return atom(paper);},async()=>assert.equal((await scholarlySearch({},{query,source:'arxiv'})).results.length,1));
 }
});
test('D04: exact arXiv ID uses id_list and does not invent a text search',async()=>{
 for(const query of ['1706.03762','arXiv:1706.03762v1','https://arxiv.org/abs/1706.03762']){
  await mocked(async url=>{
   const u=new URL(url);assert.match(u.searchParams.get('id_list')||'',/^1706\.03762(?:v1)?$/);assert.equal(u.searchParams.get('search_query'),null);return atom(paper);
  },async()=>assert.equal((await scholarlySearch({},{query,source:'arxiv'})).results.length,1));
 }
});
test('D04: Atom error entries are classified rather than returned as papers',async()=>{
 await mocked(async()=>atom('<entry><id>http://arxiv.org/api/errors#bad_query</id><title>Error</title><summary>bad query</summary></entry>'),async()=>{
  await assert.rejects(scholarlySearch({},{query:'latency',source:'arxiv'}),{code:'INVALID_RESPONSE'});
 });
});
test('D04: successful empty feed stays empty and date filtering still applies to ID lookup',async()=>{
 await mocked(async()=>atom(''),async()=>{
  const r=await scholarlySearch({},{query:'nonexistent phrase',source:'arxiv'});assert.deepEqual(r.results,[]);assert.equal(r.partial,false);
 });
 await mocked(async()=>atom(paper),async()=>{
  const r=await scholarlySearch({},{query:'1706.03762',source:'arxiv',start_year:2020});assert.deepEqual(r.results,[]);
 });
});
test('D04: unsupported advanced field syntax is rejected before fetching',async()=>{
 await mocked(async()=>{throw Error('unexpected network');},async()=>{
  await assert.rejects(scholarlySearch({},{query:'ti:"one" OR au:"two"',source:'arxiv'}),{code:'INVALID_ARGUMENT'});
 });
});

test('D04: single-field values permit ordinary conjunctions and parentheses as literal text',async()=>{
 for(const query of ['ti:Black holes and entropy','ti:Quantum circuits (theory or practice)']){
  await mocked(async url=>{assert.equal(new URL(url).searchParams.get('search_query'),'ti:"'+query.slice(3)+'"');return atom(paper);},async()=>assert.equal((await scholarlySearch({},{query,source:'arxiv'})).results.length,1));
 }
});
test('D04: all distinct plain-text terms survive and Boolean words are quoted',async()=>{
 const terms=Array.from({length:25},(_,i)=>'word'+i);
 const query=[...terms,'OR','AND','ANDNOT'].join(' ');
 await mocked(async url=>{
  const q=new URL(url).searchParams.get('search_query');
  for(const w of terms)assert.ok(q.includes('all:'+w),w);
  for(const w of ['OR','AND','ANDNOT'])assert.ok(q.includes('all:"'+w+'"'),w);
  return atom(paper);
 },async()=>assert.equal((await scholarlySearch({},{query,source:'arxiv'})).results.length,1));
});
test('D04: significant technical punctuation is not silently discarded',async()=>{
 for(const query of ['C++ memory','C#','A/B test']){
  await mocked(async url=>{
   const q=new URL(url).searchParams.get('search_query');assert.equal(q,'ti:"'+query+'" OR all:"'+query+'"');return atom(paper);
  },async()=>assert.equal((await scholarlySearch({},{query,source:'arxiv'})).results.length,1));
 }
});
