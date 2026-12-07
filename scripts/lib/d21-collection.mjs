// D21 collection orchestration: turns the portable manifest into an ordered
// request plan, dispatches each planned request through an injected backend (a
// direct provider adapter or a remote MCP tool call) and exports the recorded
// data in the replay format that replay-ingest.mjs accepts unchanged.
//
// Nothing here opens a connection. Every backend takes an injected transport
// and there is no default; the only transports shipped are the synthetic one
// (d21-synthetic-transport.mjs) and the fakes in the tests.
//
// Fail closed, before dispatch: every run holds the exclusive lock of the
// shared budget journal (d21-budget-journal.mjs) for its whole duration, so
// concurrent runs cannot share a budget snapshot. Under that lock, before the
// first request, every provider's entitlement is checked and the whole plan's
// declared cost must fit the remaining budget; otherwise the run is refused
// and nothing is dispatched. Each request then re-checks its entitlement and
// reserves its declared cost, persisted before dispatch. A refused request
// never reaches the transport and stops the run. Nothing is retried: a
// request that may have been charged is charged at its reservation and never
// sent again, and a plan already dispatched cannot be run again. After
// dispatch the reservation is settled with the usage the transport metered;
// unknown usage, or usage above the reservation, aborts the run.
//
// Brave stays aggregate counts only: its results are reduced to counts as
// soon as they are parsed and no URL, title or text is kept. Titles and
// snippets of other providers are kept in memory only as Jina rerank input for
// the same query, then dropped; records keep URLs. The collector never emits a
// relevance label: judgments come from an existing judged source at export.
import {validateManifest,validateUsage,validatePlans,checkBudgets,strictKeys,PROVIDER_POLICY,USAGE_FIELDS,D21_SPLITS} from './benchmark-manifest.mjs';
import {ingestReplay,REPLAY_ORIGINS,BRAVE_AGGREGATE_FIELDS} from './replay-ingest.mjs';
import {stableJson,sha256} from './replay.mjs';
import {openBudgetJournal} from './d21-budget-journal.mjs';
import {registrableDomain} from '../../src/core/source-identity.js';

export const BACKEND_KINDS=Object.freeze(['direct','remote_mcp']);
// Search providers answer a query; a reranker orders the candidates another
// ranked search provider returned for the same query.
export const PROVIDER_ROLE=Object.freeze({brave:'search',tavily:'search',jina:'rerank'});
const MAX_RERANK_DOCUMENTS=16,MAX_DOCUMENT_CHARS=1500,MAX_URL=2048;
// Direct adapters: a symbolic endpoint and the request parameters. The
// transport owns the endpoint address and credentials; nothing here does.
// Result caps follow each API's limits.
const rows=path=>body=>path.reduce((v,k)=>v?.[k],body);
export const DIRECT_ADAPTERS=Object.freeze({
 brave:Object.freeze({endpoint:'brave.web_search',max_results:20,params:r=>({q:r.query,count:r.max_results}),rows:rows(['web','results'])}),
 tavily:Object.freeze({endpoint:'tavily.search',max_results:20,params:r=>({query:r.query,max_results:r.max_results,search_depth:'basic'}),rows:rows(['results'])}),
 jina:Object.freeze({endpoint:'jina.rerank',max_results:MAX_RERANK_DOCUMENTS,params:r=>({query:r.query,documents:r.documents,top_n:Math.min(r.max_results,r.documents.length)}),rows:rows(['results'])}),
});
// Remote MCP tools of this server, with the limits of their input schemas
// (src/server.js, src/tavily/register.js).
export const REMOTE_MCP_TOOLS=Object.freeze({
 brave:Object.freeze({tool:'brave_search',max_results:20,args:r=>({query:r.query,count:r.max_results})}),
 tavily:Object.freeze({tool:'tavily_search',max_results:20,args:r=>({query:r.query,max_results:r.max_results})}),
 jina:Object.freeze({tool:'jina_rerank',max_results:MAX_RERANK_DOCUMENTS,args:r=>({query:r.query,documents:r.documents,top_n:Math.min(r.max_results,r.documents.length)})}),
});
const CAPS={direct:DIRECT_ADAPTERS,remote_mcp:REMOTE_MCP_TOOLS};

const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const HEX64=/^[0-9a-f]{64}$/;
// Only IDs that look like IDs are echoed; anything else is withheld.
const safeId=v=>typeof v==='string'&&/^[\w.-]{1,100}$/.test(v)?v:'(withheld)';
const zero=()=>Object.fromEntries(USAGE_FIELDS.map(k=>[k,0]));
const addUsage=(a,b)=>{for(const k of USAGE_FIELDS)a[k]+=b[k];return a;};
// A usage vector with every counter stated: integers for counts, a finite
// number for cost. Unknown is never zero.
function usageVector(v,where,fail){
 strictKeys(v,USAGE_FIELDS,where,fail);
 for(const k of USAGE_FIELDS){
  if(!Object.hasOwn(v,k))fail(where+' is missing '+k+' (unknown usage is never treated as zero)');
  const x=v[k];
  if(typeof x!=='number'||!Number.isFinite(x)||x<0||(k!=='cost_usd'&&!Number.isInteger(x)))fail(where+' '+k+' is unknown or unparseable');
 }
 return Object.fromEntries(USAGE_FIELDS.map(k=>[k,v[k]]));
}
const isUsage=v=>{try{usageVector(v,'usage',m=>{throw new Error(m);});return true;}catch{return false;}};

