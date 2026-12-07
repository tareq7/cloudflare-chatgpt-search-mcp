import {safeCitedUrl} from '../core/source-url.js';
import {quoteNorm} from '../core/quote-normalization.js';
const languageNames=new Intl.DisplayNames(['en'],{type:'language'});
import {commonCrawlSearch,extractWarc,boundArchiveResult} from './common-crawl.js';
import {gdeltNgrams} from './gdelt-ngrams.js';
import {newsCollector,simpleRankingClauses} from './gdelt-local.js';
import {OFFICIAL,OFFICIAL_HOSTS} from './official.js';
import {VERTICALS,VERTICAL_HOSTS} from './verticals.js';
import {httpText,publicUrl,failure} from '../core/http.js';
import {fetchPage} from '../search.js';
import {waybackAvailable,commonCrawlLatest,commonCrawlDirect,gdeltGal,gdeltFastRss,retryableArchive,bulkFallback,providerError} from './archive-fallbacks.js';
import {blockedEvidence,injectionIndicators} from '../core/untrusted-evidence.js';
import {verifyPassages,LEGAL_RESTRICTION_STATUSES} from '../research/passages.js';

const now=()=>new Date().toISOString();
const limitOf=(n,cap=20)=>Math.max(1,Math.min(cap,n||10));
function endpoint(base,params){const u=new URL(base);for(const [k,v] of Object.entries(params))if(v!=null)u.searchParams.set(k,String(v));return u.href;}
async function read(url,opts={}){
 const res=await httpText(url,{timeoutMs:12000,maxBytes:800000,...opts});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','Provider rejected request.'),{status:res.status,retryAfter:res.headers.get('retry-after')||undefined});
 return res;
}
function json(raw){try{return JSON.parse(raw);}catch{throw failure('INVALID_RESPONSE','Provider did not return valid JSON.');}}
// Remote MCP failures are classified from status codes and bounded upstream text,
// but messages stay generic: upstream bodies and headers are untrusted and never echoed.
const REMOTE_HINTS=Object.freeze({
 quota:'The remote provider requires payment or its free quota is used up. Do not retry now; use another search tool.',
 auth:'The remote provider refused authorization. Do not retry; use another search tool.',
});
const remoteRetryAfter=v=>{const s=String(v??'').trim();return /^\d{1,6}$/.test(s)?s:s.length<=64&&Number.isFinite(Date.parse(s))?new Date(Date.parse(s)).toUTCString():undefined;};
function remoteRefusal(reason,message,status){
 return Object.assign(failure(status?'UPSTREAM_HTTP':'RPC_FAILED',message),{reason,retryable:false,hint:REMOTE_HINTS[reason],...(status?{status}:{})});
}
// A 400 is a session rejection only when its bounded body names the session (the
// TypeScript SDK answers an unknown session ID with 400 "No valid session ID provided").
function remoteHttpFailure(e,body){
 if(e?.code!=='UPSTREAM_HTTP')return e;
 const retryAfter=remoteRetryAfter(e.retryAfter);
 if(e.status===400&&/\bsession\b/i.test(String(body??'').slice(0,500)))return Object.assign(failure('UPSTREAM_HTTP','Remote provider rejected the session (HTTP 400).'),{status:400,reason:'session'});
 if(e.status===429)return Object.assign(failure('RATE_LIMITED','Remote provider rate limit reached.'),{status:429,...(retryAfter?{retryAfter}:{})});
 if(e.status===402)return remoteRefusal('quota','Remote provider requires payment or its quota is exhausted (HTTP 402).',402);
 if(e.status===401||e.status===403)return remoteRefusal('auth','Remote provider refused authorization (HTTP '+e.status+').',e.status);
 return Object.assign(failure('UPSTREAM_HTTP','Remote provider rejected the request (HTTP '+e.status+').'),{status:e.status,...(retryAfter?{retryAfter}:{})});
}
// JSON-RPC errors and tool error results share one classifier over a bounded text prefix.
// Quota and payment exhaustion is checked first: such messages often also say "rate
// limit exceeded" or carry 429, but waiting will not help, so they are not retryable.
function remoteTextFailure(text,status,data,fallback){
 const t=String(text??'').slice(0,500);
 if(status===402||/quota|payment|billing|credits?\b|usage limit|plan limit|insufficient (?:funds|balance)/i.test(t))return remoteRefusal('quota','Remote provider reported an exhausted quota or required payment.');
 if(status===429||/rate.?limit|too many requests|throttl/i.test(t)){const retryAfter=remoteRetryAfter(data?.retry_after??data?.retryAfter);return Object.assign(failure('RATE_LIMITED','Remote provider rate limit reached.'),{status:429,...(retryAfter?{retryAfter}:{})});}
 if(status===401||status===403||/unauthori[sz]ed|forbidden|authenticat|api.?key|access denied|not authori[sz]ed/i.test(t))return remoteRefusal('auth','Remote provider reported an authorization failure.');
 return fallback(t);
}
function rpcMessage(raw,id){
 const candidates=raw.trim().startsWith('{')?[json(raw)]:raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).flatMap(l=>{try{return [JSON.parse(l.slice(5))];}catch{return [];}});
 const result=candidates.find(x=>x.id===id);
 if(!result)throw Object.assign(failure('RPC_FAILED','Remote MCP returned no matching response.'),{reason:'protocol'});
 if(result.error){
  const {message,code,data}=result.error&&typeof result.error==='object'?result.error:{};
  const status=[401,402,403,429].includes(data?.status)?data.status:[401,402,403,429].includes(code)?code:undefined;
  throw remoteTextFailure(message,status,data,t=>Object.assign(failure('RPC_FAILED','Remote MCP returned an error.'),/\bsession\b/i.test(t)?{reason:'session'}:{}));
 }
 return result.result;
}
const REMOTE_SESSION_TTL_MS=10*60*1000;
const remoteSessions=new Map();
export function clearRemoteSessionCache(){remoteSessions.clear();}
// Only a rejected or unknown session warrants a new handshake: HTTP 404/410, a 400
// naming the session, or a JSON-RPC error naming it. Generic 400s, protocol errors
// (no matching response) and tool, quota, auth and rate-limit failures do not: the
// server received the call, and re-initializing would send it again.
const sessionRejected=e=>e?.code==='UPSTREAM_HTTP'&&([404,410].includes(e.status)||e.reason==='session')||e?.code==='RPC_FAILED'&&e.reason==='session';
function decodeRemoteToolResult(result){
 if(!result)throw failure('REMOTE_TOOL_FAILED','Remote provider tool reported failure.');
 if(result.isError){
  const text=(Array.isArray(result.content)?result.content:[]).filter(x=>x?.type==='text').map(x=>String(x.text)).join('\n');
  throw remoteTextFailure(text,undefined,undefined,()=>failure('REMOTE_TOOL_FAILED','Remote provider tool reported failure.'));
 }
 if(result.structuredContent)return result.structuredContent;
 const text=(result.content||[]).filter(x=>x.type==='text').map(x=>x.text).join('\n');
 try{return JSON.parse(text);}catch{return {text:text.slice(0,30000)};}
}
export async function remoteTool(base,name,args,{callTimeoutMs=12000}={}){
 const origin=new URL(base).origin;
 const makeSend=hdrs=>async(body)=>{
  let res;
  try{res=await httpText(base,{timeoutMs:body.method==='tools/call'?callTimeoutMs:12000,maxBytes:800000,method:'POST',headers:hdrs,body:JSON.stringify({jsonrpc:'2.0',...body}),pinnedOrigin:origin});}catch(e){throw remoteHttpFailure(e);}
  if(!res.ok)throw remoteHttpFailure(Object.assign(failure('UPSTREAM_HTTP','Provider rejected request.'),{status:res.status,retryAfter:res.headers.get('retry-after')||undefined}),res.text);
  return res;
 };
 const call=async send=>decodeRemoteToolResult(rpcMessage((await send({id:2,method:'tools/call',params:{name,arguments:args}})).text,2));
 const cached=remoteSessions.get(base);
 if(cached&&cached.expiresAt>Date.now()){
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':cached.protocolVersion,...(cached.sessionId?{'Mcp-Session-Id':cached.sessionId}:{})};
  try{return await call(makeSend(headers));}
  catch(e){
   if(!sessionRejected(e))throw e;
   // The server no longer accepts this session: hand-shake again, at most once per call.
   if(remoteSessions.get(base)===cached)remoteSessions.delete(base);
  }
 }
 const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
 const send=makeSend(headers);
 const init=await send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'tareq-search',version:'1.13.0'}}});
 const negotiated=rpcMessage(init.text,1)?.protocolVersion;
 if(!negotiated)throw failure('RPC_FAILED','Missing protocol version.');
 headers['MCP-Protocol-Version']=negotiated;
 const sessionId=init.headers.get('mcp-session-id')||null;
 if(sessionId)headers['Mcp-Session-Id']=sessionId;
 await send({method:'notifications/initialized'});
 // Cache once initialized, so a tool-level failure does not force the next call to re-handshake.
 const session={protocolVersion:negotiated,sessionId,expiresAt:Date.now()+REMOTE_SESSION_TTL_MS};
 if(sessionId){
  if(!remoteSessions.has(base)&&remoteSessions.size>=8)remoteSessions.delete(remoteSessions.keys().next().value);
  remoteSessions.set(base,session);
 }
 try{return await call(send);}
 catch(e){if(sessionRejected(e)&&remoteSessions.get(base)===session)remoteSessions.delete(base);throw e;}
}
export async function youSearch(env,{query,limit=10}){
 const value=await remoteTool('https://api.you.com/mcp/free','you-search',{query,count:limitOf(limit),extraction:'none'});
 const data=value.results||value;
 const rows=[...(data.web||[]),...(data.news||[])];
 if(!Array.isArray(data.web)&&!Array.isArray(data.news))throw failure('INVALID_RESPONSE','YOU.COM response does not contain search results.');
 return {provider:'you_free',results:rows.slice(0,limitOf(limit)).flatMap(r=>{try{const url=publicUrl(r.url),cited=safeCitedUrl(r.url);return [{url,...(cited!==url?{original_urls:[cited]}:{}),title:String(r.title||'').slice(0,300),content:String(r.description||r.snippets?.join(' ')||'').slice(0,1500),published_date:r.published_date||null}];}catch{return [];}}),retrieved_at:now()};
}
export async function archiveSearch(env,args){
 const {url,provider='both',limit=10}=args;
 if(args.cursor&&provider==='wayback')throw failure('INVALID_ARGUMENT','Common Crawl continuation cannot be used with Wayback-only searches.');
 const target=publicUrl(url),n=limitOf(limit);
 const wayback=async()=>{
  const results=[],errors=[];
  try{
   // A negative CDX limit returns the newest captures (a positive one the oldest); one extra row detects truncation.
   const source=endpoint('https://web.archive.org/cdx/search/cdx',{url:target.replace(/^https?:\/\//,''),output:'json',filter:'statuscode:200',limit:-(n+1)});
   const page=await fetchPage(env,{url:source,max_chars:50000},{timeoutMs:9000,maxBytes:800000});if(page.truncated||page.extraction!=="text")throw failure("INVALID_RESPONSE","Wayback CDX response is truncated or not raw text.");const rows=json(page.content);
   if(!Array.isArray(rows))throw failure('INVALID_RESPONSE','Unexpected Wayback index.');
   let capped=false;
   if(rows.length){
    const header=rows[0];if(!Array.isArray(header)||!['timestamp','original','statuscode'].every(k=>header.includes(k)))throw failure('INVALID_RESPONSE','Wayback index header missing required fields.');
    const t=header.indexOf('timestamp'),u=header.indexOf('original'),s=header.indexOf('statuscode'),m=header.indexOf('mimetype'),d=header.indexOf('digest');
    const seen=new Set(),data=rows.slice(1).sort((a,b)=>String(a?.[t]).localeCompare(String(b?.[t])));capped=data.length>n;
    for(const row of capped?data.slice(-n):data){
     if(!Array.isArray(row)||!/^\d{14}$/.test(row[t])||String(row[s])!=='200')continue;
     try{const original=publicUrl(row[u]),key=row[t]+' '+original;if(seen.has(key))continue;seen.add(key);results.push({provider:'wayback',url:original,capture_at:row[t],status:'200',mime:m>=0?row[m]:null,digest:d>=0?row[d]:null,archive_url:'https://web.archive.org/web/'+row[t]+'/'+row[u],source_url:source,index_method:'cdx'});}catch{}
    }
   }
   return {results,errors,coverage:{mode:'cdx',complete:!capped,selection:'newest',requested_limit:n,limit_reached:capped}};
  }catch(e){errors.push({provider:'wayback',endpoint:'cdx',...providerError(e)});if(!retryableArchive(e))return{results,errors,coverage:{mode:'unavailable',complete:false}};}
  try{return{results:await waybackAvailable(read,target),errors,coverage:{mode:'availability',complete:false,maximum_captures:1}};}
  catch(e){errors.push({provider:'wayback',endpoint:'availability',...providerError(e)});return{results,errors,coverage:{mode:'unavailable',complete:false}};}
 };
 const crawl=()=>commonCrawlSearch(read,target,args);
 const jobs=[];if(provider!=='common_crawl'&&!args.cursor)jobs.push(['wayback',wayback()]);if(provider!=='wayback')jobs.push(['common_crawl',crawl()]);
 const completed=await Promise.all(jobs.map(async([name,p])=>[name,await p]));
 const results=completed.flatMap(([,r])=>r.results),errors=completed.flatMap(([,r])=>r.errors),coverage=Object.fromEntries(completed.map(([name,r])=>[name,r.coverage]));
 if(args.include_content){for(const capture of results.filter(r=>r.provider==='common_crawl').slice(0,args.content_limit||1)){try{capture.page=await extractWarc(read,capture,args.max_chars||6000);}catch(e){capture.content_error=providerError(e);errors.push({provider:'common_crawl',endpoint:'warc',...providerError(e)});}}}
 return boundArchiveResult({target,results,errors,coverage,partial:errors.length>0||completed.some(([,r])=>!r.coverage.complete),retrieved_at:now(),note:'CDX canonical URL capture indexes; availability provides at most one closest snapshot. Direct CDXJ fallback searches bounded official index byte ranges. Use next_cursor for Common Crawl continuation. include_content retrieves bounded archived response text from WARC references.'});
}
const DOC_MAX_HOURS=90*24;
// GDELT DOC reports throttling and query errors as plain-text HTTP 200 bodies.
// Use the same classifier for transport health and the provider's typed error.
function gdeltThrottle(raw){
 const text=String(raw||'').trim();
 if(text&&!/^[{[<]/.test(text)&&text.length<2000&&/limit requests to one every/i.test(text))return {status:429,retryAfter:String(+/one every (\d+) seconds?/i.exec(text)?.[1]||5)};
}
function gdeltDoc(raw){
 const text=String(raw||'').trim();
 if(text&&!/^[{[<]/.test(text)&&text.length<2000){
  const throttle=gdeltThrottle(text);if(throttle)throw Object.assign(failure('RATE_LIMITED','GDELT DOC rate limit reached.'),throttle);
  throw failure('INVALID_ARGUMENT','GDELT rejected the query: '+text.replace(/\s+/g,' ').slice(0,200));
 }
 return json(raw);
}
// time_range (day|week|month|year) is the shared name used by the search tools; timespan stays the exact form.
const GDELT_RANGE=Object.freeze({day:'24h',week:'7d',month:'31d',year:'52w'});
// One canonical English language name for DOC and every fallback. GAL compares the
// requested value with record codes only after mapping the record code to a name,
// so a raw "fr" would silently drop records tagged "fra" or "French".
const gdeltLanguage=language=>language?(/^[A-Za-z]{2,3}$/.test(language)?languageNames.of(language.toLowerCase()):language).toLowerCase():undefined;
// Each fallback states the caller's restrictions. RSS cannot filter by language, so
// with a language it is skipped (FALLBACK_UNSUPPORTED_QUERY) and returns no rows.
const gdeltFallback=(body,{language,timespan},languageApplied=true)=>({...body,partial:true,coverage:{...body.coverage,requested_timespan:timespan,language_filter:language||null,...(language?{language_filter_applied:languageApplied}:{})}});
export async function gdeltNews(env,{query,language:requestedLanguage,time_range,timespan=GDELT_RANGE[time_range]||'7d',limit=15,search_in='auto',batches}){
 if(!/^[1-9]\d{0,2}[hdw]$/.test(timespan))throw failure('INVALID_ARGUMENT','Timespan must be positive hours, days or weeks.');
 if(batches&&['doc','metadata','fast'].includes(search_in))throw failure('INVALID_ARGUMENT','Explicit batches require auto or body_ngrams mode.');
 const language=gdeltLanguage(requestedLanguage),restrictions={language,timespan};
 if(search_in==='body_ngrams'||batches)return gdeltNgrams(read,{query,language,timespan,limit,batches});
 if(search_in==='metadata'){const data=await gdeltGal(read,{query,language,timespan,limit},{code:'DOC_NOT_REQUESTED'});return gdeltFallback({...data,errors:data.errors.filter(e=>!(e.endpoint==='doc'&&e.code==='DOC_NOT_REQUESTED'))},restrictions);}
 const n=limitOf(limit,50),q=query+(language?' sourcelang:'+language:'');
 // DOC searches a rolling three-month window; longer requests are clamped and reported as partial.
 const span=/^(\d+)([hdw])$/.exec(timespan),clamped=+span[1]*{h:1,d:24,w:168}[span[2]]>DOC_MAX_HOURS,docSpan=clamped?DOC_MAX_HOURS/24+'d':timespan;
 try{
  const raw=gdeltDoc((await read(endpoint('https://api.gdeltproject.org/api/v2/doc/doc',{query:q,mode:'artlist',format:'json',sort:'datedesc',timespan:docSpan,maxrecords:n}),{timeoutMs:search_in==='fast'?5000:12000,maxBytes:search_in==='fast'?262144:800000,...(search_in==='fast'?{pinnedOrigin:'https://api.gdeltproject.org'}:{}),classifyText:gdeltThrottle})).text);
  const articles=Array.isArray(raw?.articles)?raw.articles:raw&&typeof raw==='object'&&!Array.isArray(raw)&&!Object.keys(raw).length?[]:null;
  if(!articles)throw failure('INVALID_RESPONSE','GDELT response lacks articles.');
  const capped=articles.length>=n,clauses=simpleRankingClauses(query),collector=newsCollector(clauses,n);
  for(const r of articles.slice(0,n)){try{collector.add({url:publicUrl(r.url),title:r.title,seen_at:r.seendate,language:r.language,source_country:r.sourcecountry,domain:r.domain});}catch{}}
  return {provider:'gdelt',attribution:'The GDELT Project',attribution_url:'https://www.gdeltproject.org/',results:collector.results(),...((clamped||capped)?{partial:true}:{}),coverage:{mode:'doc',ranking:clauses.length?'title_clause_overlap':'upstream_order',duplicates_suppressed:collector.duplicates,complete:!clamped&&!capped,limit_reached:capped,truncated:capped,requested_timespan:timespan,...(clamped?{effective_timespan:docSpan,timespan_clamped:true}:{})},retrieved_at:now(),note:'GDELT seen_at is an observation timestamp, not confirmed publication time.'+(clamped?' DOC covers only the most recent three months; the requested timespan was clamped.':'')};
 }catch(e){if((!bulkFallback(e)&&!(search_in==='fast'&&['RESPONSE_TOO_LARGE','REDIRECT_DENIED'].includes(e?.code)))||search_in==='doc')throw e;
   // Fast mode reads one bounded RSS sample and never waits on dataset files.
   if(search_in==='fast')return gdeltFallback(await gdeltFastRss(read,{query,language,timespan,limit:n},e),restrictions,!language);
   let body;try{body=await gdeltNgrams(read,{query,language,timespan,limit:n,batches,max_batches:2,reserve_ms:15000});}catch(ng){body={results:[],errors:[{provider:'gdelt',endpoint:'ngrams',...providerError(ng)}]};}
   if(body.results.length)return gdeltFallback({...body,errors:[{provider:'gdelt',endpoint:'doc',...providerError(e)},...body.errors]},restrictions);
   const metadata=await gdeltGal(read,{query,language,timespan,limit:n},e);return gdeltFallback({...metadata,errors:[metadata.errors[0],...body.errors,...metadata.errors.slice(1)],body_search_coverage:body.coverage||null},restrictions);}
}
export async function crossrefVerify(env,{doi,query,limit=10}){
 if(!doi&&!query)throw failure('INVALID_ARGUMENT','Provide a DOI or a query.');
 const normalized=doi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i,'').trim();
 const base='https://api.crossref.org/works';
 const url=normalized?base+'/'+encodeURIComponent(normalized):endpoint(base,{'query.bibliographic':query,rows:limitOf(limit)});
 const message=json((await read(url,{headers:{Accept:'application/json'}})).text).message;
 const rows=normalized?[message]:message?.items;
 if(!Array.isArray(rows)||rows.some(r=>!r))throw failure('INVALID_RESPONSE','Unexpected Crossref metadata.');
 return {provider:'crossref',results:rows.map(r=>{const updates=r['updated-by']||[],updatesTo=r['update-to']||[];return {doi:r.DOI,url:r.URL,title:r.title?.[0],published:r.published,updates,updates_to:updatesTo,retraction_indicated:[...updates,...updatesTo].some(x=>/retract/i.test(String(x.type||x['update-type']||'')))};}),retrieved_at:now(),note:'Crossref incorporates Retraction Watch metadata. No reported update is not proof that a work is unretracted; inspect linked notices.'};
}
export async function validateCitation(env,{url,quote}){
 const target=publicUrl(url),needle=quoteNorm(quote);
 const jsShell=text=>text.length<3000&&/(?:enable|requires?|turn on) javascript|javascript (?:is )?(?:required|disabled)|<noscript/i.test(text);
 const viaPassages=async()=>{
  const v=await verifyPassages(env,{url:target,query:String(quote||'').trim().slice(0,500)||'source',quote,max_passages:2});
  const inTitle=!!needle&&quoteNorm(v.title).includes(needle);
  const inBody=v.quote_status==='present_in_extracted_text';
  return {url:target,quote_found:inBody||inTitle,matched_in:inBody?'body':inTitle?'title':null,retrieved_at:v.retrieved_at,scope:'retrieved page title and body only',semantic_support:'not_assessed',extraction:v.extraction,source_truncated:Boolean(v.source_truncated),absence_conclusive:false,source_flags:v.source_flags,quarantined:v.source_flags.length>0,extraction_provenance:v.extraction_provenance,note:'Missing quote may be due to extraction or truncation; exact presence does not establish entailment.'};
 };
 if(/\.pdf(?:$|[?#])/i.test(target))return viaPassages();
 let page;
 try{page=await fetchPage(env,{url:target,max_chars:50000});}
 catch(e){
  if(LEGAL_RESTRICTION_STATUSES.includes(e?.status))throw Object.assign(failure('SOURCE_ACCESS_RESTRICTED','Origin refused access (HTTP '+e.status+'); no reader fallback is attempted for authentication, payment, authorization or legal restrictions.'),{status:e.status});
  if(e?.code==='PDF_CONTENT'||e?.code==='PAGE_EMPTY')return viaPassages();
  throw e;
 }
 if(blockedEvidence(page)||jsShell(page.content))return viaPassages();
 const content=quoteNorm(page.content),title=quoteNorm(page.title);
 const inBody=!!needle&&content.includes(needle),inTitle=!!needle&&title.includes(needle);
 const flags=injectionIndicators(String(page.title||'')+'\n'+page.content);
 return {url:target,quote_found:inBody||inTitle,matched_in:inBody?'body':inTitle?'title':null,retrieved_at:now(),scope:'retrieved page title and body only',semantic_support:'not_assessed',extraction:page.extraction,source_truncated:Boolean(page.truncated||page.source_truncated),absence_conclusive:false,source_flags:flags,quarantined:flags.length>0,note:'Missing quote may be due to extraction or truncation; exact presence does not establish entailment.'};
}
export const SPECIALIZED={...OFFICIAL,...VERTICALS,you_free_search:youSearch,archive_search:archiveSearch,gdelt_news:gdeltNews,crossref_verify:crossrefVerify,validate_citation:validateCitation};
export const SPECIALIZED_HOSTS={...OFFICIAL_HOSTS,...VERTICAL_HOSTS,'api.you.com':'you_free','web.archive.org':'wayback','archive.org':'wayback_availability','index.commoncrawl.org':'common_crawl','data.commoncrawl.org':'common_crawl_data','api.gdeltproject.org':'gdelt','data.gdeltproject.org':'gdelt_data','api.crossref.org':'crossref'};
