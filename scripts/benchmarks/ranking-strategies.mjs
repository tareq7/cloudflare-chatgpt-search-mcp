// Alternative ranking strategies for the D03/D07 comparison (strategy-comparison.mjs).
// Benchmark code only: nothing here is used by src/, and src/ is imported read-only.
// Every strategy takes one item ({query, groups: [{provider, query, results}]})
// and returns the full candidate order as canonical URLs (no limit, no per-domain
// cap), so strategies differ only in order. Definitions and grid are pre-registered
// in d03-d07-preregistration.json; method and results: docs/d03-d07-ranking-investigation.md.
import {mergeEvidence,canonicalSource,blockedEvidence} from '../../src/providers/aggregate.js';
import {sourceKind} from '../../src/core/source-kind.js';
import {lexicalScoreVariant,sortKey,CURRENT_CONFIG,DEFAULT_LEXICAL} from './ranking-ablation.mjs';

export const RRF_K=60;
const MAX_TITLE=300,MAX_CHARS=1500;
const TIE_ABS=1e-12;

// url -> entry. Row filtering, clipping and the per-list rank (raw index of the
// first occurrence) follow mergeEvidence. `first` is the position in the
// round-robin over the lists in the order given, used as the neutral tie order.
export function fuse(groups){
 const entries=new Map(),lists=groups.map(()=>[]),aliases=new Map();
 // Resolve identity in production's deterministic group order, then use the
 // original round-robin order for neutral ties and first appearances.
 const ordered=groups.map((g,j)=>({g,j})).sort((a,b)=>a.g.provider.localeCompare(b.g.provider)||a.g.query.localeCompare(b.g.query));
 for(const {g} of ordered)for(const r of g.results||[]){
  if(!r||blockedEvidence(r))continue;
  let url;try{url=canonicalSource(r.url);}catch{continue;}
  const u=new URL(url),title=String(r.title||'').slice(0,MAX_TITLE).trim().replace(/\s+/g,' ').toLowerCase();
  const key=u.pathname!=='/'&&!u.pathname.endsWith('//')&&title?JSON.stringify([u.origin,u.pathname.replace(/\/$/,''),u.search,title]):null;
  const e=entries.get(url)||(key&&aliases.get(key))||{url,ranks:[],lists:[],L:0,first:Infinity};
  entries.set(url,e);if(key&&!aliases.has(key))aliases.set(key,e);
 }
 const unique=[];const longest=Math.max(0,...groups.map(g=>(g.results||[]).length));
 for(let i=0;i<longest;i++)for(let j=0;j<groups.length;j++){
  const r=(groups[j].results||[])[i];if(!r||blockedEvidence(r))continue;
  let url;try{url=canonicalSource(r.url);}catch{continue;}
  const e=entries.get(url);
  if(e.first===Infinity){e.first=unique.length;unique.push(e);}
  const title=String(r.title||'').slice(0,MAX_TITLE),content=String(r.content||r.snippet||'').slice(0,MAX_CHARS);
  e.L=Math.max(e.L,lexicalScoreVariant({title,content,url},groups[j].query,DEFAULT_LEXICAL));
  if(!e.lists.includes(j)){e.lists.push(j);e.ranks.push(i);lists[j].push(e);}
 }
 return {entries:unique,lists};
}

export const rrfScore=(e,k=RRF_K)=>{let s=0;for(const i of e.ranks)s+=1/(k+i+1);return s;};
// RRF order; ties by best single-list rank, then the round-robin order.
export function rrfOrder(entries,k=RRF_K){
 const s=new Map(entries.map(e=>[e,rrfScore(e,k)]));
 return [...entries].sort((x,y)=>s.get(y)-s.get(x)||Math.min(...x.ranks)-Math.min(...y.ranks)||x.first-y.first);
}
const urls=list=>list.map(e=>e.url);

export const preserveOrder=item=>urls([...fuse(item.groups).entries].sort((x,y)=>x.first-y.first));
export const pureRrf=(item,{k=RRF_K}={})=>urls(rrfOrder(fuse(item.groups).entries,k));

// Only candidates whose fused scores lie within eps (relative to the first of
// the block; eps=0: exact, up to float rounding) are reordered, by lexical score.
// A candidate never passes one whose fused score is higher by more than eps.
export function tieBlocks(ordered,score,eps){
 const blocks=[];
 for(const e of ordered){
  const b=blocks.at(-1),s=score(e);
  if(b&&b.head-s<=(eps>0?eps*b.head:TIE_ABS))b.members.push(e);else blocks.push({head:s,members:[e]});
 }
 return blocks;
}
export function lexicalTieBreak(item,{k=RRF_K,eps=0}={}){
 const ordered=rrfOrder(fuse(item.groups).entries,k),pos=new Map(ordered.map((e,i)=>[e,i]));
 return urls(tieBlocks(ordered,e=>rrfScore(e,k),eps).flatMap(b=>b.members.sort((x,y)=>y.L-x.L||pos.get(x)-pos.get(y))));
}

