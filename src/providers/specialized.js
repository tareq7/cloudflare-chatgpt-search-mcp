import {OFFICIAL,OFFICIAL_HOSTS} from './official.js';
import {httpText,publicUrl,failure} from '../core/http.js';
import {fetchPage} from '../search.js';

const now=()=>new Date().toISOString();
const limitOf=(n,cap=20)=>Math.max(1,Math.min(cap,n||10));
const err=(e)=>({code:e?.code||'PROVIDER_FAILED',...(Number.isInteger(e?.status)?{http_status:e.status}:{})});
function endpoint(base,params){const u=new URL(base);for(const [k,v] of Object.entries(params))if(v!=null)u.searchParams.set(k,String(v));return u.href;}
async function read(url,opts={}){
 const res=await httpText(url,{timeoutMs:12000,maxBytes:800000,...opts});
 if(!res.ok)throw Object.assign(failure('UPSTREAM_HTTP','Provider rejected request.'),{status:res.status,retryAfter:res.headers.get('retry-after')||undefined});
 return res;
}
function json(raw){try{return JSON.parse(raw);}catch{throw failure('INVALID_RESPONSE','Provider did not return valid JSON.');}}
function rpcMessage(raw,id){
 const candidates=raw.trim().startsWith('{')?[json(raw)]:raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).flatMap(l=>{try{return [JSON.parse(l.slice(5))];}catch{return [];}});
 const result=candidates.find(x=>x.id===id);
 if(!result||result.error)throw failure('RPC_FAILED','Remote MCP returned an error or no matching response.');
 return result.result;
}
export async function remoteTool(base,name,args,{callTimeoutMs=12000}={}){
 const origin=new URL(base).origin, headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
 const send=(body)=>read(base,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...body}),pinnedOrigin:origin,...(body.method==='tools/call'?{timeoutMs:callTimeoutMs}:{})});
 const init=await send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'tareq-search',version:'1.8.0'}}});
 const negotiated=rpcMessage(init.text,1)?.protocolVersion;
 if(!negotiated)throw failure('RPC_FAILED','Missing protocol version.');
 headers['MCP-Protocol-Version']=negotiated;
 if(init.headers.get('mcp-session-id'))headers['Mcp-Session-Id']=init.headers.get('mcp-session-id');
 await send({method:'notifications/initialized'});
 const result=rpcMessage((await send({id:2,method:'tools/call',params:{name,arguments:args}})).text,2);
 if(!result||result.isError)throw failure('REMOTE_TOOL_FAILED','Remote provider tool reported failure.');
 if(result.structuredContent)return result.structuredContent;
 const text=(result.content||[]).filter(x=>x.type==='text').map(x=>x.text).join('\n');
 try{return JSON.parse(text);}catch{return {text:text.slice(0,30000)};}
}
export async function youSearch(env,{query,limit=10}){
 const value=await remoteTool('https://api.you.com/mcp/free','you-search',{query,count:limitOf(limit),extraction:'none'});
 const data=value.results||value;
 const rows=[...(data.web||[]),...(data.news||[])];
 if(!Array.isArray(data.web)&&!Array.isArray(data.news))throw failure('INVALID_RESPONSE','YOU.COM response does not contain search results.');
 return {provider:'you_free',results:rows.slice(0,limitOf(limit)).flatMap(r=>{try{return [{url:publicUrl(r.url),title:String(r.title||'').slice(0,300),content:String(r.description||r.snippets?.join(' ')||'').slice(0,1500),published_date:r.published_date||null}];}catch{return [];}}),retrieved_at:now()};
}
export async function archiveSearch(env,{url,provider='both',limit=10,collection}){
 const target=publicUrl(url),n=limitOf(limit),results=[],errors=[];
 if(provider!=='common_crawl')try{
  const rows=json((await read(endpoint('https://web.archive.org/cdx/search/cdx',{url:target,output:'json',fl:'timestamp,original,statuscode,mimetype,digest',filter:'statuscode:200',collapse:'timestamp:8',limit:n}))).text);
  if(!Array.isArray(rows))throw failure('INVALID_RESPONSE','Unexpected Wayback index.');
  for(const [timestamp,original,status,mime,digest] of rows.slice(1,n+1)){try{results.push({provider:'wayback',url:publicUrl(original),capture_at:timestamp,status,mime,digest,archive_url:'https://web.archive.org/web/'+timestamp+'/'+original});}catch{}}
 }catch(e){errors.push({provider:'wayback',...err(e)});}
 if(provider!=='wayback')try{
  const index=collection||json((await read('https://index.commoncrawl.org/collinfo.json')).text)?.[0]?.id;
  if(!/^CC-MAIN-\d{4}-\d{2}$/.test(index||''))throw failure('INVALID_COLLECTION','Specify a valid Common Crawl collection.');
  const response=await read(endpoint('https://index.commoncrawl.org/'+index+'-index',{url:target,output:'json',filter:'status:200',limit:n}));
  for(const line of response.text.trim().split(/\r?\n/).filter(Boolean).slice(0,n)){const r=json(line);try{results.push({provider:'common_crawl',url:publicUrl(r.url),capture_at:r.timestamp,collection:index,digest:r.digest,warc_file:r.filename,offset:r.offset,length:r.length});}catch{}}
 }catch(e){errors.push({provider:'common_crawl',...err(e)});}
 return {target,results,errors,partial:errors.length>0,retrieved_at:now(),note:'Exact URL capture indexes; Common Crawl returns WARC references, not full archived page content.'};
}
export async function gdeltNews(env,{query,language,timespan='7d',limit=15}){
 const q=query+(language?' sourcelang:'+language:'');
 const raw=json((await read(endpoint('https://api.gdeltproject.org/api/v2/doc/doc',{query:q,mode:'artlist',format:'json',sort:'datedesc',timespan,maxrecords:limitOf(limit,50)}))).text);
 if(!Array.isArray(raw.articles))throw failure('INVALID_RESPONSE','GDELT response lacks articles.');
 return {provider:'gdelt',results:raw.articles.flatMap(r=>{try{return [{url:publicUrl(r.url),title:r.title,seen_at:r.seendate,language:r.language,source_country:r.sourcecountry,domain:r.domain}];}catch{return [];}}).slice(0,limitOf(limit,50)),retrieved_at:now(),note:'GDELT seen_at is an observation timestamp, not confirmed publication time.'};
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
 const target=publicUrl(url),page=await fetchPage(env,{url:target,max_chars:50000,render_js:false});
 const normalize=s=>String(s||'').normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
 const content=normalize(page.content),title=normalize(page.title),needle=normalize(quote);
 return {url:target,quote_found:!!needle&&(content.includes(needle)||title.includes(needle)),matched_in:needle&&content.includes(needle)?'body':needle&&title.includes(needle)?'title':null,retrieved_at:now(),scope:'retrieved page title and body only',semantic_support:'not_assessed',note:'Missing quote may be due to extraction or truncation; exact presence does not establish entailment.'};
}
export const SPECIALIZED={...OFFICIAL,you_free_search:youSearch,archive_search:archiveSearch,gdelt_news:gdeltNews,crossref_verify:crossrefVerify,validate_citation:validateCitation};
export const SPECIALIZED_HOSTS={...OFFICIAL_HOSTS,'api.you.com':'you_free','web.archive.org':'wayback','index.commoncrawl.org':'common_crawl','api.gdeltproject.org':'gdelt','api.crossref.org':'crossref'};
