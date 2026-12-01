import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {gdeltNgrams,ngramClauses,matchNgramRows} from '../src/providers/gdelt-ngrams.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';

const BATCH='20260630201600';
const bytes=s=>new Uint8Array(gzipSync(s));
const toc=(rows)=>rows.map(r=>JSON.stringify(r)).join('\n');
function fakeRead(ngrams,rows,requests=[]){
 return async(url,options)=>{
  requests.push({url,options});
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?toc(rows):ngrams)};
 };
}
test('NGrams finds article-body terms absent from title and joins correct DOCID',async()=>{
 const requests=[];
 const r=await gdeltNgrams(fakeRead('56\tdiseases such as measles,\t1\n91\tother irrelevant words here\t1\n',[
  {ID:56,url:'https://news.example.com/article',title:'Health alert',lang:'en',date:'2026-06-30T20:16:00.000Z'},
  {ID:91,url:'https://news.example.com/other',title:'Diseases measles',lang:'en'}
 ],requests),{query:'"such as measles"',batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,1);assert.equal(r.results[0].document_id,56);
 assert.deepEqual(r.results[0].matched_quadgrams,['diseases such as measles,']);
 assert.equal(r.partial,true);assert.equal(r.coverage.complete,false);
 assert.equal(r.results[0].published_date,undefined);
 assert.equal(requests.length,2);
 assert.equal(requests[0].options.pinnedOrigin,'https://data.gdeltproject.org');
 assert.equal(requests[0].options.binary,true);
});
test('Unicode words normalize Arabic diacritics and hamza without substring false matches',()=>{
 assert.equal(matchNgramRows('1\tأَخْبَارُ السَّلَامِ من العالم\t1\n',ngramClauses('اخبار السلام')).size,1);
 assert.equal(matchNgramRows('1\tnotice disease nearby here\t1\n',ngramClauses('ease')).size,0);
 assert.equal(matchNgramRows('1\tle chômage en France\t1\n',ngramClauses('"chômage en France"')).size,1);
 assert.equal(matchNgramRows('1\tCOVID-19 rates rise sharply\t1\n',ngramClauses('COVID-19')).size,1);
 assert.equal(matchNgramRows('1\tclimate, change effects today\t1\n',ngramClauses('"climate change"')).size,1);
});
test('all query clauses match within one document; phrases cannot span separated quadgrams',()=>{
 const raw='1\tworld economic growth today\t1\n2\tFrench central bank rate\t1\n1\tFrench central bank rate\t1\n';
 assert.equal(matchNgramRows(raw,ngramClauses('growth bank')).size,1);
 assert.equal(matchNgramRows(raw,ngramClauses('"growth bank"')).size,0);
});
test('unsupported DOC query operators and overlong phrases are explicit errors',()=>{
 for(const q of ['site:bbc.com','a OR b','a AND b','-disease','"five very long phrase words"','"unclosed','(news)','a\nb',''])
  assert.throws(()=>ngramClauses(q),{code:'UNSUPPORTED_QUERY'});
});
test('ISO and English language filters work and missing language cannot pass',async()=>{
 const read=fakeRead('1\téconomie en France aujourd’hui\t1\n2\téconomie en France demain\t1\n',[
  {ID:1,url:'https://news.example.com/fr',lang:'fr',title:'A'},
  {ID:2,url:'https://news.example.com/unknown',title:'B'}
 ]);
 const r=await gdeltNgrams(read,{query:'économie',language:'French',batches:[BATCH],timespan:'999w'});
 assert.deepEqual(r.results.map(x=>x.url),['https://news.example.com/fr']);
});
test('matching captures of the same URL across batches are deduplicated after both TOCs are read',async()=>{
 const calls=[];
 const r=await gdeltNgrams(async url=>{
  calls.push(url);const second=url.includes('20260630201700'),id=second?9:1;
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')
   ?toc([{ID:id,url:'https://news.example.com/article',lang:'en'}])
   :id+'\tbody match present today\t1\n')};
 },{query:'match',batches:[BATCH,'20260630201700'],timespan:'999w'});
 assert.equal(r.results.length,1);assert.equal(r.results[0].batch,BATCH);
 assert.equal(calls.length,4);assert.equal(calls.filter(url=>url.endsWith('.toc.json.gz')).length,2);
 assert.equal(r.coverage.files_read.length,2);
 assert.deepEqual(r.coverage.files_read.map(file=>file.matching_document_ids),[1,1]);
});
test('reused DOCID joins to its own batch TOC and retains distinct source URLs',async()=>{
 const calls=[];
 const r=await gdeltNgrams(async url=>{
  calls.push(url);const second=url.includes('20260630201700');
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')
   ?toc([{ID:1,url:second?'https://news.example.com/second':'https://news.example.com/first',lang:'en'}])
   :'1\tbody match present today\t1\n')};
 },{query:'match',batches:[BATCH,'20260630201700'],timespan:'999w'});
 assert.deepEqual(r.results.map(row=>[row.document_id,row.batch,row.url]),[
  [1,BATCH,'https://news.example.com/first'],[1,'20260630201700','https://news.example.com/second']]);
 assert.equal(calls.length,4);assert.equal(calls.filter(url=>url.endsWith('.toc.json.gz')).length,2);
});
test('404 batches and zero matches are reported as partial samples',async()=>{
 const r=await gdeltNgrams(async()=>{throw Object.assign(new Error('missing'),{status:404});},{query:'news',batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,0);assert.deepEqual(r.coverage.missing_batches,[BATCH]);
 assert.ok(r.errors.some(e=>e.code==='NO_DATASET_FILES_READ'));assert.equal(r.partial,true);
});
test('rate limits stop sample fanout and preserve Retry-After',async()=>{
 let calls=0;
 const r=await gdeltNgrams(async()=>{calls++;throw Object.assign(new Error('limited'),{status:429,retryAfter:'30',code:'UPSTREAM_HTTP'});},{query:'news',batches:[BATCH,'20260630201700'],timespan:'999w'});
 assert.equal(calls,1);assert.equal(r.errors[0].http_status,429);assert.equal(r.errors[0].retry_after,'30');
});
test('malformed TSV, invalid gzip and decompression bombs fail explicitly',async()=>{
 assert.throws(()=>matchNgramRows('1\tvalid text\tNaN',ngramClauses('text')),{code:'INVALID_RESPONSE'});
 const invalid=await gdeltNgrams(async()=>({ok:true,status:200,body:new TextEncoder().encode('<html>error</html>')}),{query:'news',batches:[BATCH],timespan:'999w'});
 assert.equal(invalid.errors[0].code,'INVALID_RESPONSE');
 const bomb=await gdeltNgrams(async()=>({ok:true,status:200,body:bytes('x'.repeat(16*1024*1024+1))}),{query:'news',batches:[BATCH],timespan:'999w'});
 assert.equal(bomb.errors[0].code,'RESPONSE_TOO_LARGE');
});
test('invalid batch timestamps and zero or malformed spans are rejected',async()=>{
 for(const batches of [[],['20260231000000'],['99999999999900'],Array(7).fill(BATCH)])
  await assert.rejects(gdeltNgrams(()=>{}, {query:'news',batches,timespan:'999w'}),{code:'INVALID_ARGUMENT'});
 for(const timespan of ['0d','7m','1000h','bad'])
  await assert.rejects(gdeltNgrams(()=>{}, {query:'news',batches:[BATCH],timespan}),{code:'INVALID_ARGUMENT'});
});
test('sampling describes examined files and never claims complete time-window coverage',async()=>{
 const r=await gdeltNgrams(fakeRead('1\tunrelated term in body\t1\n',[]),{query:'absent',timespan:'7d'});
 assert.equal(r.coverage.requested_batches.length,6);
 assert.equal(r.coverage.files_read.length,6);
 assert.equal(r.coverage.sampling_strategy,'recent_then_stratified');
 assert.equal(r.coverage.complete,false);
 assert.equal(r.errors.length,0);
});
test('expired run yields partial deadline outcome without new requests',async()=>{
 let calls=0;
 const r=await withDeadline(500,()=>gdeltNgrams(async()=>{calls++;},{query:'news',batches:[BATCH],timespan:'999w'}));
 assert.equal(calls,0);assert.ok(r.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));
});

