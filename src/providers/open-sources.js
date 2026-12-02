// Free public sources. Each call makes one bounded request (OSV package queries
// make one POST) so the Workers Free limit of 50 outside requests per call is
// never at risk. API keys, when configured, are sent but never echoed back in
// source_url.
import {httpText,publicUrl,failure} from '../core/http.js';

const clip=(s,n=1000)=>String(s??'').slice(0,n);
const limitOf=(n,d=10,max=20)=>Math.max(1,Math.min(max,Number.isInteger(n)?n:d));
const now=()=>new Date().toISOString();
const stripTags=s=>String(s??'').replace(/<[^>]*>/g,'').replace(/&quot;/g,'"').replace(/&#39;|&#x27;/g,"'").replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/\s+/g,' ').trim();
const safeLink=raw=>{try{return publicUrl(String(raw||''));}catch{return null;}};
const day=raw=>typeof raw==='string'&&/^\d{4}-\d{2}-\d{2}/.test(raw)?raw.slice(0,10):null;
const isoDay=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)?v:undefined;
const urlFor=(base,params)=>{const u=new URL(base);for(const [k,v] of Object.entries(params))if(v!=null&&v!=='')u.searchParams.set(k,String(v));return u;};
const withoutSecrets=(u,keys)=>{const c=new URL(u.href);for(const k of keys)c.searchParams.delete(k);return c.href;};
export function userAgent(env){
 const contact=typeof env?.CONTACT_EMAIL==='string'&&/^[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}$/.test(env.CONTACT_EMAIL)?env.CONTACT_EMAIL:null;
 return 'TareqSearchMCP/1.13 (+https://github.com/tareq7/cloudflare-chatgpt-search-mcp'+(contact?'; '+contact:'')+')';
}
async function getJson(url,{headers={},method,body}={}){
 const res=await httpText(url,{method,body,headers:{Accept:'application/json',...headers},pinnedOrigin:new URL(url).origin,timeoutMs:15000,maxBytes:900000});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','Source API returned HTTP '+res.status),{status:res.status,retryAfter:res.headers.get('retry-after')||undefined});
 try{return JSON.parse(res.text);}catch{throw failure('INVALID_RESPONSE','Expected JSON from the source API.');}
}
const answer=(provider,source_url,results,extra={})=>({provider,source_url,retrieved_at:now(),results,...extra});
const requireQuery=q=>{const t=String(q??'').trim();if(!t||t.length>500)throw failure('INVALID_ARGUMENT','A query of 1 to 500 characters is required.');return t;};

// OpenAlex: scholarly works with citation counts. arXiv is the OpenAlex arXiv
// repository source; the arXiv API itself refuses many cloud IP ranges.
export const OPENALEX_ARXIV_SOURCE='S4306400194';
function abstractFrom(index,maxWords=180){
 if(!index||typeof index!=='object')return '';
 const words=[];let seen=0;
 for(const [word,positions] of Object.entries(index)){
  if(++seen>2000)break;
  for(const p of Array.isArray(positions)?positions.slice(0,20):[])if(Number.isInteger(p)&&p>=0&&p<maxWords)words[p]=word;
 }
 return words.filter(Boolean).join(' ');
}
export async function openalexSearch(env,{query,limit,start_date,end_date,arxiv_only=false}){
 const q=requireQuery(query);
 const filters=[arxiv_only?'primary_location.source.id:'+OPENALEX_ARXIV_SOURCE:null,isoDay(start_date)?'from_publication_date:'+start_date:null,isoDay(end_date)?'to_publication_date:'+end_date:null].filter(Boolean);
 const u=urlFor('https://api.openalex.org/works',{search:q,per_page:limitOf(limit,10,25),select:'id,doi,display_name,publication_date,primary_location,cited_by_count,authorships,type,ids,abstract_inverted_index',filter:filters.join(',')||undefined,mailto:env.CONTACT_EMAIL||undefined,api_key:env.OPENALEX_API_KEY||undefined});
 const data=await getJson(u.href,{headers:{'User-Agent':userAgent(env)}});
 if(!Array.isArray(data?.results))throw failure('INVALID_RESPONSE','OpenAlex returned no result list.');
 const results=data.results.flatMap(w=>{
  const url=safeLink(arxiv_only&&w.ids?.arxiv||w.doi||w.primary_location?.landing_page_url||w.id);if(!url)return [];
  const authors=(w.authorships||[]).slice(0,5).map(a=>a?.author?.display_name).filter(Boolean);
  return [{title:clip(w.display_name,400),url,content:clip(abstractFrom(w.abstract_inverted_index),1500),published_date:day(w.publication_date),
   metadata:{openalex_id:w.id||null,doi:w.doi||null,type:w.type||null,cited_by_count:Number.isFinite(w.cited_by_count)?w.cited_by_count:null,venue:w.primary_location?.source?.display_name||null,authors,...(w.ids?.arxiv?{arxiv:w.ids.arxiv}:{})}}];
 });
 return answer(arxiv_only?'arxiv_via_openalex':'openalex',withoutSecrets(u,['api_key','mailto']),results,{total:Number.isFinite(data.meta?.count)?data.meta.count:null,
  note:(arxiv_only?'arXiv works indexed by OpenAlex (repository source '+OPENALEX_ARXIV_SOURCE+'). ':'')+'Citation counts and abstracts come from OpenAlex and may lag the publisher.'+(env.OPENALEX_API_KEY?'':' Without OPENALEX_API_KEY, requests share a small free daily budget per IP.')});
}