// ---- Request plan ----------------------------------------------------------

const CONFIG_KEYS=['schema','kind','description','providers'];
const PROVIDER_KEYS=['provider','backend','max_results','candidates_from','cost_per_request','entitlement'];
const planFail=m=>{throw new Error('Invalid D21 request plan: '+m);};

function normalizeProviders(config,manifest){
 strictKeys(config,CONFIG_KEYS,'provider config',planFail);
 if(config.schema!==1)planFail('provider config schema must be 1');
 if(config.kind!=='d21-provider-config')planFail('provider config kind must be d21-provider-config');
 const list=config.providers,names=Array.isArray(list)?list.map(p=>p?.provider):[];
 if(!Array.isArray(list)||new Set(names).size!==names.length||names.length!==manifest.providers.length||!manifest.providers.every(p=>names.includes(p)))planFail('provider config must declare each manifest provider exactly once ('+manifest.providers.join(', ')+')');
 const seen=[];
 return list.map((p,i)=>{
  strictKeys(p,PROVIDER_KEYS,'provider '+i,planFail);
  const name=p.provider,where='provider '+name;
  if(!BACKEND_KINDS.includes(p.backend))planFail(where+' backend must be one of '+BACKEND_KINDS.join(', '));
  const cap=CAPS[p.backend][name].max_results;
  if(!Number.isInteger(p.max_results)||p.max_results<1||p.max_results>cap)planFail(where+' max_results must be an integer 1..'+cap+' for the '+p.backend+' backend');
  // A reranker needs a ranked search provider earlier in the order; Brave
  // cannot be one, because none of its results are kept.
  const candidates=p.candidates_from??null;
  if(PROVIDER_ROLE[name]==='rerank'){
   if(!seen.includes(candidates)||PROVIDER_ROLE[candidates]!=='search'||PROVIDER_POLICY[candidates].data!=='ranked_urls')planFail(where+' candidates_from must name a ranked search provider listed before it');
  }else if(candidates!==null)planFail(where+' is a search provider and takes no candidates_from');
  const cost=validateUsage(p.cost_per_request,name,where+' cost_per_request',planFail);
  // Each counter the provider is metered on must be declared as a real cost.
  for(const k of PROVIDER_POLICY[name].counters)if(k!=='cost_usd'&&cost[k]<1)planFail(where+' cost_per_request leaves metered counter '+k+' undeclared (0); declare the upstream cost of one request');
  if(!Object.hasOwn(p,'entitlement'))planFail(where+' entitlement is not declared (unknown plan state)');
  validatePlans({[name]:p.entitlement},[name],planFail);
  seen.push(name);
  return {provider:name,backend:p.backend,max_results:p.max_results,candidates_from:candidates,
   cost_per_request:Object.fromEntries(USAGE_FIELDS.map(k=>[k,cost[k]])),entitlement:{plan:p.entitlement.plan,paygo:p.entitlement.paygo}};
 });
}

// Pure and deterministic: the same manifest, config and splits always give the
// same bytes. Splits default to dev; holdout is planned only when asked for.
export function buildRequestPlan(manifestInput,config,{splits=['dev']}={}){
 const {manifest}=validateManifest(manifestInput);
 if(!Array.isArray(splits)||!splits.length||splits.some(s=>!D21_SPLITS.includes(s)))planFail('splits must be chosen from '+D21_SPLITS.join(', '));
 const chosen=D21_SPLITS.filter(s=>splits.includes(s));
 const providers=normalizeProviders(config,manifest);
 const requests=[],totals=zero();
 for(const q of manifest.queries.filter(q=>chosen.includes(q.split)))for(const p of providers){
  requests.push({seq:requests.length+1,query_id:q.id,query_sha256:q.sha256,language:q.language,split:q.split,provider:p.provider,backend:p.backend,max_results:p.max_results,candidates_from:p.candidates_from,reserve:{...p.cost_per_request}});
  addUsage(totals,p.cost_per_request);
 }
 // The declared costs of the whole plan must fit the budgets before anything runs.
 checkBudgets(totals,manifest.budgets);
 const plan={schema:1,kind:'d21-request-plan',manifest:{benchmark:manifest.benchmark,version:manifest.version,content_sha256:manifest.content_sha256},
  splits:chosen,budgets:{...manifest.budgets},providers,planned_totals:totals,requests};
 plan.plan_sha256=sha256(stableJson(plan));
 return plan;
}

// A plan is accepted only if rebuilding it from the manifest and its own
// provider declarations gives exactly the same content.
export function verifyPlan(manifestInput,plan){
 strictKeys(plan,['schema','kind','manifest','splits','budgets','providers','planned_totals','requests','plan_sha256'],'plan',planFail);
 if(!Array.isArray(plan.providers))planFail('plan providers must be an array');
 const rebuilt=buildRequestPlan(manifestInput,{schema:1,kind:'d21-provider-config',providers:plan.providers},{splits:plan.splits});
 if(stableJson(rebuilt)!==stableJson(plan))planFail('plan does not match the manifest and its declared providers (edited, reordered or stale plan_sha256)');
 return rebuilt;
}