test('direct deadline returns already retrieved NGrams matches instead of throwing away evidence',async()=>{
 const r=await withDeadline(1700,()=>gdeltNgrams(async url=>{
  if(url.includes('20260630201700'))return new Promise((resolve,reject)=>{
   const signal=currentRun().signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?toc([{ID:1,url:'https://news.example.com/completed',lang:'en'}]):'1\tbody match found here\t1\n')};
 },{query:'match',limit:2,batches:[BATCH,'20260630201700'],timespan:'999w'}));
 assert.equal(r.results.length,1);assert.equal(r.results[0].url,'https://news.example.com/completed');
 assert.ok(r.errors.some(e=>e.code==='DEADLINE_EXCEEDED'));assert.equal(r.partial,true);
});
test('NGrams preserves aggregate deadline callback and restores its own completed callback',async()=>{
 await withDeadline(500,async()=>{
  const original=()=>({aggregate:true});currentRun().onDeadline=original;
  await gdeltNgrams(()=>{}, {query:'news',batches:[BATCH],timespan:'999w'});
  assert.equal(currentRun().onDeadline,original);
 });
 await withDeadline(500,async()=>{
  assert.equal(currentRun().onDeadline,undefined);
  await gdeltNgrams(()=>{}, {query:'news',batches:[BATCH],timespan:'999w'});
  assert.equal(currentRun().onDeadline,undefined);
 });
});
test('automatic probes respect internal batch cap and reserve fallback time',async()=>{
 const requests=[];
 const r=await gdeltNgrams(fakeRead('1\tunrelated body words here\t1\n',[],requests),{query:'absent',timespan:'7d',max_batches:2});
 assert.equal(requests.length,2);assert.equal(r.coverage.requested_batches.length,2);
 let calls=0;
 await withDeadline(3000,()=>gdeltNgrams(async()=>{calls++;},{query:'news',timespan:'7d',reserve_ms:2000}));
 assert.equal(calls,0);
 await withDeadline(10000,()=>gdeltNgrams(async(url,opts)=>{
  assert.ok(opts.timeoutMs>250&&opts.timeoutMs<=4000);
  return {ok:true,status:200,body:bytes('1\tunrelated body words here\t1\n')};
 },{query:'absent',batches:[BATCH],timespan:'999w',reserve_ms:6000}));
 for(const max_batches of [0,7,1.5])
  await assert.rejects(gdeltNgrams(()=>{}, {query:'news',max_batches}),{code:'INVALID_ARGUMENT'});
 for(const reserve_ms of [-1,45001,0.5])
  await assert.rejects(gdeltNgrams(()=>{}, {query:'news',reserve_ms}),{code:'INVALID_ARGUMENT'});
});

