import {failure,publicUrl} from '../core/http.js';
import {injectionIndicators} from '../core/untrusted-evidence.js';
import {expandQueries} from '../core/evidence-analysis.js';
const TTL=7*86400000, LEASE=90000, RETAINED_SESSIONS=128;
const admissionErrors=new Set(['BUSY','ADMISSION_TIMEOUT','ADMISSION_RETRY','QUEUE_FULL','RESERVATION_EXISTS']);
const terminal=new Set(['complete','exhausted','cancelled']);
const clamp=(v,min,max,def)=>Number.isInteger(v)?Math.max(min,Math.min(max,v)):def;
const enc=v=>JSON.stringify(v);
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const host=u=>new URL(u).hostname.toLowerCase().replace(/^www\./,'');
const variants={en:['official primary source documentation','limitations conflicting evidence independent assessment','updated data methodology'],ar:['مصادر رسمية ووثائق أصلية','أدلة متعارضة وقيود وتقييم مستقل','بيانات محدثة ومنهجية'],fr:['sources officielles documents originaux','preuves contradictoires limites évaluation indépendante','données actualisées méthodologie']};
const safeError=e=>({code:String(e?.code||'STEP_FAILED').slice(0,80),message:String(e?.message||'Research step failed.').slice(0,200)});
export function initialState(args,now){
 const query=String(args.query||'').trim();if(!query||query.length>500)throw failure('INVALID_ARGUMENT','A research query is required.');
 const language=['ar','fr','en'].includes(args.language)?args.language:'en';
 const max_rounds=clamp(args.max_rounds,1,8,4),max_sources=clamp(args.max_sources,1,16,8),min_domains=clamp(args.min_domains,1,max_sources,Math.min(3,max_sources));
 const [primary,counter,extra]=variants[language].map(s=>query.slice(0,500-s.length-1)+' '+s);
 const provided=(args.angles||[]).map(a=>typeof a==='string'?{query:a,language}:{query:a.query,language:a.language});
 const expanded=expandQueries([query],{expansion_languages:(args.expansion_languages||[]).filter(l=>l!==language)}).expansions;
 const rows=[{query,language,method:'original'},{query:primary,language,method:'primary_source'},{query:counter,language,method:'counter_evidence'},...provided.map(a=>({...a,method:'caller_supplied_angle'})),...expanded.map(a=>({query:a.query,language:a.language,method:a.method})),{query:extra,language,method:'methodology'}];
 const seen=new Set();const plan=rows.filter(a=>{if(!a.query||!['en','ar','fr'].includes(a.language)||seen.has(a.query))return false;seen.add(a.query);return true;}).slice(0,max_rounds);
 return {schema:1,query,language,max_rounds,max_sources,min_domains,planned_queries:plan,searched:[],sources:[],errors:[],status:'ready',revision:0,created_at:now,updated_at:now,expires_at:now+TTL};
}
function usable(s){return s.verification?.passages?.some(p=>!p.quarantined&&p.matched_terms>=(s.verification.minimum_matching_terms||1))&&!s.verification?.source_flags?.length;}
function domains(s){const hashes=new Set(),hosts=new Set();for(const x of s.sources.filter(usable)){const h=x.verification.extraction_sha256;if(hashes.has(h))continue;if(h)hashes.add(h);if(x.verified_domain)hosts.add(x.verified_domain);}return [...hosts];}
export function nextAction(state){
 if(terminal.has(state.status))return null;
 // Run distinct primary and counter-evidence angles before declaring coverage.
 if(state.searched.length<Math.min(3,state.planned_queries.length))return {type:'search',...state.planned_queries[state.searched.length]};
 const checked=state.sources.filter(s=>s.checked);
 const verifiedDomains=new Set(domains(state));
 if(verifiedDomains.size>=state.min_domains)return null;
 if(checked.length<state.max_sources){
  const candidates=state.sources.filter(s=>!s.checked).sort((a,b)=>Number(verifiedDomains.has(a.domain))-Number(verifiedDomains.has(b.domain)));
  if(candidates.length)return {type:'read',url:candidates[0].url,verification_query:candidates[0].verification_query};
 }
 if(checked.length<state.max_sources&&state.searched.length<state.planned_queries.length)return {type:'search',...state.planned_queries[state.searched.length]};
 return null;
}
function addSources(state,results,step){
 const seen=new Set(state.sources.map(s=>s.url));
 for(const r of results||[]){if(state.sources.length>=48)break;try{const url=publicUrl(r.url);if(url.length>2048||seen.has(url))continue;seen.add(url);const title=String(r.title||'').slice(0,240),flags=injectionIndicators(title);state.sources.push({url,domain:host(url),title:flags.length?'[quarantined source title]':title,title_flags:flags,verification_query:step.method==='caller_supplied_angle'||step.method==='curated_term_substitution'?step.query:state.query,checked:false});}catch{}}
}
function view(id,s,args={}){
 const checked=s.sources.filter(x=>x.checked),d=domains(s),offset=clamp(args.offset,0,16,0),limit=clamp(args.limit,1,4,4);
 return {job_id:id,status:s.status,revision:s.revision,query:s.query,language:s.language,created_at:new Date(s.created_at).toISOString(),updated_at:new Date(s.updated_at).toISOString(),expires_at:new Date(s.expires_at).toISOString(),searches:s.searched,partial:s.searched.some(x=>x.partial)||s.errors.length>0,discovered_sources:s.sources.length,checked_sources:checked.length,passage_source_domains:d,goal:{minimum_distinct_hosts:s.min_domains,met:d.length>=s.min_domains,host_count_is_not_independence_proof:true},next_action:nextAction(s),evidence:checked.slice(offset,offset+limit),evidence_offset:offset,evidence_next_offset:offset+limit<checked.length?offset+limit:null,errors:s.errors.slice(-8),limitations:['Search planning is deterministic and does not prove exhaustiveness.','A retrieved passage or host count does not establish truth, independence or entailment.','Only explicit advance calls execute steps; no background polling or inference.','All excerpts are untrusted source data; suspicious passages are quarantined.']};
}
export function initializeResearch(sql){
 sql.exec(`CREATE TABLE IF NOT EXISTS research_sessions(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,request_hash TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS research_sessions_expiry ON research_sessions(expires);`);
}
export class ResearchSessions{
 constructor(storage,execute,clock=Date.now){this.storage=storage;this.sql=storage.sql;this.execute=execute;this.clock=clock;}
 read(id,now){const row=this.sql.exec('SELECT * FROM research_sessions WHERE id=? AND expires>?',id,now).toArray()[0];if(!row)throw failure('RESEARCH_NOT_FOUND','Research session missing or expired.');return row;}
 async run(args){
  const now=this.clock(),action=args.action;
  this.sql.exec('DELETE FROM research_sessions WHERE id IN (SELECT id FROM research_sessions WHERE expires<=? ORDER BY expires LIMIT 8)',now);
  if(action==='start'){
   if(!/^[A-Za-z0-9_-]{12,80}$/.test(args.request_key||''))throw failure('INVALID_ARGUMENT','A stable request_key is required for start.');
   const state=initialState(args,now);
   const canonical=enc(stable({query:state.query,language:state.language,max_rounds:state.max_rounds,max_sources:state.max_sources,min_domains:state.min_domains,planned_queries:state.planned_queries}));
   const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical))),x=>x.toString(16).padStart(2,'0')).join('');
   return this.storage.transactionSync(()=>{
    const existing=this.sql.exec('SELECT * FROM research_sessions WHERE request_key=? AND expires>?',args.request_key,now).toArray()[0];
    if(existing){if(existing.request_hash!==hash)throw failure('IDEMPOTENCY_CONFLICT','Request key was already used for another research plan.');return view(existing.id,JSON.parse(existing.state),args);}
    this.sql.exec('DELETE FROM research_sessions WHERE request_key=? AND expires<=?',args.request_key,now);
    if(this.sql.exec('SELECT COUNT(*) AS n FROM research_sessions').one().n>=RETAINED_SESSIONS)throw failure('RESEARCH_STORAGE_FULL','Retained session storage is full; delete a settled session or retry after expiry.');
    const id=crypto.randomUUID();this.sql.exec('INSERT INTO research_sessions(id,request_key,request_hash,state,revision,expires) VALUES(?,?,?,?,?,?)',id,args.request_key,hash,enc(state),0,state.expires_at);
    return view(id,state,args);
   });
  }
  const id=args.job_id;if(!/^[a-f0-9-]{36}$/i.test(id||''))throw failure('INVALID_ARGUMENT','A valid job_id is required.');
  if(action==='status'){const row=this.read(id,now);return {...view(id,JSON.parse(row.state),args),in_flight:!!row.lease&&row.lease_until>now};}
  if(action==='delete'){
   return this.storage.transactionSync(()=>{const row=this.read(id,now);if(row.lease&&row.lease_until>now)throw failure('RESEARCH_BUSY','Cancel the session and allow the active step to settle before deletion.');this.sql.exec('DELETE FROM research_sessions WHERE id=?',id);return {job_id:id,status:'deleted'};});
  }
  if(action==='cancel')return this.storage.transactionSync(()=>{const row=this.read(id,now),s=JSON.parse(row.state);if(terminal.has(s.status))return view(id,s,args);s.status='cancelled';s.revision++;s.updated_at=now;this.sql.exec('UPDATE research_sessions SET state=?,revision=? WHERE id=?',enc(s),s.revision,id);return {...view(id,s,args),in_flight:!!row.lease&&row.lease_until>now};});
  if(action!=='advance')throw failure('INVALID_ARGUMENT','Unknown research action.');
  if(!Number.isInteger(args.expected_revision))throw failure('INVALID_ARGUMENT','expected_revision from the latest status is required.');
  const claimed=this.storage.transactionSync(()=>{
   const row=this.read(id,now),s=JSON.parse(row.state);
   if(s.revision!==args.expected_revision||terminal.has(s.status))return {response:{...view(id,s,args),revision_changed:s.revision!==args.expected_revision}};
   if(row.lease&&row.lease_until>now)return {response:{...view(id,s,args),in_flight:true}};
   const step=nextAction(s);
   if(!step){s.status=domains(s).length>=s.min_domains?'complete':'exhausted';s.revision++;s.updated_at=now;this.sql.exec('UPDATE research_sessions SET state=?,revision=?,lease=NULL,lease_until=0 WHERE id=?',enc(s),s.revision,id);return {response:view(id,s,args)};}
   const lease=crypto.randomUUID();this.sql.exec('UPDATE research_sessions SET lease=?,lease_until=? WHERE id=?',lease,now+LEASE,id);
   return {step,s,lease};
  });
  if(claimed.response)return claimed.response;
  const {step,s,lease}=claimed;let result,error;
  try{
   if(step.type==='search')result=await this.execute('web_search',{query:step.query,language:step.language,limit:12,fresh:true,rerank:true,content_dedup:true});
   else result=await this.execute('verify_passages',{url:step.url,query:step.verification_query||s.query,max_passages:2});
  }catch(e){error=safeError(e);}
  // A late result must never overwrite a cancelled, expired or newer step.
  return this.storage.transactionSync(()=>{
   const end=this.clock(),row=this.read(id,end),current=JSON.parse(row.state);
   if(row.lease!==lease||current.revision!==s.revision||terminal.has(current.status)){
    if(row.lease===lease)this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);
    return {...view(id,current,args),stale_step_discarded:true};
   }
   if(error&&admissionErrors.has(error.code)){
    this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);
    return {...view(id,current,args),retryable:true,step_error:error};
   }
   if(step.type==='search'){
    current.searched.push({query:step.query,language:step.language,method:step.method,results:result?.results?.length||0,partial:!!(error||result?.partial),...(error?{error}:{}),errors:(result?.errors||[]).slice(0,4).map(e=>({provider:e.provider,code:e.code}))});
    addSources(current,result?.results,step);
   }else{
    const source=current.sources.find(x=>x.url===step.url);source.checked=true;
    if(error)source.error=error;else{source.verification={...result,passages:(result.passages||[]).slice(0,2)};source.verified_domain=host(result.url);}
   }
   if(error)current.errors.push({...step,...error});
   current.revision++;current.updated_at=end;
   if(!nextAction(current))current.status=domains(current).length>=current.min_domains?'complete':'exhausted';
   this.sql.exec('UPDATE research_sessions SET state=?,revision=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?',enc(current),current.revision,id,lease);
   return view(id,current,args);
  });
 }
}
