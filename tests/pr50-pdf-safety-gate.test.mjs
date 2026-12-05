import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {assertSafePdfSubset,extractPdfBytes} from '../src/research/pdf-pages.js';
import {verifyPassages} from '../src/research/passages.js';
import {makePdf,makeFlatePdf,makeRawPdf,rawStream,minimalObjects} from './fixtures/make-pdf.mjs';
// PR50 safe-subset gate. Everything here runs the real gate and (where it accepts) the real unpdf/pdf.js parser; there are no
// stubs except the injected `pdf` reader function in verifyPassages tests, which feeds it the real extractPdfBytes output.
const CONTENT='BT /F1 12 Tf 72 700 Td (Storage latency was 23 milliseconds.) Tj ET';
const AMBIGUOUS='PDF_AMBIGUOUS_STRUCTURE',UNSUPPORTED='PDF_UNSUPPORTED_ENCODING';
const objects=(content=CONTENT,options)=>minimalObjects(rawStream('',content),options);
const gate=(bytes,options)=>assertSafePdfSubset(bytes,options);
const rejects=(bytes,code,label)=>assert.throws(()=>gate(bytes),{code},label);
const latin1=text=>{const out=new Uint8Array(text.length);for(let i=0;i<text.length;i++)out[i]=text.charCodeAt(i)&255;return out;};
const withContent=content=>makeRawPdf(objects(content));