// ---- Budget ledger ---------------------------------------------------------

// Reservations against the manifest budgets, one outstanding at a time.
// Prior usage already charged to the budgets must be stated; there is no default.
export function createBudgetLedger(budgets,prior){
 const fail=m=>{throw new Error('D21 budget ledger: '+m);};
 if(prior===undefined)fail('prior usage must be stated (use all zeros for a fresh budget)');
 const committed=usageVector(prior,'prior usage',fail),spent=zero();
 checkBudgets(committed,budgets);
 const limit=k=>budgets['max_'+k];
 let held=null;
 return Object.freeze({
  // Returns a hold, or null when the reservation would exceed any budget.
  reserve(cost){
   if(held)fail('a reservation is still outstanding');
   const c=usageVector(cost,'reservation',fail);
   if(USAGE_FIELDS.some(k=>committed[k]+c[k]>limit(k)))return null;
   held=Object.freeze({cost:c});
   return held;
  },
  // Charges the actual usage. Above the reservation it is still charged, so
  // the overrun is on record, and then fails closed.
  settle(hold,actual){
   if(!hold||hold!==held)fail('no outstanding reservation to settle');
   held=null;
   // Unknown actual usage is charged at the full reservation, then fails closed.
   let a;try{a=usageVector(actual,'actual usage',fail);}catch(e){addUsage(committed,hold.cost);addUsage(spent,hold.cost);throw e;}
   addUsage(committed,a);addUsage(spent,a);
   const over=USAGE_FIELDS.filter(k=>a[k]>hold.cost[k]);
   if(over.length)fail('actual usage exceeds the reservation for '+over.join(', '));
  },
  spent:()=>({...spent}),
  remaining:()=>Object.fromEntries(USAGE_FIELDS.map(k=>[k,limit(k)-committed[k]])),
 });
}

// ---- Backends --------------------------------------------------------------
// dispatch({query,max_results,documents?}) resolves to {usage,rows} or
// {usage,error_class}; a throwing transport is classified by the collector.

const status2xx=s=>Number.isInteger(s)&&s>=200&&s<300;
// Direct provider adapter. transport.send({provider,endpoint,params}) resolves to
// {status,body,usage}: the transport meters the usage of the one upstream
// request it made.
export function createDirectBackend(provider,transport){
 const adapter=DIRECT_ADAPTERS[provider];
 if(!adapter)throw new Error('No direct adapter for provider '+safeId(provider));
 if(typeof transport?.send!=='function')throw new Error('createDirectBackend needs an injected transport with send(); there is no default network transport');
 return Object.freeze({kind:'direct',provider,async dispatch(request){
  const res=await transport.send({provider,endpoint:adapter.endpoint,params:adapter.params(request),signal:request.signal,idempotency_key:request.idempotency_key});
  if(!status2xx(res?.status))return {usage:res?.usage,error_class:'http_status'};
  return {usage:res.usage,rows:adapter.rows(res.body)};
 }});
}
// Remote MCP backend: one tool call per request. transport.callTool({name,arguments})
// resolves to {result,usage}, result being the MCP CallToolResult.
export function createRemoteMcpBackend(provider,transport){
 const tool=REMOTE_MCP_TOOLS[provider];
 if(!tool)throw new Error('No remote MCP tool for provider '+safeId(provider));
 if(typeof transport?.callTool!=='function')throw new Error('createRemoteMcpBackend needs an injected transport with callTool(); there is no default network transport');
 return Object.freeze({kind:'remote_mcp',provider,async dispatch(request){
  const res=await transport.callTool({name:tool.tool,arguments:tool.args(request),signal:request.signal,idempotency_key:request.idempotency_key});
  if(res?.result?.isError===true)return {usage:res.usage,error_class:'tool_error'};
  return {usage:res?.usage,rows:res?.result?.structuredContent?.results};
 }});
}

// ---- Sanitizers ------------------------------------------------------------

function canonicalUrl(u){
 if(typeof u!=='string'||u.length>MAX_URL)return null;
 try{const p=new URL(u);return ['http:','https:'].includes(p.protocol)&&!p.username&&!p.password&&p.href.length<=MAX_URL?p.href:null;}catch{return null;}
}
const rowText=r=>[r?.title,r?.description??r?.content??r?.snippet].filter(x=>typeof x==='string'&&x.trim()).join('\n').slice(0,MAX_DOCUMENT_CHARS);
// Brave: counts only. The rows are read here and nothing derived from their
// URLs, titles or text leaves this function except two integers.
export function braveAggregate(list,maxResults){
 if(!Array.isArray(list))return null;
 const top=list.slice(0,maxResults),domains=new Set();
 for(const r of top){const u=canonicalUrl(r?.url);if(u){const h=registrableDomain(u);domains.add(h.registrable_domain||h.hostname);}}
 return {result_count:top.length,distinct_domain_count:domains.size};
}
// Ranked search providers: canonical, distinct http(s) URLs in provider order.
// Text is returned separately, for the rerank of the same query only.
function rankedUrls(list,maxResults){
 if(!Array.isArray(list))return null;
 const ranking=[],text=new Map();let dropped=0;
 for(const r of list){
  const u=canonicalUrl(r?.url);
  if(!u||text.has(u)){dropped++;continue;}
  if(ranking.length>=maxResults)break;
  ranking.push(u);text.set(u,rowText(r)||u);
 }
 return {ranking,dropped_results:dropped,candidates:ranking.slice(0,MAX_RERANK_DOCUMENTS).map(u=>({url:u,text:text.get(u)}))};
}
// Reranker: candidate indices ordered by score (ties by index), mapped back to
// the candidate URLs.
function reranked(list,candidates,maxResults){
 if(!Array.isArray(list))return null;
 const seen=new Set(),scored=[];let dropped=0;
 for(const r of list){
  if(!Number.isInteger(r?.index)||r.index<0||r.index>=candidates.length||!Number.isFinite(r.relevance_score)||seen.has(r.index)){dropped++;continue;}
  seen.add(r.index);scored.push(r);
 }
 scored.sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index);
 return {ranking:scored.slice(0,maxResults).map(r=>candidates[r.index].url),dropped_results:dropped};
}