test('clipped compressed prefix preserves completed body matches and reports scan bounds',async()=>{
 const raw='1\tdisease from body here\t1\n'+('2\tunrelated words repeat here\t1\n').repeat(60000);
 const zipped=bytes(raw),prefix=zipped.subarray(0,Math.floor(zipped.length/2));
 const r=await gdeltNgrams(async(url,opts)=>{
  assert.equal(opts.allowPartial,true);assert.ok(opts.maxBytes<=4*1024*1024);
  if(url.endsWith('.toc.json.gz'))return {ok:true,status:200,body:bytes(toc([{ID:1,url:'https://news.example.com/body-match',title:'Unrelated title',lang:'en'}]))};
  return {ok:true,status:200,clipped:true,body:prefix};
 },{query:'disease',batches:[BATCH],timespan:'999w',limit:1});
 assert.equal(r.results.length,1);assert.equal(r.results[0].document_id,1);
 assert.equal(r.coverage.sampled_prefix,true);
 const scan=r.coverage.files_read[0].ngrams_scan;
 assert.equal(scan.response_clipped,true);assert.equal(scan.gzip_integrity_verified,false);
 assert.equal(scan.stop_reason,'compressed_prefix_bound');
 assert.ok(scan.compressed_bytes<=4*1024*1024);assert.ok(scan.decompressed_bytes<=16*1024*1024);
 assert.ok(scan.complete_lines>0);
});
test('large decompressed files stop at bounded prefix without allocating whole text',async()=>{
 const line='2\tunrelated words repeat here\t1\n';
 const raw='1\tdisease from body here\t1\n'+line.repeat(Math.ceil(17*1024*1024/line.length));
 const r=await gdeltNgrams(async url=>({ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?toc([{ID:1,url:'https://news.example.com/bounded',lang:'en'}]):raw)}),
  {query:'disease',batches:[BATCH],timespan:'999w',limit:1});
 assert.equal(r.results.length,1);assert.equal(r.errors.length,0);
 const scan=r.coverage.files_read[0].ngrams_scan;
 assert.equal(scan.stop_reason,'decompressed_byte_bound');assert.equal(scan.sampled_prefix,true);
 assert.equal(scan.decompressed_bytes,16*1024*1024);
});
test('candidate cap stops quadgram scan early and complete lines keep document identities',async()=>{
 const raw=Array.from({length:1000},(_,i)=>(i+1)+'\tdisease from body here\t1\n').join('');
 const rows=Array.from({length:1000},(_,i)=>({ID:i+1,url:'https://news.example.com/'+(i+1),lang:'en'}));
 const r=await gdeltNgrams(fakeRead(raw,rows),{query:'disease',batches:[BATCH],timespan:'999w',limit:1});
 assert.equal(r.results.length,1);assert.equal(r.results[0].document_id,1);
 assert.equal(r.coverage.files_read[0].matching_document_ids,20);
 assert.equal(r.coverage.files_read[0].ngrams_scan.stop_reason,'candidate_limit');
 assert.equal(r.coverage.files_read[0].ngrams_scan.complete_lines,20);
});
test('unclipped corrupt gzip remains an explicit error rather than accepted prefix evidence',async()=>{
 const raw=bytes('1\tdisease from body here\t1\n'),corrupt=raw.subarray(0,raw.length-8);
 const r=await gdeltNgrams(async()=>({ok:true,status:200,body:corrupt}),{query:'disease',batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,0);assert.equal(r.errors[0].code,'INVALID_RESPONSE');
});

test('punctuation-only and whitespace quadgrams are legitimate nonmatches',()=>{
 const raw='41\t_   \t1\n42\t    \t1\n43\t!!! . _ ?\t1\n44\tdisease present here now\t1\n';
 assert.equal(matchNgramRows(raw,ngramClauses('disease')).size,1);
 assert.equal(matchNgramRows(raw,ngramClauses('unseen')).size,0);
 assert.throws(()=>matchNgramRows('41\t_   \tNaN\n',ngramClauses('disease')),{code:'INVALID_RESPONSE'});
});

test('language-qualified candidate budget finds French after twenty English body matches',async()=>{
 const rows=Array.from({length:21},(_,i)=>({ID:i+1,url:'https://news.example.com/'+(i+1),title:'Body report',lang:i===20?'fr':'en'}));
 const raw=rows.map(r=>r.ID+'\tdisease from body here\t1\n').join('');
 const calls=[];
 const r=await gdeltNgrams(fakeRead(raw,rows,calls),{query:'disease',language:'French',limit:1,batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,1);assert.equal(r.results[0].document_id,21);assert.equal(r.results[0].language,'fr');
 assert.equal(calls.length,2);assert.ok(calls[0].url.endsWith('.toc.json.gz'));assert.ok(calls[1].url.endsWith('.ngrams.txt.gz'));
 assert.equal(r.coverage.files_read[0].language_prefilter,true);
 assert.equal(r.coverage.files_read[0].qualifying_document_ids,1);
 assert.equal(r.coverage.files_read[0].matching_document_ids,1);
});
test('malformed later TOC row rolls back all tentative results from that batch',async()=>{
 const raw='1\tdisease from body here\t1\n2\tdisease another body match\t1\n';
 const badToc=JSON.stringify({ID:1,url:'https://news.example.com/tentative',lang:'en'})+'\n{malformed\n';
 const r=await gdeltNgrams(async url=>({ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?badToc:raw)}),
  {query:'disease',limit:10,batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,0);assert.equal(r.coverage.files_read.length,0);
 assert.ok(r.errors.some(e=>e.code==='INVALID_RESPONSE'));
 assert.ok(r.errors.some(e=>e.code==='NO_DATASET_FILES_READ'));
});
test('failed later batch preserves only earlier completed results and provenance',async()=>{
 const second='20260630201700',raw='1\tdisease from body here\t1\n2\tdisease another body match\t1\n';
 const r=await gdeltNgrams(async url=>{
  const isSecond=url.includes(second);
  const metadata=isSecond
   ?JSON.stringify({ID:1,url:'https://news.example.com/untracked',lang:'en'})+'\n{malformed\n'
   :toc([{ID:1,url:'https://news.example.com/committed',lang:'en'},{ID:2,url:'https://news.example.com/committed-two',lang:'en'}]);
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?metadata:raw)};
 },{query:'disease',limit:10,batches:[BATCH,second],timespan:'999w'});
 assert.deepEqual(r.results.map(x=>x.url),['https://news.example.com/committed','https://news.example.com/committed-two']);
 assert.equal(r.coverage.files_read.length,1);assert.equal(r.coverage.files_read[0].batch,BATCH);
 assert.ok(r.errors.some(e=>e.code==='INVALID_RESPONSE'&&e.batch===second));
 assert.equal(r.errors.some(e=>e.code==='NO_DATASET_FILES_READ'),false);
});
test('language metadata state is bounded independently of file byte limits',async()=>{
 const rows=Array.from({length:4100},(_,i)=>({ID:i+1,url:'https://news.example.com/'+(i+1),lang:'fr'}));
 const raw='4100\tdisease from body here\t1\n';
 const r=await gdeltNgrams(fakeRead(raw,rows),{query:'disease',language:'fr',limit:1,batches:[BATCH],timespan:'999w'});
 assert.equal(r.results.length,0);
 const file=r.coverage.files_read[0];
 assert.equal(file.qualifying_document_ids,4096);assert.equal(file.toc_scan.retained_document_limit,4096);
 assert.equal(file.toc_scan.sampled_prefix,true);assert.equal(r.coverage.complete,false);
});