// Wikipedia (ar/en/fr) page search and Wikidata entity search.
const WIKI_LANGS=new Set(['ar','en','fr']);
const guessLanguage=q=>/[\u0600-\u06ff]/.test(q)?'ar':'en';
export async function wikipediaSearch(env,{query,language,limit}){
 const q=requireQuery(query),lang=WIKI_LANGS.has(language)?language:guessLanguage(q);
 const u=urlFor('https://'+lang+'.wikipedia.org/w/rest.php/v1/search/page',{q,limit:limitOf(limit,5,10)});
 const data=await getJson(u.href,{headers:{'User-Agent':userAgent(env)}});
 if(!Array.isArray(data?.pages))throw failure('INVALID_RESPONSE','Wikipedia returned no page list.');
 const results=data.pages.flatMap(p=>{
  if(typeof p?.key!=='string'||!p.key)return [];
  return [{title:clip(p.title,300),url:'https://'+lang+'.wikipedia.org/wiki/'+encodeURIComponent(p.key),content:clip([stripTags(p.description),stripTags(p.excerpt)].filter(Boolean).join(' — '),1200),published_date:null,metadata:{page_id:Number.isInteger(p.id)?p.id:null,language:lang}}];
 });
 return answer('wikipedia',u.href,results,{language:lang,note:'Encyclopedic summaries written by volunteers; check the cited sources on the page.'});
}
export async function wikidataSearch(env,{query,language,limit}){
 const q=requireQuery(query),lang=WIKI_LANGS.has(language)?language:guessLanguage(q);
 const u=urlFor('https://www.wikidata.org/w/api.php',{action:'wbsearchentities',search:q,language:lang,uselang:lang,type:'item',format:'json',limit:limitOf(limit,5,10)});
 const data=await getJson(u.href,{headers:{'User-Agent':userAgent(env)}});
 if(!Array.isArray(data?.search))throw failure('INVALID_RESPONSE','Wikidata returned no entity list.');
 const results=data.search.flatMap(e=>typeof e?.id==='string'&&/^Q\d+$/.test(e.id)?[{title:clip(e.label||e.id,300),url:'https://www.wikidata.org/wiki/'+e.id,content:clip(e.description,600),published_date:null,metadata:{entity_id:e.id,match:e.match?.type||null,language:lang}}]:[]);
 return answer('wikidata',u.href,results,{language:lang,note:'Use the entity ID to disambiguate people, places and organisations.'});
}