// ---- Collector -------------------------------------------------------------

export const REQUEST_STATUSES=Object.freeze(['ok','error','refused','skipped','aborted']);
const REASONS=Object.freeze({ok:[null],error:['transport_error','request_timeout','http_status','tool_error','invalid_response'],refused:['budget_refused','entitlement_refused','entitlement_check_error'],skipped:['no_candidates','candidate_failed'],aborted:['usage_unknown','usage_exceeds_reservation']});
const USAGE_BASES=Object.freeze(['metered','reserved_unmetered']);
const RECORD_BASE=['seq','query_id','query_sha256','language','split','provider','backend','max_results','status','reason','latency_ms','reserved','actual','usage_basis'];
const COLLECTION_KEYS=['schema','kind','origin','recorded_at','manifest','plan_sha256','splits','budgets','entitlements','planned','status','halt','usage','requests'];

// The entitlement is asked for again before every dispatch, so a plan that
// changes mid-run (a trial ending, pay-as-you-go switched on) stops dispatch.
// It must be a known no-charge plan, paygo false, and the plan declared.
function entitled(entitlement,provider,declared){
 let s;try{s=entitlement(provider);}catch{return 'entitlement_check_error';}
 try{
  validatePlans({[provider]:s},[provider],m=>{throw new Error(m);});
  return s.plan===declared.plan&&s.paygo===false?null:'entitlement_refused';
 }catch{return 'entitlement_refused';}
}