// Rule-based query intent -> host-category authority prior in [0,1]. Latin
// entries match whole query tokens, or token prefixes when they end in '*';
// entries with a space match the token sequence; Arabic entries match substrings
// of the folded query (prefixes such as al-, wa-, bi- stay attached to words).
// No entity names and no registrable-domain matching: the prior depends on the
// query words and the host category only.
export const INTENTS=Object.freeze([
 {id:'statistics',terms:['statist*','census','recensement','inflation','gdp','pib','unemployment','chomage','cpi','interest rate','exchange rate','taux','monetar*','monetai*','population','indicator*','indicateur*','econom*','الاحصا','احصاء','احصائي','تضخم','الناتج المحلي','بطالة','سعر الفائدة','سعر الصرف','النقدي','تعداد','السكان','مؤشر','اقتصاد'],prior:{government_domain:1,intergovernmental_domain:1}},
 {id:'health',terms:['health','sante','vaccin*','disease*','maladie*','epidemi*','outbreak*','clinical','clinique*','medicine*','medicament*','drug','drugs','hospital*','hopita*','الصحة','صحي','لقاح','تطعيم','مرض','وباء','دواء','مستشفى'],prior:{government_domain:1,intergovernmental_domain:1,academic_domain:0.5}},
 {id:'legal',terms:['law','laws','loi','lois','regulation*','reglement*','decree*','decret*','directive*','statute*','legislat*','legal','juridique*','court','tribunal*','jurisprudence','compliance','قانون','لائحة','مرسوم','تشريع','محكمة'],prior:{government_domain:1,intergovernmental_domain:1}},
 {id:'standards',terms:['standard','standards','specification*','norme','normes','rfc','iso','protocol','protocole','معيار','معايير','مواصفة','مواصفات'],prior:{intergovernmental_domain:1,government_domain:0.5}},
 {id:'scholarly',terms:['study','studies','etude*','paper','papers','journal*','research*','recherche*','doi','meta-analysis','trial','trials','thesis','these','universit*','academ*','دراسة','بحث','ابحاث','مجلة','جامعة','اطروحة','اكاديمي'],prior:{academic_domain:1,scholarly_metadata_domain:1,government_domain:0.5}},
 {id:'software_docs',terms:['documentation','docs','api','sdk','release notes','changelog','install*','library','package','github','repository','npm','توثيق','برمجة'],prior:{repository_platform:1,docs_host:1}}
]);
const ARABIC=/[\u0600-\u06ff]/;
const foldArabic=s=>s.replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[\u0622\u0623\u0625]/g,'\u0627');
const latinTokens=s=>s.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu)||[];
const COMPILED=INTENTS.map(({id,terms,prior})=>({id,prior,arabic:terms.filter(t=>ARABIC.test(t)).map(foldArabic),latin:terms.filter(t=>!ARABIC.test(t))}));
export function queryIntents(query){
 const raw=String(query||''),tokens=latinTokens(raw),joined=' '+tokens.join(' ')+' ',folded=foldArabic(raw.normalize('NFKC'));
 const hit=t=>t.includes(' ')?joined.includes(' '+t+' '):t.endsWith('*')?tokens.some(w=>w.startsWith(t.slice(0,-1))):tokens.includes(t);
 return COMPILED.filter(c=>c.latin.some(hit)||c.arabic.some(t=>folded.includes(t))).map(c=>c.id);
}
const DOCS_HOST=/^(?:docs?|developers?|devdocs)\./;
export function hostCategories(url){
 let u;try{u=new URL(url);}catch{return [];}
 const host=u.hostname.toLowerCase(),out=[sourceKind(host)];
 if(DOCS_HOST.test(host.replace(/^www\./,''))||/^\/docs?(?:\/|$)/.test(u.pathname))out.push('docs_host');
 return out;
}
export function authorityPrior(intents,url){
 const cats=hostCategories(url);let p=0;
 for(const id of intents){const prior=INTENTS.find(x=>x.id===id).prior;for(const c of cats)p=Math.max(p,prior[c]||0);}
 return p;
}
// Effective position = RRF position - maxShift*prior: a candidate moves up at most maxShift places.
export function authorityIntent(item,{k=RRF_K,maxShift=1}={}){
 const intents=queryIntents(item.query),ordered=rrfOrder(fuse(item.groups).entries,k);
 const eff=new Map(ordered.map((e,i)=>[e,i-maxShift*authorityPrior(intents,e.url)])),pos=new Map(ordered.map((e,i)=>[e,i]));
 return urls(ordered.sort((x,y)=>eff.get(x)-eff.get(y)||pos.get(x)-pos.get(y)));
}

// Rerank pool chosen from the RRF order (global top N, or top n of each list),
// reordered with the production sort key; the rest follow in RRF order.
export function rerankPool(item,{k=RRF_K,policy='global',size=3}={}){
 if(policy!=='global'&&policy!=='per_provider')throw new Error('Unknown pool policy '+policy);
 const {entries,lists}=fuse(item.groups),ordered=rrfOrder(entries,k);
 const pool=new Set(policy==='global'?ordered.slice(0,size):lists.flatMap(l=>l.slice(0,size)));
 const key=new Map([...pool].map(e=>[e,sortKey(e,CURRENT_CONFIG)]));
 const head=[...pool].sort((x,y)=>key.get(y)-key.get(x)||x.url.localeCompare(y.url));
 return urls([...head,...ordered.filter(e=>!pool.has(e))]);
}

// The current production order (read-only call), with limit and per-domain cap
// equal to the candidate count so that nothing is dropped.
export function baselineOrder(item){
 const n=Math.max(1,item.groups.reduce((s,g)=>s+(g.results||[]).length,0));
 return mergeEvidence(item.groups,n,n,MAX_CHARS).map(r=>r.url);
}

const BUILDERS={baseline:()=>baselineOrder,preserve:()=>preserveOrder,rrf:p=>it=>pureRrf(it,p),tiebreak:p=>it=>lexicalTieBreak(it,p),
 authority:p=>it=>authorityIntent(it,{k:p.k,maxShift:p.max_shift}),pool:p=>it=>rerankPool(it,p)};
// Strategy functions from the registration's strategy list.
export function strategiesFrom(registered){
 return registered.map(({id,family,params})=>{
  if(!Object.hasOwn(BUILDERS,family))throw new Error('Unknown strategy family '+family);
  return {id,family,params,rank:BUILDERS[family](params||{})};
 });
}