// SEC EDGAR full-text search. The SEC requires a User-Agent with a contact address.
export function secConfigured(env){return /@/.test(String(env?.CONTACT_EMAIL||''));}
export async function secEdgarSearch(env,{query,forms,start_date,end_date,limit}){
 const q=requireQuery(query);
 if(!secConfigured(env))throw failure('PROVIDER_NOT_CONFIGURED','SEC EDGAR requires CONTACT_EMAIL for its User-Agent policy.');
 const formList=(Array.isArray(forms)?forms:[]).filter(f=>/^[A-Z0-9-]{1,12}$/i.test(f)).slice(0,6).join(',');
 const dated=isoDay(start_date)||isoDay(end_date);
 const u=urlFor('https://efts.sec.gov/LATEST/search-index',{q,forms:formList||undefined,dateRange:dated?'custom':undefined,startdt:isoDay(start_date),enddt:isoDay(end_date)});
 // SEC fair-access policy: 'Name contact@domain' (no URL or brackets).
 const data=await getJson(u.href,{headers:{'User-Agent':'TareqSearchMCP '+String(env.CONTACT_EMAIL).trim()}});
 const hits=data?.hits?.hits;
 if(!Array.isArray(hits))throw failure('INVALID_RESPONSE','SEC EDGAR returned no hit list.');
 const results=hits.slice(0,limitOf(limit,10,20)).flatMap(h=>{
  const s=h?._source||{},[adsh,file]=String(h?._id||'').split(':'),cik=String(s.ciks?.[0]||'').replace(/^0+/,'');
  if(!/^\d{10}-\d{2}-\d{6}$/.test(adsh||'')||!/^\d+$/.test(cik)||!file||!/^[\w.-]+$/.test(file))return [];
  return [{title:clip((s.display_names?.[0]||'SEC filing')+' — '+(s.form||s.file_type||''),400),url:'https://www.sec.gov/Archives/edgar/data/'+cik+'/'+adsh.replace(/-/g,'')+'/'+file,content:clip([s.file_description,s.period_ending?'Period ending '+s.period_ending:null,(s.biz_locations||[])[0]].filter(Boolean).join('. '),600),published_date:day(s.file_date),metadata:{form:s.form||null,accession_number:adsh,cik,period_ending:s.period_ending||null}}];
 });
 return answer('sec_edgar',u.href,results,{total:Number.isFinite(data.hits?.total?.value)?data.hits.total.value:null,note:'Full-text search of EDGAR filings since 2001. Filing date is the SEC acceptance date.'});
}

// Hacker News discussions through the public Algolia index.
export async function hackernewsSearch(env,{query,limit,start_date,end_date}){
 const q=requireQuery(query);
 const range=[isoDay(start_date)?'created_at_i>='+Math.floor(Date.parse(start_date+'T00:00:00Z')/1000):null,isoDay(end_date)?'created_at_i<='+Math.floor(Date.parse(end_date+'T23:59:59Z')/1000):null].filter(Boolean).join(',');
 const u=urlFor('https://hn.algolia.com/api/v1/search',{query:q,tags:'story',hitsPerPage:limitOf(limit,10,20),numericFilters:range||undefined});
 const data=await getJson(u.href);
 if(!Array.isArray(data?.hits))throw failure('INVALID_RESPONSE','Hacker News search returned no hit list.');
 const results=data.hits.flatMap(h=>{
  const discussion=/^\d+$/.test(String(h?.objectID||''))?'https://news.ycombinator.com/item?id='+h.objectID:null;
  const url=safeLink(h.url)||discussion;if(!url)return [];
  return [{title:clip(h.title,300),url,content:clip(stripTags(h.story_text||''),800),published_date:day(h.created_at),metadata:{discussion_url:discussion,points:Number.isFinite(h.points)?h.points:null,comments:Number.isFinite(h.num_comments)?h.num_comments:null,author:h.author||null}}];
 });
 return answer('hackernews',u.href,results,{note:'Community discussion, not authoritative evidence.'});
}

// Stack Exchange questions (default site: Stack Overflow).
export async function stackexchangeSearch(env,{query,site='stackoverflow',limit}){
 const q=requireQuery(query);
 if(!/^[a-z0-9.-]{2,60}$/i.test(site))throw failure('INVALID_ARGUMENT','Invalid Stack Exchange site.');
 const u=urlFor('https://api.stackexchange.com/2.3/search/advanced',{order:'desc',sort:'relevance',q,site,pagesize:limitOf(limit,10,20),key:env.STACKEXCHANGE_KEY||undefined});
 const data=await getJson(u.href,{headers:{'User-Agent':userAgent(env)}});
 if(!Array.isArray(data?.items))throw failure('INVALID_RESPONSE','Stack Exchange returned no item list.');
 const results=data.items.flatMap(i=>{const url=safeLink(i?.link);if(!url)return [];
  return [{title:clip(stripTags(i.title),300),url,content:clip('Tags: '+(i.tags||[]).slice(0,8).join(', ')+'. '+(i.is_answered?'Answered':'Unanswered')+(i.accepted_answer_id?' (accepted answer)':'')+', score '+(i.score??0)+'.',400),published_date:Number.isFinite(i.creation_date)?new Date(i.creation_date*1000).toISOString().slice(0,10):null,metadata:{score:i.score??null,answers:i.answer_count??null,accepted_answer:!!i.accepted_answer_id,last_activity:Number.isFinite(i.last_activity_date)?new Date(i.last_activity_date*1000).toISOString().slice(0,10):null}}];});
 return answer('stackexchange',withoutSecrets(u,['key']),results,{site,quota_remaining:Number.isFinite(data.quota_remaining)?data.quota_remaining:null,note:'Community answers; check them against official documentation.'+(env.STACKEXCHANGE_KEY?'':' Without STACKEXCHANGE_KEY the anonymous quota is shared per IP.')});
}

