// Domain provenance signals guide ranking; they do not verify factual claims.
export const normalizeRankingText=value=>String(value||'').normalize('NFKD').replace(/([\p{Script=Latin}])\p{M}+/gu,'$1').normalize('NFKC').toLowerCase().replace(/œ/gu,'oe').replace(/æ/gu,'ae').replace(/[\u064B-\u065F\u0670\u0640]/gu,'').replace(/[أإآ]/gu,'ا');
export const FRENCH_RANKING_STOPWORDS=Object.freeze('a au aux avec ce ces cet cette ceux dans de des du elle elles en est et eux il ils je la le les leur leurs lui ma mais me mes moi mon nous on ou par pour pourquoi que quel quelle quelles quels qui sa se ses son sont sous sur ta te tes toi ton tu un une vos votre vous y comment'.split(' '));
const PUBLISHERS=Object.freeze(['cloudflare.com','python.org','nodejs.org','jina.ai','openai.com','modelcontextprotocol.io','w3.org','ietf.org','rfc-editor.org','worldbank.org','imf.org','oecd.org','un.org','europa.eu']);
export function sourceAuthoritySignals(rawUrl){
 let hostname;try{hostname=new URL(rawUrl).hostname.toLowerCase().replace(/^www\./,'');}catch{return {primary_source_candidate:false,basis:'invalid_url',truth_verified:false};}
 const government=/(^|\.)gov(?:\.[a-z]{2})?$/.test(hostname)||/(^|\.)gouv\.fr$/.test(hostname)||/(^|\.)gob\.es$/.test(hostname);
 const publisher=PUBLISHERS.find(d=>hostname===d||hostname.endsWith('.'+d));
 return {primary_source_candidate:government||!!publisher,basis:government?'government_domain_pattern':publisher?'known_publisher_domain':'unverified_publisher',...(publisher?{publisher_domain:publisher}:{}),truth_verified:false};
}
// A conservative lexical floor, not a claim that a source proves a fact.
const normalize=value=>normalizeRankingText(value).replace(/\bmcp\b/gu,'model context protocol').replace(/\bss(304|316)\b/gu,'stainless steel $1');
const stop=new Set([...FRENCH_RANKING_STOPWORDS,...('what is the a an of and or to in for how does do are with between difference different mean standard latest news documentation docs uae saudi arabia china ما الفرق بين كيف على في و من عن هل السعودية الامارات').split(' ')]);
const context=new Set(['cloudflare','workers','worker']);
function terms(query){
 const text=normalize(query).replace(/\bsite:[^\s)]+/gu,'');
 const tokens=text.match(/[\p{L}\p{N}_]+/gu)||[],output=[];
 for(const token of tokens){
  if(stop.has(token)||token.length<2)continue;
  if(/\p{Script=Han}/u.test(token)){const chars=[...token];for(let i=0;i<chars.length-1;i++)output.push(chars.slice(i,i+2).join(''));}
  else output.push(token.replace(/^ال(?=.{3})/u,''));
 }
 return [...new Set(output)];
}
const contains=(text,term)=>/^[a-z0-9_]+$/u.test(term)?new RegExp('(?<![a-z0-9_])'+term+'(?![a-z0-9_])','u').test(text):text.includes(term);
const sizes=text=>[...text.matchAll(/(?:(\d{2,3})\s*(?:-|–|to|الى)\s*)?(\d{2,3})\s*(?:inch(?:es)?|بوصة|انش|英寸)/gu)].map(m=>[Number(m[1]||m[2]),Number(m[2])]);
const modelNames=text=>text.match(/\bm\d+[a-z]*\b/gu)||[];
const regions=[
 {query:/\buae\b|\bdubai\b|الامارات|دبي/u,evidence:/\buae\b|\bdubai\b|\babu dhabi\b|الامارات|دبي|ابو\s*ظبي|\.ae(?:\/|$)/u},
 {query:/\bsaudi\b|\bksa\b|السعودي/u,evidence:/\bsaudi\b|\bksa\b|\briyadh\b|\bjeddah\b|السعودي|الرياض|جدة|\.sa(?:\/|$)/u},
 {query:/\bchina\b|中国|中國/u,evidence:/\bchina\b|中国|中國|\.cn(?:\/|$)/u},
];
function constraints(query){
 const required=[];
 // Model generations are not storage interfaces: M.2 cannot satisfy M2.
 for(const term of query.match(/\bm\d+[a-z]*\b/gu)||[])required.push(text=>contains(text,term));
 for(const term of query.match(/\b(?:304|316|4k|8k|\d+hz)\b/gu)||[])required.push(text=>contains(text,term));
 for(const [low,high]of sizes(query))required.push(text=>sizes(text).some(([min,max])=>min<=low&&high<=max));
 const noDrill=/\bno[- ]drill\b|بدون حفر|免打孔/u;
 if(noDrill.test(query))required.push(text=>/\bno[- ]drill(?:ing)?\b|\bwithout drill(?:ing)?\b|بدون حفر|بدون ثقوب|دون حفر|免打孔/u.test(text));
 if(/متحرك/u.test(query))required.push(text=>/متحرك/u.test(text));
 for(const [trigger,evidence]of [[/\boutdoor\b|خارجي|户外/u,/\boutdoor\b|خارجي|户外/u],[/\bwaterproof\b|防水/u,/\bwaterproof\b|مقاوم.{0,5}الماء|ضد الماء|防水/u]])if(trigger.test(query))required.push(text=>evidence.test(text));
 return required;
}
export function filterRelevant(rows,{query,mode='web',limit=20},now=Date.now()){
 const q=normalize(query),anchors=terms(q),distinctive=anchors.filter(x=>!context.has(x));
 const identifiers=[...anchors.filter(x=>x.includes('_')||/\b[a-z]+[0-9]+\b/u.test(x)&&mode==='technical'),...(mode==='technical'?(String(query).match(/\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*)+\b/gu)||[]).map(normalize):[])];
 const hard=mode==='commerce'||mode==='supplier'?constraints(q):[];
 const requestedModels=modelNames(q),requestedSizes=sizes(q),productContext=/\bproducts?\b|\bgoods\b|منتج/u.test(q);
 const requestedRegions=mode==='news'?regions.filter(region=>region.query.test(q)):[];
 const results=[],seen=new Set();let rejected=0,duplicates=0;
 for(const row of rows){
  if(mode==='news'){const published=Date.parse(row.published_at);if(!Number.isFinite(published)||published<now-31*86400000||published>now+86400000){rejected++;continue;}}
  // URL paths can corroborate a keyword, but a query-string echo cannot.
  let path='',key;try{const url=new URL(row.url);url.hash='';key=url.href;path=decodeURIComponent(url.pathname);}catch{rejected++;continue;}
  const visibleText=normalize(row.title+' '+(row.snippet||'')),text=visibleText+' '+normalize(path);
  const title=normalize(row.title);
  if(productContext&&!/\bproducts?\b|\bgoods\b|منتج|سلع|بضائع/u.test(visibleText)){rejected++;continue;}
  if(requestedRegions.length===1&&!requestedRegions[0].evidence.test(text+' '+normalize(new URL(row.url).origin+path))){rejected++;continue;}
  if(mode==='commerce'||mode==='supplier'){
   const titleModels=modelNames(title),titleSizes=sizes(title);
   if(requestedModels.length&&titleModels.length&&!requestedModels.some(model=>titleModels.includes(model))||requestedSizes.length&&titleSizes.length&&!requestedSizes.every(([low,high])=>titleSizes.some(([min,max])=>min<=low&&high<=max))){rejected++;continue;}
  }
  const matches=anchors.filter(term=>contains(text,term)).length;
  const needed=anchors.length<2?anchors.length:Math.max(2,Math.ceil(anchors.length*.4));
  if(matches<needed||mode==='technical'&&distinctive.length&&!distinctive.some(term=>contains(text,term))||identifiers.some(term=>!contains(text,term))||hard.some(check=>!check(text))){rejected++;continue;}
  if(seen.has(key)){duplicates++;continue;}seen.add(key);results.push(row);
 }
 return{results:results.slice(0,limit),rejected,duplicates,policy:'lexical-v2',...(mode==='news'?{news_window_days:31}:{})};
}