export async function collect(manifestInput,plan,{backends,entitlement,priorUsage,clock,origin,recordedAt,journalPath,requestTimeoutMs=30000}={}){
 const {manifest,queries}=validateManifest(manifestInput);
 verifyPlan(manifest,plan);
 const fail=m=>{throw new Error('D21 collect: '+m);};
 if(!REPLAY_ORIGINS.includes(origin))fail('origin must be one of '+REPLAY_ORIGINS.join(', '));
 if(typeof recordedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(recordedAt)||!Number.isFinite(Date.parse(recordedAt)))fail('recordedAt must be an ISO timestamp');
 if(typeof entitlement!=='function')fail('an entitlement check is required: entitlement(provider) must return the current {plan, paygo}');
 if(typeof clock?.now!=='function')fail('a clock with now() is required');
 for(const p of plan.providers){
  const b=backends?.[p.provider];
  if(!b||b.provider!==p.provider||b.kind!==p.backend||typeof b.dispatch!=='function')fail('provider '+p.provider+' needs an injected '+p.backend+' backend');
 }
 if(!Number.isInteger(requestTimeoutMs)||requestTimeoutMs<1||requestTimeoutMs>120000)fail('invalid request timeout');
 // Every run, whatever its origin, reserves against the one shared journal of
 // its budget scope: an origin label cannot tell a real transport from a fake.
 if(typeof journalPath!=='string'||!journalPath.trim())fail('a shared durable budget journal (journalPath) is required for every run');
 const ledger=createBudgetLedger(plan.budgets,priorUsage);
 const declared=Object.fromEntries(plan.providers.map(p=>[p.provider,p.entitlement]));
 // Under the journal lock and before any dispatch: every provider's
 // entitlement is checked, and the whole plan must fit the remaining budget.
 // A refusal throws, nothing is dispatched and the journal is unchanged.
 const preflight=()=>{
  for(const p of plan.providers){
   const reason=entitled(entitlement,p.provider,declared[p.provider]);
   if(reason)throw Object.assign(new Error('D21 collect refused before dispatch: '+(reason==='entitlement_check_error'?'the entitlement check for '+p.provider+' failed or is unavailable (not a confirmed refusal)':'the entitlement of '+p.provider+' is not the declared no-charge plan with pay-as-you-go off')+' ('+reason+')'),{code:reason});
  }
 };
 const journal=openBudgetJournal(journalPath,plan,priorUsage,{preflight});
 try{
 // Candidate text for a pending rerank, by query; deleted once used.
 const candidates=new Map();
 const requests=[];let status='complete',halt=null;
 for(const e of plan.requests){
  const record=(fields,data={})=>{requests.push({seq:e.seq,query_id:e.query_id,query_sha256:e.query_sha256,language:e.language,split:e.split,provider:e.provider,backend:e.backend,max_results:e.max_results,
   latency_ms:null,reserved:null,actual:null,usage_basis:null,reason:null,...fields,...data});journal.record(orderRecord(requests.at(-1)));};
  const stop=(s,reason)=>{status=s;halt={seq:e.seq,reason};};
  const searches=PROVIDER_ROLE[e.provider]==='search'&&PROVIDER_POLICY[e.provider].data==='ranked_urls';
  const candidateKey=p=>e.query_id+'\0'+p;
  let docs=null;
  if(e.candidates_from){
   docs=candidates.get(candidateKey(e.candidates_from));candidates.delete(candidateKey(e.candidates_from));
   if(!docs?.length){record({status:'skipped',reason:docs?'no_candidates':'candidate_failed'});continue;}
  }
  const entitlementError=entitled(entitlement,e.provider,declared[e.provider]);
  if(entitlementError){record({status:'refused',reason:entitlementError});stop('halted',entitlementError);break;}
  const hold=ledger.reserve(e.reserve);
  if(!hold){record({status:'refused',reason:'budget_refused'});stop('halted','budget_refused');break;}
  const query=queries.get(e.query_id).query,started=clock.now();
  let out,thrown=false,timedOut=false,timer;
  // Persisted (fsync) before dispatch: a crash from here on leaves a pending
  // reservation that blocks every later run until it is reconciled.
  const idempotency_key=journal.reserve(e);
  const controller=new AbortController();
  try{
   const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{timedOut=true;controller.abort();reject(new Error('request timeout'));},requestTimeoutMs);});
   out=await Promise.race([backends[e.provider].dispatch({query,max_results:e.max_results,signal:controller.signal,idempotency_key,...(docs?{documents:docs.map(d=>d.text)}:{})}),timeout]);
  }catch{thrown=true;}finally{clearTimeout(timer);}

  const timing={latency_ms:clock.now()-started,reserved:{...hold.cost}};
  // A transport that threw cannot meter: the reservation is charged in full.
  if(thrown){ledger.settle(hold,hold.cost);record({status:'error',reason:timedOut?'request_timeout':'transport_error',...timing,actual:{...hold.cost},usage_basis:'reserved_unmetered'});if(searches)candidates.set(candidateKey(e.provider),null);if(timedOut){stop('halted','request_timeout');break;}continue;}
  // Unknown usage: the ledger charges the full reservation and throws; the run stops here.
  if(!isUsage(out?.usage)){try{ledger.settle(hold,out?.usage);}catch{}record({status:'aborted',reason:'usage_unknown',...timing,actual:{...hold.cost},usage_basis:'reserved_unmetered'});stop('aborted','usage_unknown');break;}
  const actual=usageVector(out.usage,'usage',fail);
  try{ledger.settle(hold,actual);}catch{record({status:'aborted',reason:'usage_exceeds_reservation',...timing,actual,usage_basis:'metered'});stop('aborted','usage_exceeds_reservation');break;}
  const metered={...timing,actual,usage_basis:'metered'};
  if(out.error_class){record({status:'error',reason:out.error_class,...metered});if(searches)candidates.set(candidateKey(e.provider),null);continue;}
  // Reduce the response to what may be kept, then let it go.
  if(PROVIDER_POLICY[e.provider].data==='aggregate_counts'){
   const aggregate=braveAggregate(out.rows,e.max_results);
   if(!aggregate){record({status:'error',reason:'invalid_response',...metered});continue;}
   record({status:'ok',...metered},{aggregate});
  }else{
   const r=docs?reranked(out.rows,docs,e.max_results):rankedUrls(out.rows,e.max_results);
   if(!r){record({status:'error',reason:'invalid_response',...metered});if(searches)candidates.set(candidateKey(e.provider),null);continue;}
   if(searches)candidates.set(candidateKey(e.provider),r.candidates);
   record({status:'ok',...metered},{ranking:r.ranking,dropped_results:r.dropped_results});
  }
 }
 const byProvider=Object.fromEntries(plan.providers.map(p=>[p.provider,plan.requests.filter(r=>r.provider===p.provider).length]));
 const collection={schema:1,kind:'d21-collection',origin,recorded_at:recordedAt,manifest:{...plan.manifest},plan_sha256:plan.plan_sha256,splits:[...plan.splits],budgets:{...plan.budgets},
  entitlements:Object.fromEntries(manifest.providers.map(p=>[p,{...declared[p]}])),
  planned:{requests:plan.requests.length,by_provider:byProvider,usage:{...plan.planned_totals}},
  status,halt,usage:{prior:usageVector(priorUsage,'prior usage',fail),spent:ledger.spent()},
  requests:requests.map(orderRecord)};
 journal.finish(collection);return collection;
 }finally{journal.close();}
}
const orderRecord=r=>{const o=Object.fromEntries(RECORD_BASE.map(k=>[k,r[k]]));for(const k of ['aggregate','ranking','dropped_results'])if(Object.hasOwn(r,k))o[k]=r[k];return o;};

// ---- Collection validation -------------------------------------------------