test('ISO-639 two-letter and three-letter codes and English names share case-insensitive language keys',async()=>{
 const rows=[
  {ID:1,url:'https://news.example.com/fr',lang:'fr'},{ID:2,url:'https://news.example.com/fra',lang:'fra'},
  {ID:3,url:'https://news.example.com/en',lang:'en'},{ID:4,url:'https://news.example.com/eng',lang:'eng'},
  {ID:5,url:'https://news.example.com/ar',lang:'ar'},{ID:6,url:'https://news.example.com/ara',lang:'ara'},
  {ID:7,url:'https://news.example.com/missing'}
 ];
 const raw=rows.map(row=>row.ID+'\tdisease from body here\t1\n').join('');
 for(const [wanted,ids]of [
  ['fr',[1,2]],['fra',[1,2]],['FRENCH',[1,2]],['FR',[1,2]],
  ['en',[3,4]],['eng',[3,4]],['English',[3,4]],
  ['ar',[5,6]],['ara',[5,6]],['ARABIC',[5,6]]
 ]){
  const r=await gdeltNgrams(fakeRead(raw,rows),{query:'disease',language:wanted,batches:[BATCH],timespan:'999w'});
  assert.deepEqual(r.results.map(row=>row.document_id),ids,wanted);
 }
});

test('clipped gzip preserves a match after the first 4KiB of decompressed histogram data',async()=>{
 const leading=Array.from({length:1500},(_,i)=>(1000+i)+'\tunrelated source report today\t1\n').join('');
 assert.ok(Buffer.byteLength(leading)>4096);
 const raw=leading+'7\tlateprefix disease match here\t1\n'
  +Array.from({length:60000},(_,i)=>(5000+i)+'\tunrelated source report today\t1\n').join('');
 const zipped=bytes(raw),prefix=zipped.subarray(0,Math.floor(zipped.length/2));
 const r=await gdeltNgrams(async url=>url.endsWith('.toc.json.gz')
  ?{ok:true,status:200,body:bytes(toc([{ID:7,url:'https://news.example.com/late-prefix-match',lang:'en'}]))}
  :{ok:true,status:200,clipped:true,body:prefix},
  {query:'lateprefix',batches:[BATCH],timespan:'999w',limit:1});
 assert.equal(r.results.length,1);assert.equal(r.results[0].document_id,7);
 const scan=r.coverage.files_read[0].ngrams_scan;
 assert.ok(scan.decompressed_bytes>4096);assert.ok(scan.complete_lines>1500);
 assert.equal(scan.response_clipped,true);assert.equal(scan.gzip_integrity_verified,false);
 assert.equal(scan.stop_reason,'compressed_prefix_bound');
});

