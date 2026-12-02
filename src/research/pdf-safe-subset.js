import {failure} from '../core/http.js';
// Conservative safe-subset gate for native PDF parsing. This is NOT a PDF parser and it decodes nothing: a single forward
// pass over the bytes (no backward scans, no repeated indexOf, constant work per byte) accepts only an uncompressed,
// unencrypted, classic single-revision PDF with direct /Length streams and no embedded fonts or files. Anything else
// fails closed with a typed code, and the caller falls back to the Reader with page mapping unavailable.
//   PDF_AMBIGUOUS_STRUCTURE  the bytes are not an unambiguous classic-xref PDF (the parser and this gate could disagree)
//   PDF_UNSUPPORTED_ENCODING a feature outside the subset (filters, encryption, object/xref streams, embedded fonts/files)
const MAX_BYTES=2_000_000,MAX_OBJECTS=20000,MAX_DEPTH=64,MAX_TOKEN=512,CHECK_EVERY=65536;
const ambiguous=why=>failure('PDF_AMBIGUOUS_STRUCTURE','PDF structure is outside the supported safe subset: '+why+'.');
const unsupported=why=>failure('PDF_UNSUPPORTED_ENCODING','PDF uses a feature outside the supported safe subset: '+why+'.');
// Names rejected anywhere. /F is rejected only as a key of a stream dictionary (a file specification for external data).
const FORBIDDEN=new Set(['Filter','DecodeParms','DP','FFilter','ObjStm','XRef','XRefStm','Encrypt','FontFile','FontFile2','FontFile3','EmbeddedFile','EmbeddedFiles','JBIG2Globals']);
const SIMPLE_KEYWORDS=new Set(['true','false','null']);
// Byte classes: 1 whitespace, 2 delimiter, 0 regular.
const CLASS=new Uint8Array(256);
for(const c of [0,9,10,12,13,32])CLASS[c]=1;
for(const c of '()<>[]{}/%')CLASS[c.charCodeAt(0)]=2;
const isDigit=c=>c>=48&&c<=57,isEol=c=>c===10||c===13;
const ENDSTREAM=[...'endstream'].map(c=>c.charCodeAt(0));
const asciiOf=(bytes,start,end)=>{let s='';for(let i=start;i<end;i++)s+=String.fromCharCode(bytes[i]);return s;};
// Index after the literal string starting at the '(' at `at`, or -1 when unterminated. Parentheses nest and a backslash
// escapes the next byte. Overlong nesting is rejected, never recursed.
function skipLiteral(bytes,at,end){
 let depth=0;
 for(let i=at;i<end;i++){
  const c=bytes[i];
  if(c===92)i++;
  else if(c===40){if(++depth>MAX_DEPTH)throw ambiguous('string nesting is too deep');}
  else if(c===41&&--depth===0)return i+1;
 }
 return -1;
}
// Scan content-stream bytes (never decoded) for an inline image `BI` operator, skipping strings, hex strings, names and comments.
function assertNoInlineImage(bytes,start,end,signal){
 for(let i=start,checked=start;i<end;){
  if(i-checked>=CHECK_EVERY){signal?.throwIfAborted();checked=i;}
  const c=bytes[i];
  if(c===40){const next=skipLiteral(bytes,i,end);if(next<0)throw ambiguous('unterminated string in content stream');i=next;}
  else if(c===37){while(i<end&&!isEol(bytes[i]))i++;}
  else if(c===60&&bytes[i+1]!==60){i++;while(i<end&&bytes[i]!==62)i++;if(i>=end)throw ambiguous('unterminated hex string in content stream');i++;}
  else if(c===47){i++;while(i<end&&!CLASS[bytes[i]])i++;}
  else if(CLASS[c])i++;
  else{
   const from=i;while(i<end&&!CLASS[bytes[i]])i++;
   if(i-from===2&&c===66&&bytes[from+1]===73)throw unsupported('inline image');
  }
 }
}
// Classic xref table, starting just after the `xref` keyword. Entries are exactly 20 bytes: nnnnnnnnnn ggggg n|f EOL(2).
// Returns the index of the first byte after the last subsection.
function readXref(bytes,start,entries,maxEntries,signal){
 const n=bytes.length;let at=start;
 const skipWhitespace=()=>{while(at<n&&CLASS[bytes[at]]===1)at++;};
 const integer=()=>{const from=at;let v=0;while(at<n&&isDigit(bytes[at])&&at-from<10){v=v*10+bytes[at]-48;at++;}if(at===from||at<n&&isDigit(bytes[at]))throw ambiguous('malformed xref number');return v;};
 for(;;){
  skipWhitespace();
  if(!isDigit(bytes[at]))return at;
  const first=integer();skipWhitespace();const count=integer();
  while(bytes[at]===32)at++;
  if(bytes[at]===13&&bytes[at+1]===10)at+=2;else if(isEol(bytes[at]))at++;else throw ambiguous('malformed xref subsection');
  if(count>maxEntries-entries.length||at+count*20>n)throw ambiguous('xref entry count is out of bounds');
  for(let i=0;i<count;i++,at+=20){
   if(i%1024===0)signal?.throwIfAborted();
   let offset=0,gen=0;
   for(let k=0;k<10;k++){if(!isDigit(bytes[at+k]))throw ambiguous('malformed xref entry');offset=offset*10+bytes[at+k]-48;}
   for(let k=11;k<16;k++){if(!isDigit(bytes[at+k]))throw ambiguous('malformed xref entry');gen=gen*10+bytes[at+k]-48;}
   const kind=bytes[at+17],eol=bytes[at+18]*256+bytes[at+19];
   if(bytes[at+10]!==32||bytes[at+16]!==32||kind!==110&&kind!==102||eol!==0x200a&&eol!==0x200d&&eol!==0x0d0a)throw ambiguous('malformed xref entry');
   entries.push({num:first+i,gen,offset,inUse:kind===110});
  }
 }
}
export function assertSafePdfSubset(bytes,{signal,maxObjects=MAX_OBJECTS,maxStreamBytes=MAX_BYTES,maxBytes=MAX_BYTES}={}){
 if(!(bytes instanceof Uint8Array)||bytes.length>maxBytes)throw failure('PDF_BYTE_LIMIT','PDF exceeds bounded extraction size.');
 const n=bytes.length;
 if(!(n>=9&&asciiOf(bytes,0,5)==='%PDF-'&&bytes[5]===49&&bytes[6]===46&&bytes[7]>=48&&bytes[7]<=55&&isEol(bytes[8])))throw ambiguous('missing %PDF-1.0 to %PDF-1.7 header at byte 0');
 const objectAt=new Map(),numbers=new Set(),entries=[],stack=[];
 // mode: top (between objects), obj (object body), trailer (trailer dictionary), tail (after the startxref offset).
 // body: start (nothing yet), simple, array, dict (a closed dictionary, which a stream may follow), streamed.
 let at=9,mode='top',body=null,topInts=[],xrefAt=-1,sawTrailer=false,expectStartxref=false,sawStartxref=false,streams=0,streamBytes=0,checked=0;
 let facts=null,closed=null;
 const isLength=d=>d.key==='Length'&&stack.length===1;
 const newFacts=()=>{facts={length:null,lengthSeen:false,hasF:false,hasRoot:false};closed=null;};
 // A lone integer in a dictionary value position is complete once the next token is not another integer.
 const settle=d=>{if(d.s==='n1'){if(isLength(d))facts.length=d.num;d.s='k';}};
 function checkName(text){
  if(text.includes('#'))throw ambiguous('escaped name');
  if(FORBIDDEN.has(text))throw unsupported('/'+text);
  if(text==='Prev')throw ambiguous('/Prev (incremental update)');
 }
 // Dictionary value state: k expecting a key, v expecting a value, n1/n2 after one/two integers (a possible `n g R`).
 function atom(kind,text,num){
  if(kind==='name')checkName(text);
  const d=stack.at(-1);
  if(!d){
   if(mode==='top'||body!=='start'||kind==='kw'&&!SIMPLE_KEYWORDS.has(text))throw ambiguous('unexpected token');
   body='simple';return;
  }
  if(d.t==='a'){if(kind==='kw'&&text!=='R'&&!SIMPLE_KEYWORDS.has(text))throw ambiguous('unexpected keyword in array');return;}
  if(d.s==='n1'){if(kind==='int'){d.s='n2';return;}settle(d);}
  else if(d.s==='n2'){
   if(kind==='kw'&&text==='R'){if(isLength(d))throw ambiguous('indirect /Length');d.s='k';return;}
   throw ambiguous('malformed dictionary value');
  }
  if(d.s==='k'){
   if(kind!=='name')throw ambiguous('dictionary key is not a name');
   d.key=text;d.s='v';
   if(stack.length===1){
    if(text==='F')facts.hasF=true;
    else if(text==='Root')facts.hasRoot=true;
    else if(text==='Length'){if(facts.lengthSeen)throw ambiguous('duplicate /Length');facts.lengthSeen=true;}
   }
   return;
  }
  if(isLength(d)&&kind!=='int')throw ambiguous('/Length is not a direct integer');
  if(kind==='int'){d.s='n1';d.num=num;return;}
  if(kind==='kw'&&!SIMPLE_KEYWORDS.has(text))throw ambiguous('unexpected keyword in dictionary');
  d.s='k';
 }
 function open(type){
  const d=stack.at(-1);
  if(d&&d.t==='d'){
   settle(d);
   if(d.s!=='v'||isLength(d))throw ambiguous('malformed dictionary value');
  }
  else if(!d){
   if(mode==='top'||body!=='start')throw ambiguous('unexpected container');
   body=type==='d'?'dict':'array';
   if(type==='d')newFacts();
  }
  if(stack.length>=MAX_DEPTH)throw ambiguous('nesting is too deep');
  stack.push({t:type,s:type==='d'?'k':'v',key:null,num:0});
 }
 function close(type){
  const d=stack.at(-1);
  if(d&&d.t==='d')settle(d);
  if(!d||d.t!==type||type==='d'&&d.s!=='k')throw ambiguous('unbalanced delimiters');
  stack.pop();
  const parent=stack.at(-1);
  if(parent){if(parent.t==='d')parent.s='k';return;}
  if(type==='d'){
   closed={...facts};
   if(mode==='trailer'){if(!facts.hasRoot)throw ambiguous('trailer has no /Root');mode='top';}
  }
 }
 // `stream` has just been read: skip exactly /Length bytes of data, never interpreting them as PDF syntax.
 function stream(){
  if(body!=='dict'||!closed)throw ambiguous('stream does not follow a dictionary');
  if(closed.hasF)throw unsupported('external stream data (/F)');
  if(!Number.isSafeInteger(closed.length))throw ambiguous('stream has no direct /Length');
  if(bytes[at]===13&&bytes[at+1]===10)at+=2;else if(bytes[at]===10)at++;else throw ambiguous('stream keyword is not followed by CRLF or LF');
  const start=at,length=closed.length;
  if(length>n-start)throw ambiguous('stream /Length runs past the end of the file');
  if(++streams>maxObjects||(streamBytes+=length)>maxStreamBytes)throw ambiguous('too many or too large streams');
  assertNoInlineImage(bytes,start,start+length,signal);
  at=start+length;
  if(bytes[at]===13&&bytes[at+1]===10)at+=2;else if(isEol(bytes[at]))at++;
  for(let k=0;k<ENDSTREAM.length;k++)if(bytes[at+k]!==ENDSTREAM[k])throw ambiguous('/Length does not end at endstream');
  at+=ENDSTREAM.length;
  if(at>=n||!CLASS[bytes[at]])throw ambiguous('malformed endstream');
  body='streamed';closed=null;
 }
 function topLevelInteger(num,from){
  if(expectStartxref){
   if(num!==xrefAt)throw ambiguous('startxref does not point at the xref table');
   expectStartxref=false;sawStartxref=true;mode='tail';return;
  }
  topInts.push({num,from});
  if(topInts.length>2)throw ambiguous('unexpected number');
 }
 function topLevelKeyword(token,from){
  if(expectStartxref)throw ambiguous('startxref is not followed by an offset');
  if(token==='obj'){
   if(topInts.length!==2||xrefAt>=0)throw ambiguous('malformed object header');
   const [num,gen]=topInts;
   if(gen.num>65535||num.num<1||objectAt.size>=maxObjects)throw ambiguous('malformed or excessive objects');
   if(numbers.has(num.num))throw ambiguous('duplicate object number');
   numbers.add(num.num);objectAt.set(num.from,{num:num.num,gen:gen.num});
   mode='obj';body='start';topInts=[];newFacts();return;
  }
  if(topInts.length)throw ambiguous('unexpected number');
  if(token==='xref'){
   if(xrefAt>=0||!isEol(bytes[at]))throw ambiguous('malformed or repeated xref table');
   xrefAt=from;at=readXref(bytes,at,entries,maxObjects+1,signal);return;
  }
  if(token==='trailer'){
   if(xrefAt<0||sawTrailer)throw ambiguous('misplaced trailer');
   sawTrailer=true;mode='trailer';body='start';newFacts();return;
  }
  if(token==='startxref'){
   if(!sawTrailer||sawStartxref)throw ambiguous('misplaced startxref');
   expectStartxref=true;return;
  }
  throw ambiguous('unexpected keyword');
 }
 while(at<n){
  if(at-checked>=CHECK_EVERY){signal?.throwIfAborted();checked=at;}
  const c=bytes[at],from=at;
  if(CLASS[c]===1){at++;continue;}
  if(c===37){while(at<n&&!isEol(bytes[at]))at++;continue;}
  if(mode==='tail')throw ambiguous('content after startxref');
  if(c===40){const next=skipLiteral(bytes,at,n);if(next<0)throw ambiguous('unterminated string');at=next;atom('str');continue;}
  if(c===60){
   if(bytes[at+1]===60){at+=2;open('d');continue;}
   at++;
   while(at<n&&bytes[at]!==62){const h=bytes[at];if(!(isDigit(h)||h>=65&&h<=70||h>=97&&h<=102||CLASS[h]===1))throw ambiguous('malformed hex string');at++;}
   if(at>=n)throw ambiguous('unterminated hex string');
   at++;atom('str');continue;
  }
  if(c===62){if(bytes[at+1]!==62)throw ambiguous('stray >');at+=2;close('d');continue;}
  if(c===91){at++;open('a');continue;}
  if(c===93){at++;close('a');continue;}
  if(c===41||c===123||c===125)throw ambiguous('unexpected delimiter');
  if(c===47){
   at++;while(at<n&&!CLASS[bytes[at]]){if(at-from>MAX_TOKEN)throw ambiguous('overlong name');at++;}
   atom('name',asciiOf(bytes,from+1,at));continue;
  }
  while(at<n&&!CLASS[bytes[at]]){if(at-from>MAX_TOKEN)throw ambiguous('overlong token');at++;}
  const token=asciiOf(bytes,from,at),topOfBody=!stack.length;
  if(/^\d+$/.test(token)){
   if(mode==='top')topLevelInteger(Number(token),from);else atom('int',token,Number(token));
   continue;
  }
  if(/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)){atom('num',token);continue;}
  if(mode==='top'){topLevelKeyword(token,from);continue;}
  if(topOfBody&&mode==='obj'&&token==='endobj'){
   if(body==='start')throw ambiguous('empty object');
   mode='top';body=null;topInts=[];continue;
  }
  if(topOfBody&&mode==='obj'&&token==='stream'){stream();continue;}
  atom('kw',token);
 }
 if(mode!=='tail'||stack.length)throw ambiguous('missing startxref or unterminated structure');
 for(const e of entries){
  if(!e.inUse)continue;
  const found=objectAt.get(e.offset);
  if(!found||found.num!==e.num||found.gen!==e.gen)throw ambiguous('xref entry does not point at its object');
 }
 return {objects:objectAt.size,streams,stream_bytes:streamBytes};
}
