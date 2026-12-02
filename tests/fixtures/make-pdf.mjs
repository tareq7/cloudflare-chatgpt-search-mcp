// Small valid PDF fixture. The object offsets and stream lengths are bytes,
// and all test strings are ASCII so xref offsets remain deterministic.
// A page is a string or an array of runs. A run is a string (placed at x=72,y=700)
// or {text,x,y,font:'F1'|'F2'|'F3',size,matrix} with an explicit position; each run is
// its own BT/ET block so PDF.js emits it as a separate text item. F3 maps the ASCII letters A-Z
// to Arabic letters through glyph names (see ARABIC) so a fixture can carry real right-to-left text.
// matrix [a,b,c,d] sets a text matrix (e.g. [0,1,-1,0] rotates the run to vertical).
const esc=text=>text.replace(/[\\()]/g,'\\$&');
function pageStream(page){
 if(!page)return '';
 if(typeof page==='string')return 'BT /F1 12 Tf 72 700 Td ('+esc(page)+') Tj ET';
 return page.map(run=>{
  const {text,x=72,y=700,font='F1',size=12,matrix}=typeof run==='string'?{text:run}:run;
  const place=matrix?matrix.join(' ')+' '+x+' '+y+' Tm':x+' '+y+' Td';
  return 'BT /'+font+' '+size+' Tf '+place+' ('+esc(text)+') Tj ET';
 }).join('\n');
}
// ARABIC maps code 65.. ('A'..'Z') to Arabic letters: A=\u0627 B=\u0644 C=\u0643 D=\u062a E=\u0628 F=\u0645 G=\u0631 H=\u062f I=\u0633 J=\u0648 K=\u0646 L=\u064a
const ARABIC=['uni0627','uni0644','uni0643','uni062A','uni0628','uni0645','uni0631','uni062F','uni0633','uni0648','uni0646','uni064A'];
export function makePdf(pages){
 const objs=['<< /Type /Catalog /Pages 2 0 R >>',null,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /Differences [65 '+ARABIC.map(g=>'/'+g).join(' ')+'] >> >>'];
 const ids=[];
 for(const text of pages){
  const page=objs.length+1,stream=page+1;ids.push(page);
  const data=pageStream(text);
  objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents '+stream+' 0 R >>','<< /Length '+data.length+' >>\nstream\n'+data+'\nendstream');
 }
 objs[1]='<< /Type /Pages /Kids ['+ids.map(i=>i+' 0 R').join(' ')+'] /Count '+pages.length+' >>';
 let pdf='%PDF-1.4\n',offsets=[0];
 for(let i=0;i<objs.length;i++){offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+objs[i]+'\nendobj\n';}
 const start=pdf.length;pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
 return new TextEncoder().encode(pdf);
}
// A one-page PDF whose content stream is the given bytes under /Filter /FlateDecode, built as raw bytes so the stream
// can be binary (e.g. a zlib bomb). `extra` adds more Flate streams as standalone objects. Offsets are byte offsets.
export function makeFlatePdf(compressedContent,{extra=[]}={}){
 const enc=new TextEncoder(),parts=[],offsets=[];let size=0;
 const push=bytes=>{parts.push(bytes);size+=bytes.length;};
 const object=(n,body,stream)=>{offsets[n]=size;push(enc.encode(n+' 0 obj\n'+body));if(stream){push(enc.encode('\nstream\n'));push(stream);push(enc.encode('\nendstream'));}push(enc.encode('\nendobj\n'));};
 push(enc.encode('%PDF-1.4\n'));
 object(1,'<< /Type /Catalog /Pages 2 0 R >>');object(2,'<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
 object(3,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>');
 object(4,'<< /Filter /FlateDecode /Length '+compressedContent.length+' >>',compressedContent);
 object(5,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
 extra.forEach((data,i)=>object(6+i,'<< /Filter /FlateDecode /Length '+data.length+' >>',data));
 const start=size,count=offsets.length;
 push(enc.encode('xref\n0 '+count+'\n0000000000 65535 f \n'+offsets.slice(1).map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+count+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n'));
 const out=new Uint8Array(size);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}
 return out;
}
// Raw PDF builder for gate tests. `objects` are complete object bodies (strings whose chars are bytes, latin1), object n is
// objects[n-1]. A classic xref table with exact offsets is appended, then `mutate` may damage it. Options:
// header, trailer (dictionary entries), startxref (override value), tamper(entries) to alter [offset,gen,kind] triples.
export function makeRawPdf(objects,{header='%PDF-1.4\n',trailer='/Root 1 0 R',startxref,tamper,tail=''}={}){
 let pdf=header;const entries=[];
 objects.forEach((body,i)=>{entries.push([pdf.length,0,'n']);pdf+=(i+1)+' 0 obj\n'+body+'\nendobj\n';});
 tamper?.(entries);
 const start=pdf.length;
 pdf+='xref\n0 '+(entries.length+1)+'\n0000000000 65535 f \n'+entries.map(([o,g,k])=>String(o).padStart(10,'0')+' '+String(g).padStart(5,'0')+' '+k+' \n').join('')+'trailer\n<< /Size '+(entries.length+1)+' '+trailer+' >>\nstartxref\n'+(startxref??start)+'\n%%EOF\n'+tail;
 const out=new Uint8Array(pdf.length);for(let i=0;i<pdf.length;i++)out[i]=pdf.charCodeAt(i)&255;
 return out;
}
// A stream object body: dictionary entries, data and a /Length (default: the exact data length).
export const rawStream=(entries,data,length=data.length)=>'<< '+entries+' /Length '+length+' >>\nstream\n'+data+'\nendstream';
// Four-object one-page document skeleton (catalog, pages, page, font) around a caller-supplied content stream object.
export function minimalObjects(contentBody=rawStream('','BT /F1 12 Tf 72 700 Td (Storage latency was 23 milliseconds.) Tj ET'),{page='',font='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',extra=[]}={}){
 return ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R '+page+'>>',contentBody,font,...extra];
}