test('the gate accepts uncompressed classic-xref PDFs and native extraction still maps physical pages',async()=>{
 const summary=gate(makeRawPdf(objects()));
 assert.deepEqual(summary,{objects:5,streams:1,stream_bytes:CONTENT.length});
 const r=await extractPdfBytes(makeRawPdf(objects()));
 assert.equal(r.source_page_mapping,'physical_page_index');assert.match(r.content,/Storage latency was 23 milliseconds\./);
 for(const pages of [['one'],['a','b','c'],[[{text:'lat',x:72},{text:'ency',x:84.672,font:'F2'}]]])assert.doesNotThrow(()=>gate(makePdf(pages)));
});
test('header must be %PDF-1.0..%PDF-1.7 at byte 0',()=>{
 const good=new TextDecoder('latin1').decode(makeRawPdf(objects()));
 for(const v of ['0','1','2','3','4','5','6','7'])assert.doesNotThrow(()=>gate(latin1(good.replace('%PDF-1.4','%PDF-1.'+v))),v);
 for(const [name,text] of Object.entries({v18:good.replace('%PDF-1.4','%PDF-1.8'),v20:good.replace('%PDF-1.4','%PDF-2.0'),junkBefore:'x'+good,noEol:good.replace('%PDF-1.4\n','%PDF-1.4 '),lower:good.replace('%PDF','%pdf')}))rejects(latin1(text),AMBIGUOUS,name);
});
test('filters of every shape are rejected without decoding anything',()=>{
 const cases={
  indirectFilter:['/Filter 7 0 R',UNSUPPORTED],
  chain:['/Filter [/ASCII85Decode /FlateDecode]',UNSUPPORTED],
  flate:['/Filter /FlateDecode',UNSUPPORTED],
  lzw:['/Filter /LZWDecode',UNSUPPORTED],
  dct:['/Filter /DCTDecode',UNSUPPORTED],
  ascii85:['/Filter /ASCII85Decode',UNSUPPORTED],
  asciiHex:['/Filter /ASCIIHexDecode',UNSUPPORTED],
  runLength:['/Filter /RunLengthDecode',UNSUPPORTED],
  jbig2:['/Filter /JBIG2Decode',UNSUPPORTED],
  jpx:['/Filter /JPXDecode',UNSUPPORTED],
  ccitt:['/Filter /CCITTFaxDecode',UNSUPPORTED],
  crypt:['/Filter /Crypt',UNSUPPORTED],
  decodeParms:['/DecodeParms << /Predictor 12 >>',UNSUPPORTED],
  dp:['/DP << >>',UNSUPPORTED],
  ffilter:['/FFilter /FlateDecode',UNSUPPORTED],
  jbig2Globals:['/JBIG2Globals 9 0 R',UNSUPPORTED],
  escapedKey:['/Fil#74er /FlateDecode',AMBIGUOUS],
  escapedValue:['/Foo /Fl#61teDecode',AMBIGUOUS],
  forbiddenKeyWithEscapedValue:['/Filter /Fl#61teDecode',UNSUPPORTED],
  escapedOther:['/Fo#6et /X',AMBIGUOUS],
 };
 for(const [name,[entries,code]] of Object.entries(cases)){
  rejects(makeRawPdf(minimalObjects(rawStream(entries,CONTENT))),code,name);
  // Forbidden or escaped names are rejected wherever they appear, not just in the content stream dictionary.
  rejects(makeRawPdf(minimalObjects(rawStream('',CONTENT),{page:entries+' '})),code,name+' in page dictionary');
 }
});
test('/F is rejected as a stream dictionary key but not as an ordinary dictionary key or value',async()=>{
 rejects(makeRawPdf(minimalObjects(rawStream('/F (file.bin)',CONTENT))),UNSUPPORTED,'/F key in stream dict');
 assert.doesNotThrow(()=>gate(makeRawPdf(minimalObjects(rawStream('/Note /F',CONTENT),{page:'/Annots [<< /Type /Annot /Subtype /Link /F 4 /Rect [0 0 1 1] >>] '}))));
});
test('object streams, xref streams, encryption, embedded fonts and files are unsupported',()=>{
 const cases={
  objStm:{objects:objects(CONTENT,{extra:[rawStream('/Type /ObjStm /N 1 /First 4','5 0 << >>')]}),code:UNSUPPORTED},
  xrefType:{objects:objects(CONTENT,{extra:[rawStream('/Type /XRef /W [1 2 1]','xxxx')]}),code:UNSUPPORTED},
  xrefStm:{objects:objects(),options:{trailer:'/Root 1 0 R /XRefStm 99'},code:UNSUPPORTED},
  encrypt:{objects:objects(),options:{trailer:'/Root 1 0 R /Encrypt 9 0 R'},code:UNSUPPORTED},
  encryptInline:{objects:objects(),options:{trailer:'/Root 1 0 R /Encrypt << /V 1 /R 2 >>'},code:UNSUPPORTED},
  fontFile:{objects:objects(CONTENT,{font:'<< /Type /FontDescriptor /FontFile 9 0 R >>'}),code:UNSUPPORTED},
  fontFile2:{objects:objects(CONTENT,{font:'<< /Type /FontDescriptor /FontFile2 9 0 R >>'}),code:UNSUPPORTED},
  fontFile3:{objects:objects(CONTENT,{font:'<< /Type /FontDescriptor /FontFile3 9 0 R >>'}),code:UNSUPPORTED},
  embeddedFile:{objects:objects(CONTENT,{extra:['<< /Type /Filespec /EF << /F 9 0 R >> /Subtype /EmbeddedFile >>']}),code:UNSUPPORTED},
  embeddedFiles:{objects:objects(CONTENT,{extra:['<< /Names [(a) 1 0 R] /EmbeddedFiles 1 0 R >>']}),code:UNSUPPORTED},
  prev:{objects:objects(),options:{trailer:'/Root 1 0 R /Prev 100'},code:AMBIGUOUS},
 };
 for(const [name,{objects:objs,options,code}] of Object.entries(cases))rejects(makeRawPdf(objs,options),code,name);
});
test('inline images are rejected; BI inside strings, names and comments is not an operator',()=>{
 rejects(withContent('q BI /W 1 /H 1 /BPC 8 /CS /G ID \u0000 EI Q '+CONTENT),UNSUPPORTED,'BI operator');
 rejects(withContent('BI\n/W 1 ID x EI'),UNSUPPORTED,'BI at start');
 rejects(withContent(CONTENT+'\nBI/W 1/H 1 ID x EI'),UNSUPPORTED,'BI before delimiter');
 for(const benign of ['(BI) Tj','/BI gs','% BI in a comment\n','<4249> Tj','BIG ET','(a \\) BI) Tj'])assert.doesNotThrow(()=>gate(withContent(CONTENT+'\n'+benign)),benign);
});
test('an unterminated string literal in a content stream throws PDF_AMBIGUOUS_STRUCTURE instead of ending the scan early',async()=>{
 // Without the throw the scan stopped at the "(" and a later BI inline image went unseen.
 for(const [name,content] of Object.entries({plain:CONTENT+'\n(never closed',hiddenInline:CONTENT+'\n(never closed BI /W 1 /H 1 ID x EI',nestedOpen:CONTENT+'\n(a (b) c',escapedClose:CONTENT+'\n(a \\)'})){
  assert.throws(()=>gate(withContent(content)),{code:AMBIGUOUS,message:/unterminated string/},name);
  const failed=await extractPdfBytes(withContent(content)).catch(e=>e);
  assert.equal(failed.code,AMBIGUOUS,name+' via extractPdfBytes');
 }
 assert.doesNotThrow(()=>gate(withContent(CONTENT+'\n(closed \\( fine) Tj')),'balanced and escaped parentheses still pass');
});
test('stream and endstream keywords inside strings and stream data are never interpreted',async()=>{
 // Inside a literal string in a dictionary, a hex string, a comment and a name.
 const tricky=minimalObjects(rawStream('',CONTENT),{page:'/Title (endstream\nendobj stream\n) /Alt <656e6473747265616d> /Note /endstream '});
 assert.doesNotThrow(()=>gate(makeRawPdf(tricky)));
 assert.doesNotThrow(()=>gate(makeRawPdf(minimalObjects(rawStream('',CONTENT),{page:'/Title (nested (stream) and \\) endstream \\( paren) '}))));
 // Inside stream data covered by /Length: the data is skipped, not parsed, and the parser still reads real text.
 const hidden=CONTENT+'\n% endstream\nendobj\n99 0 obj\n<< /Filter /FlateDecode >>\nstream\n';
 const withHidden=makeRawPdf(objects(hidden));
 assert.doesNotThrow(()=>gate(withHidden));
 assert.match((await extractPdfBytes(withHidden)).content,/Storage latency/);
 // The same bytes with a /Length that stops before the embedded endstream are rejected as ambiguous (Length mismatch).
 const short=hidden.indexOf('endstream')+'endstream'.length-5;
 rejects(makeRawPdf(minimalObjects(rawStream('',hidden,short))),AMBIGUOUS,'length ends inside data');
});
test('/Length mismatches, missing endstream and indirect or malformed /Length are rejected',()=>{
 const n=CONTENT.length;
 const cases={
  longer:rawStream('',CONTENT,n+5),
  shorter:rawStream('',CONTENT,n-5),
  zeroWithData:rawStream('',CONTENT,0),
  pastEof:rawStream('',CONTENT,5_000_000),
  indirect:'<< /Length 9 0 R >>\nstream\n'+CONTENT+'\nendstream',
  missing:'<< >>\nstream\n'+CONTENT+'\nendstream',
  negative:'<< /Length -5 >>\nstream\n'+CONTENT+'\nendstream',
  real:'<< /Length '+n+'.0 >>\nstream\n'+CONTENT+'\nendstream',
  name:'<< /Length /'+n+' >>\nstream\n'+CONTENT+'\nendstream',
  duplicate:'<< /Length '+n+' /Length '+n+' >>\nstream\n'+CONTENT+'\nendstream',
  noEndstream:'<< /Length '+n+' >>\nstream\n'+CONTENT+'\nendobj',
  typoEndstream:'<< /Length '+n+' >>\nstream\n'+CONTENT+'\nendstrean',
  glued:'<< /Length '+n+' >>\nstream\n'+CONTENT+'\nendstreamx',
  loneCr:'<< /Length '+n+' >>\nstream\r'+CONTENT+'\nendstream',
  spaceAfterStream:'<< /Length '+n+' >>\nstream \n'+CONTENT+'\nendstream',
  noEol:'<< /Length '+n+' >>\nstream'+CONTENT+'\nendstream',
  streamOnArray:'[ 1 2 ]\nstream\n'+CONTENT+'\nendstream',
 };
 for(const [name,body] of Object.entries(cases))rejects(makeRawPdf(minimalObjects(body)),AMBIGUOUS,name);
 // Accepted shapes: CRLF after stream, none/CR/CRLF before endstream.
 for(const [pre,post] of [['\r\n','\r\n'],['\n',''],['\n','\r'],['\r\n','']])assert.doesNotThrow(()=>gate(makeRawPdf(minimalObjects('<< /Length '+CONTENT.length+' >>\nstream'+pre+CONTENT+post+'endstream'))),JSON.stringify([pre,post]));
 // A stream with no preceding top-level dictionary, and a keyword stream in a trailer, are rejected.
 rejects(makeRawPdf(minimalObjects('stream\nendstream')),AMBIGUOUS,'bare stream');
});
test('startxref and xref table must be classic, single-revision and consistent with the objects',()=>{
 const base=objects();
 const text=new TextDecoder('latin1').decode(makeRawPdf(base));
 const xrefAt=text.indexOf('\nxref\n')+1;
 rejects(makeRawPdf(base,{startxref:xrefAt+1}),AMBIGUOUS,'startxref one past xref');
 rejects(makeRawPdf(base,{startxref:xrefAt-1}),AMBIGUOUS,'startxref one before xref');
 rejects(makeRawPdf(base,{startxref:0}),AMBIGUOUS,'startxref 0');
 rejects(makeRawPdf(base,{startxref:99999}),AMBIGUOUS,'startxref beyond file');
 rejects(latin1(text.replace(/startxref\n\d+\n/,'')),AMBIGUOUS,'no startxref');
 rejects(latin1(text.replace('startxref','startxrex')),AMBIGUOUS,'misspelled startxref');
 rejects(latin1(text.replace('xref\n0 ','xrex\n0 ')),AMBIGUOUS,'no xref keyword');
 rejects(latin1(text.replace('trailer\n','trailex\n')),AMBIGUOUS,'no trailer');
 rejects(latin1(text+'junk\n'),AMBIGUOUS,'content after %%EOF');
 rejects(latin1(text.replace('/Root 1 0 R','/Size 3')),AMBIGUOUS,'trailer without /Root');
 const cases={
  offsetPlusOne:e=>{e[2][0]+=1;},
  offsetMinusOne:e=>{e[2][0]-=1;},
  pointsAtOtherObject:e=>{[e[1][0],e[2][0]]=[e[2][0],e[1][0]];},
  wrongGeneration:e=>{e[1][1]=3;},
  offsetZero:e=>{e[0][0]=0;},
  offsetBeyondEof:e=>{e[3][0]=900000;},
  pointsIntoStreamData:e=>{e[3][0]+=40;},
 };
 for(const [name,tamper] of Object.entries(cases))rejects(makeRawPdf(base,{tamper}),AMBIGUOUS,name);
 // Malformed table bytes.
 for(const [name,from,to] of [['short entry',' 00000 n \n',' 0000 n \n'],['bad kind',' 00000 n \n',' 00000 x \n'],['bad eol',' 00000 n \n',' 00000 nxx'],['subsection count too large','\n0 6\n','\n0 600000\n'],['non-digit offset','\n0000000000 65535 f','\n000000000x 65535 f']])rejects(latin1(text.replace(from,to)),AMBIGUOUS,name);
 // Two tables / a second revision.
 rejects(latin1(text+text.slice(text.indexOf('xref\n'))),AMBIGUOUS,'second xref');
 // Object after the xref table, duplicate object numbers, and an object header with a bad number run.
 rejects(latin1(text.replace('\nxref\n','\n9 0 obj\n<< >>\nendobj\nxref\n').replace('\n9 0 obj','\n2 0 obj')),AMBIGUOUS,'duplicate object number');
 rejects(latin1(text.replace('3 0 obj','3 3 0 obj')),AMBIGUOUS,'bad object header');
});
test('object count, stream budget and nesting depth are bounded',()=>{
 assert.doesNotThrow(()=>gate(makeRawPdf(objects()),{maxObjects:5}));
 assert.throws(()=>gate(makeRawPdf(objects()),{maxObjects:4}),{code:AMBIGUOUS},'object count bound');
 assert.throws(()=>gate(makeRawPdf(objects()),{maxStreamBytes:CONTENT.length-1}),{code:AMBIGUOUS},'stream byte bound');
 const nest=(open,close,depth)=>open.repeat(depth)+close.repeat(depth);
 for(const [name,body] of Object.entries({
  dictBomb:nest('<< /A ','>>',200),arrayBomb:nest('[','] ',200),
  dictInArray:nest('[<< /A ','>>]',100),stringBomb:'/Title '+nest('(',')',200),
  deepButLegal:nest('[',']',60),
 })){
  const objs=minimalObjects(rawStream('',CONTENT),{page:'/X '+body+' '});
  if(name==='deepButLegal')assert.doesNotThrow(()=>gate(makeRawPdf(objs)),name);
  else rejects(makeRawPdf(objs),AMBIGUOUS,name);
 }
 // Unbalanced or stray delimiters.
 for(const page of ['/X [ 1 2 ','/X << /A 1 ','/X ]','/X >>','/X )','/X (unterminated','/X <abc','/X <zz>','/X {','/X << 1 2 >>','/X << /A >>','/X [ << ] >>'])rejects(makeRawPdf(minimalObjects(rawStream('',CONTENT),{page:page+' '})),AMBIGUOUS,page);
 // Indirect references, numbers, hex strings and escapes in ordinary dictionaries are accepted.
 assert.doesNotThrow(()=>gate(makeRawPdf(minimalObjects(rawStream('',CONTENT),{page:'/Rotate 0 /Ref 3 0 R /Arr [1 2.5 -3 +4 .5 4. 3 0 R (s\\\\) <61 62> /N true null] /D << /A << /B [1] >> >> '}))));
});
test('abort signal is checked while the gate runs',()=>{
 const reason=new Error('stop'),controller=new AbortController();controller.abort(reason);
 const big=makeRawPdf(objects('x '.repeat(200_000)));
 assert.throws(()=>gate(big,{signal:controller.signal}),e=>e===reason);
 const live=new AbortController();
 assert.doesNotThrow(()=>gate(makeRawPdf(objects()),{signal:live.signal}));
});
// --- Linearity: adversarial inputs that made the previous scan quadratic must cost O(n). ---
// Best-of-N wall time: robust to scheduler noise when the whole suite runs in parallel.
const time=(run,repeats=7)=>{let best=Infinity;for(let i=0;i<repeats;i++){const t=performance.now();run();best=Math.min(best,performance.now()-t);}return best;};
const FLOOR_MS=2;
const sizeOf=bytes=>bytes.length;
const rawBytes=(text)=>latin1(text);
test('linearity: ~2 MB of repeated `stream` tokens with no endstream is rejected well under a second and scales linearly',()=>{
 const flood=bytes=>rawBytes('%PDF-1.4\n1 0 obj\n<< /Length 5 >>\n'+'stream\n'.repeat(Math.floor(bytes/7)));
 const big=flood(1_990_000),small=flood(500_000);
 assert.ok(sizeOf(big)<=2_000_000);
 rejects(big,AMBIGUOUS,'big flood');rejects(small,AMBIGUOUS,'small flood');
 assert.ok(time(()=>{try{gate(big);}catch{/* expected */}})<500,'2 MB flood rejected in <500 ms');
 // A flood that the gate must read to the end: every `stream` sits inside a Length-covered stream's data (accepted), then
 // inside an unterminated-endstream object (rejected after skipping the whole region once).
 const covered=bytes=>{const data='stream\n'.repeat(Math.floor(bytes/7));return makeRawPdf(objects(data));};
 const cBig=covered(1_900_000),cSmall=covered(475_000);
 assert.doesNotThrow(()=>gate(cBig));
 const tBig=time(()=>gate(cBig)),tSmall=time(()=>gate(cSmall));
 assert.ok(tBig<500,'2 MB covered flood in '+tBig+' ms');
 assert.ok(tBig/Math.max(tSmall,FLOOR_MS)<10,'4x data costs '+(tBig/Math.max(tSmall,FLOOR_MS)).toFixed(1)+'x (quadratic would be ~16x)');
 const missing=bytes=>rawBytes('%PDF-1.4\n1 0 obj\n<< /Length '+(bytes-60)+' >>\nstream\n'+'stream\n'.repeat(Math.floor(bytes/7))+'endobj\n');
 const mBig=missing(1_900_000);
 rejects(mBig,AMBIGUOUS,'covered data without endstream');
 assert.ok(time(()=>{try{gate(mBig);}catch{/* expected */}})<500);
});
test('linearity: 2 MB of ( nesting, << nesting, [ nesting and comment/hex floods are rejected quickly',()=>{
 const bomb=(piece,wrap=text=>text)=>rawBytes(wrap(piece.repeat(Math.floor(1_950_000/piece.length))));
 const inObject=text=>'%PDF-1.4\n1 0 obj\n'+text;
 const cases={
  parens:bomb('(',inObject),dicts:bomb('<<',inObject),dictKeys:bomb('<< /A ',inObject),arrays:bomb('[',inObject),
  parensInStream:rawBytes('%PDF-1.4\n1 0 obj\n<< /Length 1950000 >>\nstream\n'+'('.repeat(1_950_000)),
  parensInContent:makeRawPdf(objects('('.repeat(1_900_000))),
  unterminatedHex:bomb('<',inObject),
  nameBomb:rawBytes(inObject('/'+'a'.repeat(1_950_000))),
 };
 for(const [name,bytes] of Object.entries(cases)){
  let error;const elapsed=time(()=>{try{gate(bytes);}catch(e){error=e;}},3);
  assert.equal(error?.code,AMBIGUOUS,name);assert.ok(elapsed<500,name+' took '+elapsed+' ms');
 }
 // Comments, hex strings and many small names are plain linear work and may be accepted or rejected, but never slow.
 const slow=[rawBytes('%PDF-1.4\n'+'% comment\n'.repeat(190_000)),makeRawPdf(objects('x'.repeat(1_900_000))),makeRawPdf(minimalObjects(rawStream('',CONTENT),{page:'/X ['+'/a '.repeat(600_000)+'] '}))];
 for(const bytes of slow){let error;const elapsed=time(()=>{try{gate(bytes);}catch(e){error=e;}},3);assert.ok(elapsed<500,'took '+elapsed+' ms');if(error)assert.ok(error.code===AMBIGUOUS||error.code===UNSUPPORTED);}
});
test('linearity: thousands of small objects and streams scale linearly and are bounded by maxObjects',()=>{
 const many=count=>makeRawPdf(minimalObjects(rawStream('',CONTENT),{extra:Array.from({length:count},(_,i)=>rawStream('',String(i)))}));
 const big=many(15_000),small=many(3_750);
 assert.ok(big.length<2_000_000,'fixture is '+big.length);
 assert.doesNotThrow(()=>gate(big));
 const tBig=time(()=>gate(big)),tSmall=time(()=>gate(small));
 assert.ok(tBig<500,'15k objects in '+tBig+' ms');assert.ok(tBig/Math.max(tSmall,FLOOR_MS)<10,'4x objects cost '+(tBig/Math.max(tSmall,FLOOR_MS)).toFixed(1)+'x');
 assert.throws(()=>gate(many(20_001)),{code:AMBIGUOUS},'default object bound');
});
// --- extractPdfBytes integration: the gate runs before the parser, and nothing is decoded in the production path. ---
test('Flate PDFs (ordinary, bomb and many small streams) are PDF_UNSUPPORTED_ENCODING and fall back to Reader without page mapping',async()=>{
 const content=Buffer.from(CONTENT);
 const bomb=makeFlatePdf(deflateSync(Buffer.concat([content,Buffer.alloc(40*1024*1024,0x20)])));
 const many=makeFlatePdf(deflateSync(content),{extra:Array.from({length:12},()=>deflateSync(Buffer.alloc(3*1024*1024,0x20)))});
 const ordinary=makeFlatePdf(deflateSync(content));
 for(const [name,pdf] of Object.entries({bomb,many,ordinary})){
  assert.ok(pdf.length<2_000_000,name);
  const started=performance.now(),failed=await extractPdfBytes(pdf.slice()).catch(e=>e);
  assert.equal(failed.code,UNSUPPORTED,name);assert.ok(performance.now()-started<500,name+' rejected without inflating');
  const r=await verifyPassages({}, {url:'https://example.com/'+name+'.pdf',query:'storage latency',quote:'storage latency'}, {pdf:async()=>extractPdfBytes(pdf.slice()),reader:async()=>({url:'https://example.com/'+name+'.pdf',content:'Storage latency is measured here.',truncated:false})});
  assert.equal(r.extraction,'jina_reader',name);assert.equal(r.fallback_reason,UNSUPPORTED,name);assert.equal(r.source_page_mapping,'unavailable',name);
  assert.ok(r.passages.length>0&&r.passages.every(p=>p.page_start===undefined&&p.page_end===undefined),name);
 }
});
test('the production path never inflates: DecompressionStream is not touched for Flate input',async()=>{
 const original=globalThis.DecompressionStream;
 globalThis.DecompressionStream=class{constructor(){throw new Error('DecompressionStream must not be used');}};
 try{await assert.rejects(extractPdfBytes(makeFlatePdf(deflateSync(Buffer.from(CONTENT)))),{code:UNSUPPORTED});}
 finally{globalThis.DecompressionStream=original;}
});
test('every gate failure is typed and drives the Reader fallback; uncompressed PDFs keep native physical-page mapping',async()=>{
 const url='https://example.com/x.pdf',reader=async()=>({url,content:'Storage latency reader text.',truncated:false});
 const hostile={
  indirectFilter:[makeRawPdf(minimalObjects(rawStream('/Filter 7 0 R',CONTENT))),UNSUPPORTED],
  escaped:[makeRawPdf(minimalObjects(rawStream('/Fil#74er /FlateDecode',CONTENT))),AMBIGUOUS],
  indirectLength:[makeRawPdf(minimalObjects('<< /Length 9 0 R >>\nstream\n'+CONTENT+'\nendstream')),AMBIGUOUS],
 };
 for(const [name,[bytes,code]] of Object.entries(hostile)){
  const r=await verifyPassages({}, {url,query:'storage latency'}, {pdf:async()=>extractPdfBytes(bytes.slice()),reader});
  assert.equal(r.extraction,'jina_reader',name);assert.equal(r.fallback_reason,code,name);assert.equal(r.source_page_mapping,'unavailable',name);
  assert.ok(r.passages.length>0&&r.passages.every(p=>p.untrusted_excerpt?.length>0),name+' passages are non-empty with non-empty text');
 }
 const ok=await verifyPassages({}, {url,query:'storage latency',quote:'Storage latency was 23 milliseconds.'}, {pdf:async()=>({...await extractPdfBytes(makeRawPdf(objects())),url}),reader:async()=>assert.fail('Reader not needed')});
 assert.equal(ok.extraction,'pdf_text_layer');assert.equal(ok.source_page_mapping,'physical_page_index');assert.ok(ok.passages.length>0&&ok.passages[0].untrusted_excerpt.length>0,'passages are non-empty with non-empty text');assert.equal(ok.passages[0].page_start,1);
});
test('PDF_PAGE_LIMIT, PDF_BYTE_LIMIT, PDF_INVALID and PDF_NO_TEXT_LAYER keep their semantics; PDF_DECODED_LIMIT is retired',async()=>{
 await assert.rejects(extractPdfBytes(makePdf(Array.from({length:12},(_,i)=>'p'+i)),{maxDocumentPages:10}),{code:'PDF_PAGE_LIMIT'});
 await assert.rejects(extractPdfBytes(new Uint8Array(2_000_001)),{code:'PDF_BYTE_LIMIT'});
 await assert.rejects(extractPdfBytes(latin1('plain text')),{code:'PDF_INVALID'});
 await assert.rejects(extractPdfBytes(makePdf([''])),{code:'PDF_NO_TEXT_LAYER'});
 const src=await import('node:fs').then(fs=>fs.readFileSync(new URL('../src/research/pdf-pages.js',import.meta.url),'utf8'));
 assert.ok(!/failure\('PDF_DECODED_LIMIT'/.test(src),'nothing raises PDF_DECODED_LIMIT any more');
});
test('native extraction has a strict wall clock: a typed PDF_TIME_LIMIT, never an untyped abort, and the outer run abort keeps its reason',async t=>{
 const dense=makePdf([Array.from({length:4000},(_,i)=>({text:'word'+i,x:72+(i%40)*10,y:780-Math.floor(i/40)*7}))]);
 const started=performance.now(),failed=await extractPdfBytes(dense.slice(),{timeLimitMs:1,maxChars:1e9}).catch(e=>e);
 assert.equal(failed.code,'PDF_TIME_LIMIT');assert.ok(performance.now()-started<2000);
 // Through verifyPassages the typed timeout falls back to the Reader with no page mapping.
 const r=await verifyPassages({}, {url:'https://example.com/slow.pdf',query:'word'}, {pdf:async()=>extractPdfBytes(dense.slice(),{timeLimitMs:1,maxChars:1e9}),reader:async()=>({url:'https://example.com/slow.pdf',content:'word reader text',truncated:false})});
 assert.equal(r.extraction,'jina_reader');assert.equal(r.fallback_reason,'PDF_TIME_LIMIT');assert.equal(r.source_page_mapping,'unavailable');
 // The default limit does not disturb ordinary extraction.
 assert.equal((await extractPdfBytes(makePdf(['fast one']))).content,'fast one');
 // An outer abort keeps its own reason even when the timer is also armed.
 const reason=new Error('outer run cancelled'),controller=new AbortController();
 const realSetTimeout=globalThis.setTimeout;let armed=false;
 // A zero-delay timer can lose to a parser that finishes entirely in microtasks.
 // Cancel as a microtask after the actual native time-limit timer is armed.
 t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{const timer=realSetTimeout(fn,ms,...args);if(ms===60_000&&!armed){armed=true;queueMicrotask(()=>controller.abort(reason));}return timer;});
 await assert.rejects(extractPdfBytes(dense.slice(),{signal:controller.signal,timeLimitMs:60_000,maxChars:1e9}),e=>e===reason);
 assert.equal(armed,true,'native timer was armed before the outer abort');
});