// OSV vulnerabilities: look up an advisory ID, or query a package (and version).
export const VULN_ID=/^(?:CVE-\d{4}-\d{4,}|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|[A-Z][A-Z0-9]{1,15}-\d{4}-[A-Za-z0-9.-]{1,40})$/i;
const OSV_ECOSYSTEMS=new Set(['npm','PyPI','Go','Maven','crates.io','NuGet','RubyGems','Packagist','Hex','Pub','Debian','Alpine','Ubuntu','Linux','Android','GitHub Actions','SwiftURL','Hackage','CRAN','Bioconductor']);
function osvRow(v){
 if(typeof v?.id!=='string')return null;
 const affected=(v.affected||[]).slice(0,4).map(a=>[a?.package?.ecosystem,a?.package?.name].filter(Boolean).join(':')).filter(Boolean);
 return {title:clip(v.id+(v.summary?': '+v.summary:''),400),url:'https://osv.dev/vulnerability/'+encodeURIComponent(v.id),content:clip(v.details||v.summary||'',1500),published_date:day(v.published),
  metadata:{id:v.id,aliases:(v.aliases||[]).slice(0,10),modified:day(v.modified),affected,severity:(v.severity||[]).slice(0,3).map(s=>({type:s?.type||null,score:s?.score||null})),references:(v.references||[]).slice(0,5).map(r=>safeLink(r?.url)).filter(Boolean)}};
}
export async function osvLookup(env,{query,package:name,ecosystem,version,limit}){
 const q=String(query??'').trim();
 if(q&&VULN_ID.test(q)){
  const url='https://api.osv.dev/v1/vulns/'+encodeURIComponent(q.toUpperCase().startsWith('GHSA')?'GHSA'+q.slice(4).toLowerCase():q.toUpperCase());
  const data=await getJson(url);const row=osvRow(data);
  return answer('osv',url,row?[row]:[],{note:'Open Source Vulnerabilities database record.'});
 }
 if(typeof name!=='string'||!name.trim()||!OSV_ECOSYSTEMS.has(ecosystem))throw failure('INVALID_ARGUMENT','Give an advisory ID (CVE-/GHSA-/...) as query, or package plus a supported ecosystem (for example npm, PyPI, Go, Maven, crates.io).');
 const url='https://api.osv.dev/v1/query';
 const data=await getJson(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({package:{name:name.trim().slice(0,200),ecosystem},...(typeof version==='string'&&version.trim()?{version:version.trim().slice(0,80)}:{})})});
 const vulns=Array.isArray(data?.vulns)?data.vulns:[];
 return answer('osv',url,vulns.slice(0,limitOf(limit,10,20)).map(osvRow).filter(Boolean),{total:vulns.length,package:{name:name.trim(),ecosystem,version:version||null},note:vulns.length?'Known vulnerabilities affecting the package'+(version?' version':'')+'.':'No known vulnerabilities in OSV for this package'+(version?' version':'')+'. Absence in OSV is not proof of safety.'});
}

export const SOURCE_FUNCTIONS=Object.freeze({openalex:openalexSearch,arxiv:(env,a)=>openalexSearch(env,{...a,arxiv_only:true}),wikipedia:wikipediaSearch,wikidata:wikidataSearch,sec_edgar:secEdgarSearch,hackernews:hackernewsSearch,stackexchange:stackexchangeSearch,osv:osvLookup});
export const SOURCE_NAMES=Object.freeze(Object.keys(SOURCE_FUNCTIONS));
export async function sourceSearch(env,args){
 const fn=SOURCE_FUNCTIONS[args?.source];
 if(!fn)throw failure('INVALID_ARGUMENT','Unknown source. Use one of: '+SOURCE_NAMES.join(', ')+'.');
 const result=await fn(env,args);
 return {...result,source:args.source};
}
// Hosts for the coordinator's per-provider gates and circuits.
export const OPEN_SOURCE_HOSTS=Object.freeze({'api.openalex.org':'openalex','ar.wikipedia.org':'wikipedia','en.wikipedia.org':'wikipedia','fr.wikipedia.org':'wikipedia','www.wikidata.org':'wikidata','efts.sec.gov':'sec_edgar','hn.algolia.com':'hackernews','api.stackexchange.com':'stackexchange','api.osv.dev':'osv'});
