import {failure} from '../core/http.js';

// The public tool accepts plain text. Never pass it as unparsed API syntax:
// arXiv's bare whitespace terms have different semantics from a phrase.
const ID=/^(?:(?:arxiv|id):\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v[1-9]\d*)?)(?:\.pdf)?$/i;
const FIELD=/^(ti|au|abs|co|jr|cat|rn|all):\s*(.+)$/i;
const quote=s=>'"'+s.replace(/\\/g,'\\\\').replace(/"/g,'\\"')+'"';
const invalid=()=>failure('INVALID_ARGUMENT','Unsupported arXiv query syntax. Use plain text, one title/author/subject field, or an arXiv identifier.');
export function arxivQueryParams(query,{year_from,year_to}={}){
 const q=String(query??'').normalize('NFKC').trim().replace(/\s+/g,' ');
 if(!q||q.length>500||/[\x00-\x1f\x7f]/.test(q))throw invalid();
 const id=ID.exec(q);
 // Date bounds are also applied to parsed publication metadata downstream.
 if(id)return {id_list:id[1]};
 let expression;
 const field=FIELD.exec(q);
 if(field){
  const name=field[1].toLowerCase(),raw=field[2].trim();
  let value=raw;
  if(raw.startsWith('"')){
   if(!/^"[^"\\]+"$/.test(raw))throw invalid();
   value=raw.slice(1,-1);
  }else if(/["\\]|\b(?:ti|au|abs|co|jr|cat|rn|id|all):/i.test(raw))throw invalid();
  if(!value)throw invalid();
  if(name==='cat'){
   if(!/^[A-Za-z][A-Za-z0-9.-]{0,40}$/.test(value))throw invalid();
   expression=name+':'+value;
  }else expression=name+':'+quote(value);
 }else{
  // An exact quoted phrase is an explicit request, unlike ordinary text.
  if(q.startsWith('"')&&q.endsWith('"')&&/^"[^"\\]+"$/.test(q))expression='all:'+q;
  else{
   // Preserve technical symbols: C++, C#, F#, and A/B are not equivalent
   // to their punctuation-stripped tokens. Fall back to a quoted phrase
   // rather than broaden a query by silently dropping meaningful characters.
   const tokens=q.split(' ').map(w=>w.replace(/^[,.;:!?()[\]{}]+|[,.;:!?()[\]{}]+$/g,'')).filter(Boolean);
   const safeToken=/^[\p{L}\p{N}]+(?:[-.][\p{L}\p{N}]+)*$/u;
   if(!tokens.length||!tokens.some(w=>/[\p{L}\p{N}]/u.test(w)))throw invalid();
   if(tokens.some(w=>!safeToken.test(w)))expression='ti:'+quote(q)+' OR all:'+quote(q);
   else{
    const words=[...new Set(tokens)];
    const clause=w=>'all:'+(/^(?:AND|OR|ANDNOT)$/i.test(w)?quote(w):w);
    if(words.length===1&&q===words[0])expression=clause(words[0]);
    else expression='ti:'+quote(q)+' OR ('+words.map(clause).join(' AND ')+')';
   }
  }
 }
 if(year_from||year_to){
  const lo=year_from||1800,hi=year_to||new Date().getUTCFullYear()+1;
  expression='('+expression+') AND submittedDate:['+lo+'01010000 TO '+hi+'12312359]';
 }
 return {search_query:expression};
}