// Strict read-back of a collection file before export or report. Error
// messages name keys and IDs, never values.
export function validateCollection(manifestInput,c){
 const {manifest,queries}=validateManifest(manifestInput);
 const fail=m=>{throw new Error('Rejected D21 collection: '+m);};
 strictKeys(c,COLLECTION_KEYS,'collection',fail);
 if(c.schema!==1||c.kind!=='d21-collection')fail('schema must be 1 and kind d21-collection');
 if(!REPLAY_ORIGINS.includes(c.origin))fail('origin must be one of '+REPLAY_ORIGINS.join(', '));
 if(typeof c.recorded_at!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(c.recorded_at)||!Number.isFinite(Date.parse(c.recorded_at)))fail('recorded_at must be an ISO timestamp');
 strictKeys(c.manifest,['benchmark','version','content_sha256'],'collection manifest',fail);
 if(c.manifest.benchmark!==manifest.benchmark||c.manifest.version!==manifest.version||c.manifest.content_sha256!==manifest.content_sha256)fail('manifest identity does not match the D21 manifest');
 if(typeof c.plan_sha256!=='string'||!HEX64.test(c.plan_sha256))fail('plan_sha256 must be a SHA-256');
 if(!Array.isArray(c.splits)||!c.splits.length||stableJson(c.splits)!==stableJson(D21_SPLITS.filter(s=>c.splits.includes(s))))fail('splits must be an ordered selection of '+D21_SPLITS.join(', '));
 if(stableJson(c.budgets)!==stableJson(manifest.budgets))fail('budgets must be the manifest budgets');
 validatePlans(c.entitlements,manifest.providers,fail);
 strictKeys(c.planned,['requests','by_provider','usage'],'planned',fail);
 strictKeys(c.planned.by_provider,manifest.providers,'planned by_provider',fail);
 if(!Number.isInteger(c.planned.requests)||manifest.providers.some(p=>!Number.isInteger(c.planned.by_provider[p])||c.planned.by_provider[p]<0)||manifest.providers.reduce((s,p)=>s+c.planned.by_provider[p],0)!==c.planned.requests)fail('planned request counts are inconsistent');
 usageVector(c.planned.usage,'planned usage',fail);
 if(!['complete','halted','aborted'].includes(c.status))fail('status must be complete, halted or aborted');
 if(c.status==='complete'&&c.halt!==null)fail('a complete collection has no halt');
 if(c.status!=='complete'){
  strictKeys(c.halt,['seq','reason'],'halt',fail);
  const reasons=c.status==='halted'?[...REASONS.refused,'request_timeout']:REASONS.aborted;
  if(!Number.isInteger(c.halt.seq)||!reasons.includes(c.halt.reason)||c.requests?.at?.(-1)?.seq!==c.halt.seq||c.requests.at(-1).reason!==c.halt.reason)fail('halt must name the last request and why the run stopped');
 }
 strictKeys(c.usage,['prior','spent'],'usage',fail);
 const prior=usageVector(c.usage.prior,'prior usage',fail),spent=usageVector(c.usage.spent,'spent usage',fail);
 if(!Array.isArray(c.requests)||c.requests.length>c.planned.requests)fail('requests must be an array no longer than the plan');
 const expected=manifest.queries.filter(q=>c.splits.includes(q.split)).length;
 if(manifest.providers.some(p=>c.planned.by_provider[p]!==expected)||c.planned.requests!==expected*manifest.providers.length)fail('planned counts do not match manifest');
 if(c.status==='complete'&&c.requests.length!==c.planned.requests)fail('complete collection missing planned requests');
 const sum=zero(),pairs=new Set();let last=0;
 for(const [i,r] of c.requests.entries()){
  const where='request '+i,brave=PROVIDER_POLICY[r?.provider]?.data==='aggregate_counts';
  if(!isObject(r))fail(where+' must be an object');
  if(!manifest.providers.includes(r.provider))fail(where+': provider is not in the manifest allowlist');
  const data=r.status==='ok'?(brave?['aggregate']:['ranking','dropped_results']):[];
  if(brave)for(const k of Object.keys(r))if(!RECORD_BASE.includes(k)&&!data.includes(k))fail(where+' (Brave, aggregate counts only): unknown key; Brave records may not carry URLs, titles, snippets or other result text');
  strictKeys(r,[...RECORD_BASE,...data],where,fail);
  if(!Number.isInteger(r.seq)||r.seq!==last+1)fail(where+': seq must increase');
  last=r.seq;
  const q=queries.get(r.query_id);
  if(!q)fail(where+': unknown query id '+safeId(r.query_id));
  if(r.query_sha256!==q.sha256||r.language!==q.language||r.split!==q.split)fail(where+': query hash, language or split does not match the manifest for '+q.id);
  if(!c.splits.includes(q.split))fail(where+': query '+q.id+' is outside the collected splits');
  if(pairs.has(q.id+'\u0000'+r.provider))fail(where+': duplicate request for '+q.id+' and '+r.provider);
  pairs.add(q.id+'\u0000'+r.provider);
  if(!BACKEND_KINDS.includes(r.backend))fail(where+': backend must be one of '+BACKEND_KINDS.join(', '));
  if(!Number.isInteger(r.max_results)||r.max_results<1||r.max_results>CAPS[r.backend][r.provider].max_results)fail(where+': max_results out of range');
  if(!REQUEST_STATUSES.includes(r.status)||!REASONS[r.status].includes(r.reason))fail(where+': status or reason is not recognized');
  const dispatched=['ok','error','aborted'].includes(r.status);
  if(dispatched!==(r.latency_ms!==null)||(dispatched&&(typeof r.latency_ms!=='number'||!Number.isFinite(r.latency_ms)||r.latency_ms<0)))fail(where+': latency_ms must be a non-negative number exactly for dispatched requests');
  if(dispatched){usageVector(r.reserved,where+' reserved',fail);usageVector(r.actual,where+' actual',fail);if(!USAGE_BASES.includes(r.usage_basis))fail(where+': usage_basis must be one of '+USAGE_BASES.join(', '));addUsage(sum,r.actual);}
  else if(r.reserved!==null||r.actual!==null||r.usage_basis!==null)fail(where+': a request that was not dispatched has no usage');
  if(r.status==='ok'&&brave){
   strictKeys(r.aggregate,BRAVE_AGGREGATE_FIELDS,where+' Brave aggregate',fail);
   for(const k of BRAVE_AGGREGATE_FIELDS)if(!Number.isInteger(r.aggregate[k])||r.aggregate[k]<0)fail(where+' (Brave, aggregate counts only): aggregate '+k+' must be a non-negative integer');
   if(r.aggregate.distinct_domain_count>r.aggregate.result_count||r.aggregate.result_count>r.max_results)fail(where+' (Brave, aggregate counts only): aggregate counts are inconsistent');
  }else if(r.status==='ok'){
   if(!Array.isArray(r.ranking)||r.ranking.length>r.max_results||new Set(r.ranking).size!==r.ranking.length||r.ranking.some(u=>canonicalUrl(u)!==u))fail(where+': ranking must list distinct canonical http(s) URLs, at most max_results');
   if(!Number.isInteger(r.dropped_results)||r.dropped_results<0)fail(where+': dropped_results must be a non-negative integer');
  }
 }
 if(USAGE_FIELDS.some(k=>Math.abs(sum[k]-spent[k])>1e-9))fail('spent usage does not equal the sum of request usage');
 // An aborted run may have overrun; it is kept for audit, never exported.
 if(c.status!=='aborted')checkBudgets(addUsage({...prior},spent),manifest.budgets);
 return c;
}

