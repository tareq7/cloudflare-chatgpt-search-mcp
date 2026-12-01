// Bounded, request-local ranking; no inference, new requests, or content storage.
// Negative entries are exact dataset URLs, expire quickly, and are advisory.
const missing=new Map(),TTL=5*60*1000,MAX_MISSING=256;
export function knownMissing(url,now=Date.now()){
 const until=missing.get(url);
 if(until===undefined)return false;
 if(until<=now){missing.delete(url);return false;}
 return true;
}
export function rememberMissing(url,now=Date.now()){
 missing.delete(url);
 while(missing.size>=MAX_MISSING)missing.delete(missing.keys().next().value);
 missing.set(url,now+TTL);
}
export function forgetMissing(url){missing.delete(url);}
const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
const words=s=>normalize(s).match(/[\p{L}\p{N}]+/gu)||[];
const contains=(tokens,phrase)=>tokens.some((_,i)=>phrase.every((word,j)=>tokens[i+j]===word));
export function simpleRankingClauses(query){
 if(/[:(){}\\]|[\r\n\t]|\b(?:OR|AND|NOT|NEAR|AROUND)\b|(?:^|\s)-\S/.test(query)||(query.match(/"/g)||[]).length%2)return [];
 return [...query.matchAll(/"([^"]+)"|([^\s"]+)/g)].map(m=>words(m[1]||m[2])).filter(a=>a.length).slice(0,12);
}
function urlKey(raw){
 const u=new URL(raw);u.hash='';
 for(const key of [...u.searchParams.keys()])if(/^utm_/i.test(key)||['fbclid','gclid','mc_cid','mc_eid'].includes(key.toLowerCase()))u.searchParams.delete(key);
 // Keep scheme, path, remaining parameter order and values: no speculative URL equivalence.
 return u.href;
}
function titleKey(row){
 const tokens=words(row.title);
 // Conservative syndication heuristic; short/generic headlines cannot merge.
 if(tokens.length<6||tokens.join(' ').length<40)return null;
 // Exact normalized long headline only; restrict to matching known languages.
 return tokens.join(' ')+'|'+normalize(row.language||'');
}
function score(row,clauses){
 const title=words(row.title),desc=words(row.description);
 const titleHits=clauses.filter(c=>contains(title,c)).length;
 const descHits=clauses.filter(c=>contains(desc,c)).length;
 return {score:4*titleHits+descHits,titleHits,strong:clauses.length>0&&titleHits===clauses.length};
}
// Stable ties retain upstream order, avoiding invented publication-date rankings.
export function newsCollector(clauses,limit,seed=[]){
 const rows=[],urls=new Set(),titles=new Set();
 let duplicates=0, strongCount=0;
 const cap=Math.min(80,Math.max(limit,4*limit));
 const collector={
  add(row){
   const url=urlKey(row.url),title=titleKey(row);
   if(urls.has(url)||title&&titles.has(title)){duplicates++;return false;}
   if(rows.length>=cap)return false;
   urls.add(url);if(title)titles.add(title);
   const ranked=score(row,clauses);if(ranked.strong)strongCount++;
   rows.push({row,...ranked,order:rows.length});return true;
  },
  get size(){return rows.length;},
  get enough(){return rows.length>=limit;},
  get strongEnough(){return strongCount>=limit;},
  get full(){return rows.length>=cap;},
  get duplicates(){return duplicates;},
  results(){return [...rows].sort((a,b)=>b.score-a.score||a.order-b.order).slice(0,limit).map(x=>x.row);},
  candidates(){return rows.map(x=>x.row);}
 };
 for(const row of seed)collector.add(row);
 return collector;
}
