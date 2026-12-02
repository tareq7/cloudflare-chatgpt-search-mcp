// Small valid PDF fixture. The object offsets and stream lengths are bytes,
// and all test strings are ASCII so xref offsets remain deterministic.
// A page is a string or an array of runs. A run is a string (placed at x=72,y=700)
// or {text,x,y,font:'F1'|'F2',size} with an explicit position; each run is
// its own BT/ET block so PDF.js emits it as a separate text item.
const esc=text=>text.replace(/[\\()]/g,'\\$&');
function pageStream(page){
 if(!page)return '';
 if(typeof page==='string')return 'BT /F1 12 Tf 72 700 Td ('+esc(page)+') Tj ET';
 return page.map(run=>{
  const {text,x=72,y=700,font='F1',size=12}=typeof run==='string'?{text:run}:run;
  return 'BT /'+font+' '+size+' Tf '+x+' '+y+' Td ('+esc(text)+') Tj ET';
 }).join('\n');
}
export function makePdf(pages){
 const objs=['<< /Type /Catalog /Pages 2 0 R >>',null,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>'];
 const ids=[];
 for(const text of pages){
  const page=objs.length+1,stream=page+1;ids.push(page);
  const data=pageStream(text);
  objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents '+stream+' 0 R >>','<< /Length '+data.length+' >>\nstream\n'+data+'\nendstream');
 }
 objs[1]='<< /Type /Pages /Kids ['+ids.map(i=>i+' 0 R').join(' ')+'] /Count '+pages.length+' >>';
 let pdf='%PDF-1.4\n',offsets=[0];
 for(let i=0;i<objs.length;i++){offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+objs[i]+'\nendobj\n';}
 const start=pdf.length;pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
 return new TextEncoder().encode(pdf);
}