// ---- Export ----------------------------------------------------------------

// Judgments are copied from an existing judged source (a replay or judged pool
// file); they are never produced from collected data. Self-declared human or
// independent provenance is refused: trusted labels go through a separately
// reviewed pool.
const LABEL_ORIGINS=Object.freeze(['synthetic_fixture','public_qrels']);
function judgmentSource(src,manifest,fail){
 if(!isObject(src)||!Object.hasOwn(src,'judgments'))fail('a judgments source is required (an existing synthetic_fixture or public_qrels judged source); the collector emits no labels');
 if(stableJson(src.manifest)!==stableJson({benchmark:manifest.benchmark,version:manifest.version,content_sha256:manifest.content_sha256}))fail('judgment source manifest mismatch');
 if(typeof src.license!=='string'||!src.license.trim())fail('judgment source license required');
 const hashes=new Map(manifest.queries.map(q=>[q.id,q.sha256]));
 const proof=new Map();
 for(const r of src.records||[])if(hashes.get(r.query_id)===r.query_sha256)proof.set(r.query_id,r.query_sha256);else fail('judgment source query hash mismatch');
 for(const q of src.queries||[]){const m=manifest.queries.find(x=>x.id===q.id);if(!m||m.query!==q.query||m.language!==q.language||m.split!==q.split)fail('judgment source query mismatch');proof.set(q.id,m.sha256);}
 if(src.judgment_origin==='independent_human')fail('self-declared independent human judgment provenance is unverified and refused; import trusted labels through a separately reviewed pool');
 if(!LABEL_ORIGINS.includes(src.judgment_origin))fail('judgment_origin of the judgments source must be one of '+LABEL_ORIGINS.join(', '));
 if(!Array.isArray(src.assessors)||!src.assessors.length)fail('the judgments source must declare at least one assessor');
 const ids=new Set();
 for(const [i,a] of src.assessors.entries()){
  strictKeys(a,['id','kind','independent'],'assessor '+i,fail);
  if(typeof a.id!=='string'||!/^[\w.-]{1,100}$/.test(a.id)||ids.has(a.id))fail('assessor '+i+' needs a distinct id');
  if(a.kind==='human'||a.independent!==false)fail('assessor '+safeId(a.id)+' declares human or independent provenance, which is unverified and refused');
  ids.add(a.id);
 }
 if(!Array.isArray(src.judgments))fail('the judgments source must carry a judgments array');
 for(const [i,j] of src.judgments.entries()){
  strictKeys(j,['query_id','document','assessor','grade'],'judgment '+i,fail);
  if(!proof.has(j.query_id))fail('judgment source missing query hash proof');
  if(!ids.has(j.assessor))fail('judgment '+i+' is by an undeclared assessor');
  if(!Number.isInteger(j.grade)||j.grade<0||j.grade>3)fail('judgment '+i+' grade must be an integer 0..3');
 }
 if(src.limitations!==undefined&&(!Array.isArray(src.limitations)||src.limitations.some(x=>typeof x!=='string'||!x.trim())))fail('limitations of the judgments source must be strings');
 return {license:src.license,judgment_origin:src.judgment_origin,assessors:src.assessors.map(a=>({id:a.id,kind:a.kind,independent:a.independent})),
  judgments:src.judgments.map(j=>({query_id:j.query_id,document:j.document,assessor:j.assessor,grade:j.grade})),limitations:[...(src.limitations||[])]};
}