test('NGrams ranks a later strong title above a body-only match, without additional requests',async()=>{
 const calls=[],rows=[{ID:1,url:'https://a.example/body',title:'News bulletin',lang:'en'},{ID:2,url:'https://b.example/title',title:'Disease research',lang:'en'}];
 const r=await gdeltNgrams(fakeRead('1\tdisease from body here\t1\n2\tdisease research body here\t1\n',rows,calls),{query:'disease',limit:1,batches:[BATCH],timespan:'999w'});
 assert.equal(r.results[0].document_id,2);assert.equal(calls.length,2);assert.equal(r.coverage.ranking,'title_clause_overlap');
});
test('NGrams suppresses syndicated long headlines and keeps scanning for unique relevant articles',async()=>{
 const title='Disease researchers report major new findings across Europe';
 const rows=[{ID:1,url:'https://a.example/1',title,lang:'en'},{ID:2,url:'https://b.example/2',title,lang:'en'},{ID:3,url:'https://c.example/3',title:'Disease report',lang:'en'}];
 const calls=[],r=await gdeltNgrams(fakeRead(rows.map(x=>x.ID+'\tdisease from body here\t1\n').join(''),rows,calls),{query:'disease',limit:2,batches:[BATCH],timespan:'999w'});
 assert.deepEqual(r.results.map(x=>x.document_id),[1,3]);assert.equal(r.coverage.duplicates_suppressed,1);assert.equal(calls.length,2);
});
test('automatic missing-batch cache skips confirmed 404s but explicit batches recheck',async()=>{
 let calls=0;
 const read=async()=>{calls++;throw Object.assign(new Error('missing'),{status:404});};
 const args={query:'news',timespan:'1h',max_batches:1};
 const first=await gdeltNgrams(read,args);
 assert.equal(calls,1);assert.equal(first.coverage.missing_batches.length,1);
 const again=await gdeltNgrams(read,args);
 assert.equal(calls,1);assert.deepEqual(again.coverage.cached_missing_batches,first.coverage.missing_batches);
 await gdeltNgrams(read,{...args,batches:first.coverage.missing_batches});assert.equal(calls,2);
 // Explicit retry that succeeds clears the exact negative entry.
 await gdeltNgrams(fakeRead('1\tnews from body here\t1\n',[{ID:1,url:'https://a.example/recovered'}]),{...args,batches:first.coverage.missing_batches});
 const after=await gdeltNgrams(read,args);assert.equal(calls,3);assert.equal(after.coverage.cached_missing_batches.length,0);
});

test('cross-batch duplicate cannot satisfy early-stop threshold or suppress later distinct match',async()=>{
 const second='20260630201700',title='Disease researchers report major new findings across Europe';
 const r=await gdeltNgrams(async url=>{
  const later=url.includes(second),rows=later?[{ID:1,url:'https://b.example/syndicated',title,lang:'en'},{ID:2,url:'https://c.example/unique',title:'Disease research',lang:'en'}]:[{ID:1,url:'https://a.example/original',title,lang:'en'}];
  return {ok:true,status:200,body:bytes(url.endsWith('.toc.json.gz')?toc(rows):rows.map(x=>x.ID+'\tdisease from body here\t1\n').join(''))};
 },{query:'disease',limit:2,batches:[BATCH,second],timespan:'999w'});
 assert.deepEqual(r.results.map(x=>x.url),['https://a.example/original','https://c.example/unique']);
 assert.equal(r.coverage.duplicates_suppressed,1);
});