// Builds a replay file in exactly the format replay-ingest.mjs accepts, from
// the allowed recorded fields only, and checks it with that ingest before
// returning it.
export function exportReplay(manifestInput,collectionInput,{judgments,k,rankingProvider,license,allowPartial=false,holdout=false}={}){
 const {manifest}=validateManifest(manifestInput);
 const c=validateCollection(manifest,collectionInput);
 const fail=m=>{throw new Error('D21 export refused: '+m);};
 if(c.status==='aborted')fail('the collection was aborted ('+c.halt.reason+' at request '+c.halt.seq+'); its accounting cannot be trusted');
 if(c.splits.includes('holdout')&&!holdout)fail('the collection includes the holdout split; export it only with an explicit holdout opt-in');
 const kept=r=>r.status==='ok'||(r.status==='skipped'&&r.reason==='no_candidates');
 const missing=c.requests.filter(r=>!kept(r)),unrecorded=c.planned.requests-c.requests.length;
 const partial=c.status!=='complete'||missing.length>0||unrecorded>0;
 if(partial&&!allowPartial)fail('the collection is partial ('+missing.length+' requests without data, '+unrecorded+' not reached); allow partial export to keep only the successful records');
 const labels=judgmentSource(judgments,manifest,fail);
 const records=c.requests.filter(kept).map(r=>{
  const base={query_id:r.query_id,query_sha256:r.query_sha256,provider:r.provider};
  // No candidates means an empty rerank: no request was made and nothing was spent.
  if(r.status==='skipped')return {...base,usage:zero(),ranking:[]};
  return PROVIDER_POLICY[r.provider].data==='aggregate_counts'?{...base,usage:{...r.actual},aggregate:{...r.aggregate}}:{...base,usage:{...r.actual},ranking:[...r.ranking]};
 });
 const ranked=manifest.providers.filter(p=>PROVIDER_POLICY[p].data==='ranked_urls');
 const covered=new Set(manifest.queries.filter(q=>c.splits.includes(q.split)&&ranked.every(p=>records.some(r=>r.query_id===q.id&&r.provider===p&&Array.isArray(r.ranking)))).map(q=>q.id));
 const scoped=labels.judgments.filter(j=>manifest.queries.some(q=>q.id===j.query_id&&c.splits.includes(q.split)));
 const excluded=[...new Set(scoped.filter(j=>!covered.has(j.query_id)).map(j=>j.query_id))].sort();
 if(excluded.length&&!partial)fail('missing ranked coverage for judged queries');
 if(license!==undefined&&license!==labels.license)fail('license must match judgment source license');
 const provider=rankingProvider??ranked.find(p=>PROVIDER_ROLE[p]==='search')??ranked[0];
 if(!ranked.includes(provider))fail('ranking_provider must be a ranked provider in the collection');
 const sizes=c.requests.filter(r=>ranked.includes(r.provider)).map(r=>r.max_results);
 const cutoff=k??(sizes.length?Math.min(...sizes):10);
 if(c.origin==='recorded'&&(typeof license!=='string'||!license.trim()))fail('a license must be stated for recorded provider data');
 const charged=zero();for(const r of missing)if(r.actual)addUsage(charged,r.actual);
 const limitations=[
  'Exported from a '+c.origin+' D21 collection recorded '+c.recorded_at+' (plan '+c.plan_sha256.slice(0,12)+'). Records carry only query IDs and hashes, providers, metered usage, canonical URLs for ranked providers and aggregate counts for Brave.',
  ...(c.origin==='synthetic_fixture'?['Collected through a synthetic or fake transport: rankings and counts are generated test values, not provider output.']:[]),
  'Relevance labels are copied unchanged from an existing '+labels.judgment_origin+' source; the collector emits no labels.',
  ...labels.limitations.map(x=>'Label source: '+x),
  ...(excluded.length?['Excluded judged queries lacking complete ranked coverage: '+excluded.join(', ')]:[]),
  ...(partial?['Partial collection: '+missing.length+' requests have no record ('+[...new Set(missing.map(r=>r.status+':'+r.reason))].sort().join(', ')+') and '+unrecorded+' planned requests were not reached. Usage charged to requests without a record '+JSON.stringify(charged)+' is in the collection, not in these records.']:[]),
 ];
 const replay={schema:1,kind:'d21-replay',manifest:{...c.manifest},origin:c.origin,license:license??labels.license,recorded_at:c.recorded_at,
  plans:Object.fromEntries(manifest.providers.map(p=>[p,{...c.entitlements[p]}])),ranking_provider:provider,k:cutoff,judgment_origin:labels.judgment_origin,
  limitations,assessors:labels.assessors,judgments:scoped.filter(j=>covered.has(j.query_id)),records};
 ingestReplay(manifest,replay,{splits:c.splits});
 return replay;
}
