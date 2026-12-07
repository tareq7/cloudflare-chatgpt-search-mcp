import {failure,publicUrl} from '../core/http.js';
import {abortError,throwIfAborted} from '../core/cancellation.js';
import {injectionIndicators} from '../core/untrusted-evidence.js';
import {expandQueries} from '../core/evidence-analysis.js';
import {queryTerms,evidenceTokens} from './passages.js';
import {sourcePriority} from '../core/source-kind.js';
import {priorityForQueries,PRIORITY_POLICY} from './source-priority.js';
import {independenceUnit} from '../core/source-identity.js';
const MAX_ROUNDS=8,TTL=7*86400000, LEASE=90000, RETAINED_SESSIONS=128;
// A further step of a multi-step advance starts only with at least this much of the request deadline left.
const MIN_STEP_MS=10000;
const admissionErrors=new Set(['BUSY','ADMISSION_TIMEOUT','ADMISSION_RETRY','QUEUE_FULL','RESERVATION_EXISTS','PROVIDER_RECOVERING']);
const terminal=new Set(['complete','exhausted','cancelled']);
const clamp=(v,min,max,def)=>Number.isInteger(v)?Math.max(min,Math.min(max,v)):def;
const enc=v=>JSON.stringify(v);
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const host=u=>new URL(u).hostname.toLowerCase().replace(/^www\./,'');
const variants={en:['official primary source documentation','limitations conflicting evidence independent assessment','updated data methodology'],ar:['مصادر رسمية ووثائق أصلية','أدلة متعارضة وقيود وتقييم مستقل','بيانات محدثة ومنهجية'],fr:['sources officielles documents originaux','preuves contradictoires limites évaluation indépendante','données actualisées méthodologie']};
const safeError=e=>({code:String(e?.code||'STEP_FAILED').slice(0,80),message:String(e?.message||'Research step failed.').slice(0,200)});
// Translation/language substitution never produces an angle the caller declared.
const translatedMethods=new Set(['curated_term_substitution','caller_supplied_translation']);
const isTranslated=x=>translatedMethods.has(x?.method)||!!x?.merged_methods?.some(m=>translatedMethods.has(m));
const isCallerAngle=x=>x?.method==='caller_supplied_angle'||!!x?.merged_methods?.includes('caller_supplied_angle');
// First occurrence of a query text wins and keeps its position. With mergeRoles
// (opt-in sessions only) a duplicate that involves the counter-evidence role is
// folded into one entry that keeps method 'counter_evidence' in either order,
// recording the absorbed roles in merged_methods. Without it the historical
// drop-the-later-duplicate behavior is unchanged.
export function dedupePlanRows(rows,{mergeRoles=false}={}){
 const kept=new Map(),out=[];
 for(const a of rows){
  if(!a.query||!['en','ar','fr'].includes(a.language))continue;
  const prior=kept.get(a.query);
  if(!prior){kept.set(a.query,a);out.push(a);continue;}
  if(!mergeRoles)continue;
  const roles=new Set([prior.method,...(prior.merged_methods||[]),a.method,...(a.merged_methods||[])]);
  if(!roles.has('counter_evidence'))continue;
  roles.delete('counter_evidence');
  if(!roles.size)continue;
  const merged={...prior,method:'counter_evidence',merged_methods:[...roles]};
  kept.set(a.query,merged);out[out.indexOf(prior)]=merged;
 }
 return out;
}
function planState(args,now,{legacy=false,callerFirst=true}={}){
 const query=String(args.query||'').trim();if(!query||query.length>500)throw failure('INVALID_ARGUMENT','A research query is required.');
 const language=['ar','fr','en'].includes(args.language)?args.language:'en';
 const provided=(args.angles||[]).map(a=>typeof a==='string'?{query:a,language}:{query:a?.query,language:a?.language});
 if(!legacy&&(provided.length>4||provided.some(a=>typeof a.query!=='string'||!a.query.trim()||a.query.length>500||!['ar','fr','en'].includes(a.language))))throw failure('INVALID_ARGUMENT','Supply at most four valid caller research angles.');
 // Options are validated first so the round budget can reserve a search for every
 // explicit objective and the opt-in counter-evidence run. Without objectives or
 // opt-in this is the historical original-plus-angles requirement.
 const options=plannerOptions(args,{legacy});
 const requiredRounds=new Set([query,...provided.filter(a=>a.query&&['ar','fr','en'].includes(a.language)).map(a=>a.query)]).size+options.objectives.length+(options.stop_when_sufficient?1:0);
 if(!legacy&&requiredRounds>MAX_ROUNDS)throw failure('INVALID_ARGUMENT','The original query, caller angles, objectives'+(options.stop_when_sufficient?' and counter-evidence search':'')+' need '+requiredRounds+' research rounds, above the maximum of '+MAX_ROUNDS+'.');
 const max_rounds=clamp(args.max_rounds,1,MAX_ROUNDS,legacy?4:Math.max(4,requiredRounds)),max_sources=clamp(args.max_sources,1,16,8),min_domains=clamp(args.min_domains,1,max_sources,Math.min(3,max_sources));
 if(!legacy&&args.max_rounds!==undefined&&max_rounds<requiredRounds)throw failure('INVALID_ARGUMENT','max_rounds must fit the original query, every distinct caller angle, every distinct objective and the counter-evidence search (stop_when_sufficient); '+requiredRounds+' required, got '+max_rounds+'.');
 const [primary,counter,extra]=variants[language].map(s=>query.slice(0,500-s.length-1)+' '+s);
 const expanded=expandQueries([query],{expansion_languages:(args.expansion_languages||[]).filter(l=>l!==language)}).expansions;
 const original={query,language,method:'original'},angles=provided.map(a=>({...a,method:'caller_supplied_angle'})),fixed=[{query:primary,language,method:'primary_source'},{query:counter,language,method:'counter_evidence'}];
 // Opt-in sessions must always plan counter-evidence inside the round budget, so it precedes the primary-source template.
 const ordered=options.stop_when_sufficient?[fixed[1],fixed[0]]:fixed;
 const rows=[original,...(callerFirst?[...angles,...ordered]:[...ordered,...angles]),...expanded.map(a=>({query:a.query,language:a.language,method:a.method})),{query:extra,language,method:'methodology'}];
 const fullPlan=dedupePlanRows(rows,{mergeRoles:options.stop_when_sufficient&&!legacy});
 const state={schema:2,query,language,max_rounds,max_sources,min_domains,planned_queries:fullPlan.slice(0,max_rounds),searched:[],sources:[],errors:[],status:'ready',revision:0,created_at:now,updated_at:now,expires_at:now+TTL};
 // Optional fields are added only when requested so existing schema-2 state,
 // stored identities and default planning remain byte-for-byte compatible.
 if(options.objectives.length)state.objectives=options.objectives;
 if(options.stop_when_sufficient||options.batch_reads)state.options={...(options.stop_when_sufficient?{stop_when_sufficient:true}:{}),...(options.batch_reads?{batch_reads:true}:{})};
 return {state,provided,fullPlan,options};
}
// Caller objectives are user-authored coverage targets. They may generate one
// bounded follow-up search each, never source-derived query text.
function plannerOptions(args,{legacy=false}={}){
 if(legacy)return {objectives:[],stop_when_sufficient:false,batch_reads:false};
 const raw=args.objectives===undefined?[]:args.objectives;
 if(!Array.isArray(raw)||raw.length>4)throw failure('INVALID_ARGUMENT','Supply at most four research objectives.');
 const seen=new Set(),objectives=[];
 for(const item of raw){
  const text=typeof item==='string'?item.trim():'';
  if(!text||text.length>300)throw failure('INVALID_ARGUMENT','Each research objective must be a non-empty string of at most 300 characters.');
  const terms=queryTerms(text);
  if(!terms.length)throw failure('INVALID_ARGUMENT','Each research objective needs at least one searchable term.');
  if(seen.has(text))continue;seen.add(text);objectives.push({objective:text,terms});
 }
 if(args.stop_when_sufficient!==undefined&&typeof args.stop_when_sufficient!=='boolean')throw failure('INVALID_ARGUMENT','stop_when_sufficient must be a boolean.');
 if(args.batch_reads!==undefined&&typeof args.batch_reads!=='boolean')throw failure('INVALID_ARGUMENT','batch_reads must be a boolean.');
 return {objectives,stop_when_sufficient:args.stop_when_sufficient===true,batch_reads:args.batch_reads===true};
}
export function initialState(args,now){return planState(args,now).state;}
function startIdentity(args,plan){
 const s=plan.state;
 // Preserve every caller input, including angles/expansions outside a clipped
 // generated template tail. Future planner ordering cannot alias another request.
 // New optional inputs are included only when supplied, keeping identities of
 // previously stored requests stable while distinguishing new opt-in requests.
 return {version:1,query:s.query,language:s.language,max_rounds:s.max_rounds,max_sources:s.max_sources,min_domains:s.min_domains,angles:plan.provided,expansion_languages:args.expansion_languages||[],...(plan.options.objectives.length?{objectives:plan.options.objectives.map(o=>o.objective)}:{}),...(plan.options.stop_when_sufficient?{stop_when_sufficient:true}:{}),...(plan.options.batch_reads?{batch_reads:true}:{})};
}
const hashStart=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(enc(stable(value))))),x=>x.toString(16).padStart(2,'0')).join('');
const legacyIdentity=s=>({query:s.query,language:s.language,max_rounds:s.max_rounds,max_sources:s.max_sources,min_domains:s.min_domains,planned_queries:s.planned_queries});
async function verifyExistingStart(row,args,now){
 const stored=JSON.parse(row.state);
 if(stored.start_request){
  const identity=startIdentity(args,planState(args,now));
  if(await hashStart(identity)!==row.request_hash)throw failure('IDEMPOTENCY_CONFLICT','Request key was already used for another research request.');
  return;
 }
 // Prior schema2 rows retained only the clipped generated plan, not the original
 // caller request. Rebuild both historical orderings without changing that row.
 // A saturated prefix can hide old caller angles. Preserve historical
 // same-key replay and expose that ambiguity without rewriting the old plan.
 // Legacy rows predate objectives and early exit, so they cannot match them.
 const requested=plannerOptions(args);
 const conflicting=[...(requested.objectives.length?['objectives']:[]),...(requested.stop_when_sufficient?['stop_when_sufficient']:[]),...(requested.batch_reads?['batch_reads']:[])];
 if(conflicting.length)throw Object.assign(failure('IDEMPOTENCY_CONFLICT','Request key was already used for a legacy research plan created without: '+conflicting.join(', ')+'.'),{details:{conflicting_options:conflicting}});
 const candidates=[planState(args,now,{legacy:true,callerFirst:false}),planState(args,now,{legacy:true,callerFirst:true})];
 const matches=[];
 for(const candidate of candidates)if(await hashStart(legacyIdentity(candidate.state))===row.request_hash)matches.push(candidate);
 if(!matches.length)throw failure('IDEMPOTENCY_CONFLICT','Request key was already used for another research plan.');
 // Only caller inputs matter: clipping a generated template does not hide
 // an explicit caller angle. A legacy hash cannot prove omitted inputs.
 // Return the stored job ID for safe recovery and label the weaker identity.
 return 'legacy_plan_match_only';
}
function usable(s){return s.verification?.passages?.some(p=>!p.quarantined&&p.matched_terms>=(s.verification.minimum_matching_terms||1))&&!s.verification?.source_flags?.length;}
const candidateDomain=(state,x)=>optedIn(state)?independenceUnit(x.url)||x.domain:x.domain;
// Preserve a compact authority signal at discovery time, without retaining the
// untrusted snippet. Older stored candidates, and priorities stored under
// another scoring policy, are rescored from their title and URL.
const candidatePriority=(state,x)=>Number.isFinite(x.verification_priority)&&x.verification_priority_policy===PRIORITY_POLICY?x.verification_priority:priorityForQueries(x,[state.query,x.verification_query,x.verification_priority_query]).score;
const compareSourceQuality=(state,a,b)=>candidatePriority(state,b)-candidatePriority(state,a)||(b.search_rank_score||0)-(a.search_rank_score||0)||sourcePriority(b.domain)-sourcePriority(a.domain);
function domains(s){const hashes=new Set(),hosts=new Set(),useUnit=optedIn(s);for(const x of s.sources.filter(usable)){const h=x.verification.extraction_sha256;if(hashes.has(h))continue;if(h)hashes.add(h);const d=useUnit?(independenceUnit(x.verification?.url||x.url)||x.verified_domain):x.verified_domain;if(d)hosts.add(d);}return [...hosts];}
// Only original user query tokens and fixed localized suffixes may generate
// automatic search queries. Source text is never reinterpreted as instructions.
// Match inflected forms only as an advisory lexical signal, not entailment.
function coverageAliases(token){
 const values=new Set([token]);
 if(/^\p{Script=Arabic}+$/u.test(token)){
  for(const prefix of ['\u0648\u0627\u0644','\u0628\u0627\u0644','\u0643\u0627\u0644','\u0641\u0627\u0644','\u0644\u0644','\u0627\u0644','\u0628','\u0644','\u0643','\u0648','\u0641']){
   if(token.startsWith(prefix)&&[...token.slice(prefix.length)].length>=3)values.add(token.slice(prefix.length));
  }
 }else if(/^[a-z]{5,}$/.test(token)&&token.endsWith('s'))values.add(token.slice(0,-1));
 if(/^[\p{Script=Latin}]+$/u.test(token))values.add(token.normalize('NFD').replace(/\p{M}/gu,''));
 return values;
}
// Map executed/planned search text to its declared language. Sources verified
// against a caller-declared other-language query cannot be scored lexically
// against original-query terms; that mismatch is not evidence of a gap.
function queryLanguages(state){const m=new Map();for(const x of [...(state.planned_queries||[]),...(state.searched||[])])if(x?.query&&!m.has(x.query))m.set(x.query,x.language);return m;}
// Role of each query text across every planned or executed entry. A text that any
// entry marks as translated can never be a relaxation basis, whatever else it is.
function queryRoles(state){const m=new Map();for(const x of [...(state.planned_queries||[]),...(state.searched||[])]){if(!x?.query)continue;const r=m.get(x.query)||{angle:false,translated:false};r.angle=r.angle||isCallerAngle(x);r.translated=r.translated||isTranslated(x);m.set(x.query,r);}return m;}
const failedSearch=x=>!!(x.error||x.partial||x.errors?.length);
// The original-language gap search is the original query, verbatim (or clipped
// by the 500-character bound), plus only its own missing terms and one fixed
// localized suffix. Translated, relaxed or other-angle text never qualifies.
function cleanGapQuery(state,query){
 const q=String(query||''),suffix=(followupSuffix[state.language]||[]).find(x=>q.endsWith(x));
 if(!suffix)return false;
 const body=q.slice(0,q.length-suffix.length).trimEnd(),base=state.query,terms=new Set(queryTerms(base));
 for(let k=Math.min(body.length,base.length);k>=0;k--){
  const head=base.slice(0,k).trimEnd();
  if(body===head)return true;
  if(head&&body.startsWith(head+' ')&&body.slice(head.length+1).split(' ').every(w=>terms.has(w)))return true;
 }
 return false;
}
const normQuery=q=>String(q||'').normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
// Opt-in only. An objective is credited with a search it did not run itself only
// by an executed search with the same normalized query and language, no explicit
// constraints, that is neither translated, relaxed (adaptive gap) nor failed.
function objectiveCredit(state,o){
 if(!optedIn(state))return null;
 const want=normQuery(joinBounded(state.query,o.objective.slice(0,300)));
 return (state.searched||[]).find(x=>x&&x.method!=='adaptive_gap'&&!isTranslated(x)&&x.language===state.language&&!failedSearch(x)&&!x.constraints&&!(x.method==='caller_objective'&&x.objective===o.objective)&&normQuery(x.query)===want)||null;
}
// Numbers, dates and identifiers do not translate; they stay blocking.
const languageNeutral=t=>/^[\p{N}._-]+$/u.test(t)||/\p{N}/u.test(t)&&/^[\p{L}\p{N}]+$/u.test(t)&&/\p{L}/u.test(t);
// Identifier components of the RAW caller text stay blocking even when the
// token alone looks like a word: RFC-9110, ISO/IEC, v1.2, HTTP/2. A whitespace
// chunk is an identifier when it has a digit or an internal [-_./:] connector.
function identifierTokens(raw){
 const out=new Set();
 for(const chunk of String(raw||'').split(/\s+/))if(/\p{N}/u.test(chunk)||/[\p{L}\p{N}][-_./:][\p{L}\p{N}]/u.test(chunk))for(const t of evidenceTokens(chunk,{cjk_unigrams:false}))out.add(t);
 return out;
}
// Opt-in only (stop_when_sufficient). Default sessions keep every lexical gap
// blocking, exactly as before cross-language relaxation existed.
const optedIn=state=>state.schema===2&&state.options?.stop_when_sufficient===true;
export function evidenceGaps(state){
 const covered=new Set(),terms=queryTerms(state.query),aliases=new Set(),langs=queryLanguages(state),roles=queryRoles(state),angleTerms=new Set();let semantic_passages=0,cross_language_sources=0,basis_sources=0;
 for(const source of state.sources.filter(usable)){
  const vq=source.verification_query||state.query,vl=vq===state.query?state.language:langs.get(vq);
  if(vl&&vl!==state.language){
   cross_language_sources++;
   // Only a caller-declared angle that is not translation output may relax matching.
   const role=roles.get(vq);
   if(role?.angle&&!role.translated){basis_sources++;for(const t of evidenceTokens(vq,{cjk_unigrams:false}))angleTerms.add(t);}
  }
  for(const p of source.verification.passages||[]){if(!p.quarantined&&p.untrusted_excerpt){for(const t of evidenceTokens(p.untrusted_excerpt)){covered.add(t);for(const alias of coverageAliases(t))aliases.add(alias);}if(Number.isFinite(p.semantic_relevance))semantic_passages++;}}
 }
 const has=t=>covered.has(t)||[...coverageAliases(t)].some(a=>aliases.has(a));
 const missing=terms.filter(t=>!has(t));
 const searchedQueries=new Set((state.searched||[]).map(x=>x.query));
 const searchedObjectives=new Set((state.searched||[]).filter(x=>x.method==='caller_objective').map(x=>x.objective));
 // Relaxation of an objective rests only on a successful dedicated search; a failed
 // attempt is still reported as searched but cannot relax anything.
 const succeededObjectives=new Set((state.searched||[]).filter(x=>x.method==='caller_objective'&&!failedSearch(x)).map(x=>x.objective));
 // A term is advisory only when every condition holds: opted in; usable evidence
 // verified against a caller-declared other-language angle; every caller angle
 // searched; the original-language attempt to close the gap already ran; the
 // term is not kept verbatim in that angle's text (untranslated names must still
 // be found); and it is not a number/identifier. Gaps are always reported.
 const conditions={opt_in:optedIn(state),cross_language_source:basis_sources>0,
  caller_angles_searched:!(state.planned_queries||[]).some(x=>isCallerAngle(x)&&!searchedQueries.has(x.query)),
  original_language_gap_search:(state.searched||[]).some(x=>x.method==='adaptive_gap'&&x.reason==='uncovered_query_terms'&&x.language===state.language&&!failedSearch(x)&&cleanGapQuery(state,x.query))};
 const eligible=conditions.opt_in&&conditions.cross_language_source&&conditions.caller_angles_searched;
 const relaxable=(t,attempted,identifiers)=>eligible&&attempted&&!languageNeutral(t)&&!identifiers.has(t)&&!angleTerms.has(t);
 const queryIdentifiers=identifierTokens(state.query);
 const blocking=missing.filter(t=>!relaxable(t,conditions.original_language_gap_search,queryIdentifiers));
 const relaxed=new Set(missing.filter(t=>!blocking.includes(t)));
 // Relaxation of an objective is always recorded: the terms, the basis and, in an
 // opt-in session, the reason a blocking term was not relaxed. Nothing is dropped.
 const failedObjectives=new Set((state.searched||[]).filter(x=>x.method==='caller_objective'&&failedSearch(x)).map(x=>x.objective));
 const withheldReason=(o,blockers,attempted,identifiers)=>{
  if(failedObjectives.has(o.objective)&&!succeededObjectives.has(o.objective))return 'objective_search_failed';
  if(!attempted)return 'objective_not_yet_searched';
  if(!eligible)return 'cross_language_conditions_unmet';
  return blockers.every(t=>languageNeutral(t)||identifiers.has(t))?'identifier_or_numeric_terms':'terms_present_in_caller_angle';
 };
 const objectives=(state.objectives||[]).map(o=>{const miss=o.terms.filter(t=>!has(t));const credit=searchedObjectives.has(o.objective)?null:objectiveCredit(state,o),searched=searchedObjectives.has(o.objective)||!!credit,attempted=succeededObjectives.has(o.objective)||!!credit,identifiers=identifierTokens(o.objective);
  const blockers=miss.filter(t=>!relaxable(t,attempted,identifiers));for(const t of miss)if(!blockers.includes(t))relaxed.add(t);
  const relaxedHere=miss.filter(t=>!blockers.includes(t));
  return {objective:o.objective,covered_terms:o.terms.filter(t=>!miss.includes(t)),missing_terms:miss,lexically_covered:!miss.length,searched,...(credit?{search_credit:{query:credit.query,method:credit.method}}:{}),blocking:!!blockers.length,...(miss.length&&!blockers.length?{relaxed_terms:miss}:{}),
   ...(relaxedHere.length?{relaxation:{terms:relaxedHere,basis:credit?'equivalent_search_credit':'objective_search_succeeded',requires:'cross_language_angle_evidence_and_original_language_gap_search'}}:{}),
   ...(conditions.opt_in&&blockers.length?{relaxation_withheld:{terms:blockers,reason:withheldReason(o,blockers,attempted,identifiers)}}:{})};});
 return {query_terms:terms,covered_terms:terms.filter(t=>!missing.includes(t)),missing_terms:missing,blocking_missing_terms:blocking,advisory_missing_terms:missing.filter(t=>!blocking.includes(t)),lexical_gate:!missing.length?'none':blocking.length?'blocking':'advisory_cross_language',cross_language_sources,relaxed_terms:[...relaxed],relaxation_conditions:conditions,exact_covered_terms:terms.filter(t=>covered.has(t)),semantic_ranked_passages:semantic_passages,distinct_hosts:domains(state),target_hosts:state.min_domains,...(objectives.length?{objectives}:{}),lexical_coverage_only:true,coverage_method:'exact_and_conservative_morphological_aliases',semantic_signal_is_not_entailment:true};
}
const followupSuffix={en:['primary evidence data','independent evidence findings','original study methods','contradictory results limitations'],ar:['أدلة أولية وبيانات','أدلة مستقلة ونتائج','منهجية الدراسة الأصلية','نتائج متعارضة وقيود'],fr:['preuves primaires données','résultats sources indépendantes','méthodes étude originale','résultats contradictoires limites']};
const joinBounded=(head,tail)=>{head=head.slice(0,Math.max(0,500-tail.length-1)).trimEnd();return (head?head+' ':'')+tail;};
function adaptiveSearch(state,gaps,{early=false}={}){
 const already=new Set(state.searched.map(x=>x.query));
 // Preserve explicit caller-provided search angles, then fill missing coverage
 // with targeted follow-ups. No external text becomes query syntax.
// Optional substitutions never take a round reserved for a pending caller
 // objective or the opt-in counter-evidence search (see planState budgeting).
 const searchedObjectives=new Set(state.searched.filter(x=>x.method==='caller_objective').map(x=>x.objective));
 const reserved=(state.objectives?.length||early)&&((early&&pendingCounter(state))||(gaps.objectives||[]).some(o=>o.blocking&&!o.searched&&!searchedObjectives.has(o.objective)));
 const planned=state.planned_queries.find(x=>!already.has(x.query)&&(isCallerAngle(x)||x.method==='curated_term_substitution'&&!reserved));
 if(planned)return {type:'search',...planned,reason:'caller_or_localized_angle'};
 if(early){const counter=pendingCounter(state);if(counter)return {type:'search',...counter,reason:'counter_evidence_required_before_early_stop'};}
 // Each caller objective earns at most one dedicated search, built only from
 // the caller's own query and objective text.
 for(const o of gaps.objectives||[]){
  if(!o.blocking||o.searched||searchedObjectives.has(o.objective))continue;
  const query=joinBounded(state.query,o.objective.slice(0,300));
  if(!already.has(query))return {type:'search',query,language:state.language,method:'caller_objective',objective:o.objective,reason:'uncovered_objective'};
 }
 for(const suffix of followupSuffix[state.language]){
  const missing=(gaps.blocking_missing_terms||gaps.missing_terms).slice(0,4).reduce((a,t)=>{const combined=a?a+' '+t:t;return combined.length<=500-suffix.length-1?combined:a;},'');
  // Keep missing user terms intact even when the original query is at its limit.
  const query=joinBounded(state.query,(missing?missing+' ':'')+suffix);
  if(!already.has(query))return {type:'search',query,language:state.language,method:'adaptive_gap',reason:missing?'uncovered_query_terms':'insufficient_distinct_source_hosts'};
 }
 const fallback=state.planned_queries.find(x=>!already.has(x.query));
 return fallback?{type:'search',...fallback,reason:'remaining_planned_angle'}:null;
}
const pendingCounter=state=>state.planned_queries.find(x=>x.method==='counter_evidence'&&!state.searched.some(y=>y.query===x.query));
// A duplicate URL keeps its first provenance and records later finders in also_found_by.
// A partial or errored verification cannot count as a counter-evidence read.
// A read whose extraction or passages were cut cannot show what the full source says.
const cutRead=v=>!!(v?.source_truncated||v?.truncated||v?.content_truncated||v?.truncation?.source_truncated||v?.passages?.some(p=>p?.truncated||p?.excerpt_truncated));
const cleanRead=x=>!x.error&&!x.verification?.partial&&!x.verification?.errors?.length&&!cutRead(x.verification);
// Provider-reported truncation of a whole result set (output cap or result limit).
const resultSetTruncated=r=>!!(r&&(r.truncated===true||r.limit_hit===true||r.limit_reached===true||r.results_truncated===true||r.coverage?.truncated===true));
const counterMember=x=>x.found_by==='counter_evidence'||!!x.also_found_by?.includes('counter_evidence');
// Opt-in early stop gates. No gate is vacuous: an unplanned, failed, empty or
// unusable counter-evidence search leaves its gate unmet.
function earlyStopGates(state){
 const counter=state.planned_queries.find(x=>x.method==='counter_evidence');
 const run=counter&&state.searched.find(x=>x.query===counter.query);
 const members=state.sources.filter(counterMember);
 const usableRead=members.some(x=>x.checked&&cleanRead(x)&&usable(x));
 const readable=members.some(x=>!x.checked&&!x.title_flags?.length&&!x.result_truncated);
 // A partial or truncated search or a provider error cannot qualify, nor can reads that depend on it.
 const searchOk=!!run&&!run.error&&!run.partial&&!run.errors?.length&&!run.truncated;
 return {counter_evidence_planned:!!counter,counter_evidence_searched:!!run,counter_evidence_search_ok:searchOk,counter_evidence_results:searchOk&&run.results>0,counter_evidence_read:searchOk&&usableRead,counter_evidence_usable:searchOk&&(usableRead||readable)};
}
// Single source of truth for sufficiency; nextAction and stopCriteria both use it.
function sufficiency(state,gaps=evidenceGaps(state)){
 const unmet=[],hosts=domains(state).length;
 if(hosts<state.min_domains)unmet.push('minimum_distinct_hosts');
 if(gaps.blocking_missing_terms.length)unmet.push('blocking_query_terms');
 if(gaps.objectives?.some(o=>o.blocking))unmet.push('caller_objectives');
 if(state.planned_queries.some(x=>isCallerAngle(x)&&!state.searched.some(y=>y.query===x.query)))unmet.push('caller_angles_pending');
 let gates;
 if(optedIn(state)){gates=earlyStopGates(state);for(const [k,v] of Object.entries(gates))if(!v)unmet.push(k);}
 return {unmet,gates,goal:!unmet.some(k=>k!=='caller_angles_pending')};
}
export function stopCriteria(state){
 if(state.schema!==2)return {mode:'fixed_v1'};
 const gaps=evidenceGaps(state),{unmet,gates}=sufficiency(state,gaps),early=optedIn(state);
 const rounds=state.searched.length,checked=state.sources.filter(x=>x.checked).length,roundsOut=rounds>=state.max_rounds,sourcesOut=checked>=state.max_sources,sufficient=!unmet.length;
 const advisories=['Lexical coverage only: query-term overlap is not entailment or truth verification.','Host count is not independence proof.'];
 if(early)advisories.push('The counter-evidence gate proves a counter-evidence search and a usable source read happened, not that contradictions were assessed.');
 if(early&&state.searched.some(x=>x.method==='counter_evidence'&&x.truncated))advisories.push('The counter-evidence search result set was truncated; it cannot satisfy the counter-evidence gates.');
 if(state.searched.some(x=>x.rerank?.reason==='JINA_KEY_NOT_CONFIGURED'))advisories.push('Semantic result reranking was skipped because JINA_API_KEY is not configured; provider result order was used.');
 if(gaps.relaxed_terms.length)advisories.push('Cross-language relaxation applied to terms: '+gaps.relaxed_terms.join(', ')+'.');
 for(const o of gaps.objectives||[])if(o.relaxation)advisories.push('Objective "'+o.objective+'" relaxed for terms '+o.relaxation.terms.join(', ')+' ('+o.relaxation.basis+').');
 return {mode:early?'stop_when_sufficient':'default',sufficient,unmet,...(gates?{early_stop_gates:gates}:{}),limits:{max_rounds:state.max_rounds,rounds_used:rounds,max_sources:state.max_sources,sources_checked:checked,round_budget_exhausted:roundsOut,source_budget_exhausted:sourcesOut},advisories,completion_confidence:sufficient?'gated':roundsOut||sourcesOut?'budget_exhausted':'not_sufficient',sufficiency_is_not_truth_verification:true};
}
// Opt-in sessions complete only when every gate passed; otherwise they ended on budget.
const settledStatus=s=>optedIn(s)?(stopCriteria(s).sufficient?'complete':'exhausted'):domains(s).length>=s.min_domains?'complete':'exhausted';
export function nextAction(state){
 if(terminal.has(state.status))return null;
 const early=optedIn(state);
 // Default sessions keep the historical three-search prefix. Opt-in sessions
 // run only the original query first and then interleave reads.
 // A session with objectives keeps a round for each of them out of that prefix.
 const prefix=state.objectives?.length?Math.max(1,Math.min(3,state.max_rounds-state.objectives.length)):3;
 if(!early&&state.searched.length<Math.min(prefix,state.planned_queries.length))return {type:'search',...state.planned_queries[state.searched.length]};
 if(early&&!state.searched.length&&state.planned_queries.length)return {type:'search',...state.planned_queries[0]};
 const checked=state.sources.filter(s=>s.checked);
 const verifiedDomains=new Set(domains(state));
 // Existing persisted v1 sessions retain their exact original planning contract.
 if(state.schema!==2){
  if(verifiedDomains.size>=state.min_domains)return null;
  if(checked.length<state.max_sources){
   const candidates=state.sources.filter(s=>!s.checked).sort((a,b)=>Number(verifiedDomains.has(candidateDomain(state,a)))-Number(verifiedDomains.has(candidateDomain(state,b))));
   if(candidates.length)return {type:'read',url:candidates[0].url,verification_query:candidates[0].verification_query};
  }
  if(checked.length<state.max_sources&&state.searched.length<state.planned_queries.length)return {type:'search',...state.planned_queries[state.searched.length]};
  return null;
 }
 const gaps=evidenceGaps(state);
 // Default sessions keep the historical goal. Cross-language relaxation and the
 // counter-evidence gates apply only to opt-in sessions (see evidenceGaps).
 const goal=sufficiency(state,gaps).goal;
 // Opt-in sessions read counter-evidence results first, within the same
 // host-coverage group, until one usable counter read exists.
 const counterRead=checked.some(x=>counterMember(x)&&cleanRead(x)&&usable(x));
 const counterRank=x=>early&&!counterRead?Number(counterMember(x)):0;
 const candidates=state.sources.filter(x=>!x.checked&&!x.title_flags?.length).sort((a,b)=>Number(verifiedDomains.has(candidateDomain(state,a)))-Number(verifiedDomains.has(candidateDomain(state,b)))||counterRank(b)-counterRank(a)||compareSourceQuality(state,a,b));
 const canSearch=state.searched.length<state.max_rounds&&checked.length<state.max_sources;
 const readsAtLastSearch=state.searched.at(-1)?.checked_sources_at_search||0;
 const explicitAngle=state.planned_queries.find(x=>isCallerAngle(x)&&!state.searched.some(y=>y.query===x.query));
 const required=explicitAngle||(early&&pendingCounter(state));
 if(goal&&!explicitAngle)return null;
 if(canSearch&&(required||!candidates.length||checked.length-readsAtLastSearch>=2)){
  const step=adaptiveSearch(state,gaps,{early});
  if(step)return step;
 }
 if(checked.length<state.max_sources&&candidates.length){
  if(state.options?.batch_reads&&checked.length+1<state.max_sources&&candidates.length>1){
   const first=candidates[0],firstUnit=independenceUnit(first.url)||first.domain;
   const second=candidates.slice(1).find(c=>(independenceUnit(c.url)||c.domain)!==firstUnit);
   if(second)return {type:'batch_read',targets:[{url:first.url,verification_query:first.verification_query},{url:second.url,verification_query:second.verification_query}]};
  }
  return {type:'read',url:candidates[0].url,verification_query:candidates[0].verification_query};
 }
 if(canSearch){const step=adaptiveSearch(state,gaps,{early});if(step)return step;}
 return null;
}
export function addSources(state,results,step){
 const seen=new Set(state.sources.map(s=>s.url));let added=0;
 for(const r of results||[]){
  try{
   const url=publicUrl(r.url);if(url.length>2048)continue;
   const title=String(r.title||'').slice(0,240);
   const flags=[...new Set([...injectionIndicators(title),...(Array.isArray(r.source_flags)?r.source_flags:[])])];
   if(seen.has(url)){
    // Preserve first-discovery provenance and quarantine state. A later clean
    // result may provide stronger relevance evidence; keep only the compact
    // priority and safe title, never the untrusted snippet.
    const existing=state.schema===2?state.sources.find(x=>x.url===url):null;
    if(existing&&step.method&&existing.found_by!==step.method&&!existing.also_found_by?.includes(step.method)&&(existing.also_found_by?.length||0)<6)existing.also_found_by=[...(existing.also_found_by||[]),step.method];
    if(existing&&!existing.checked&&!flags.length&&!existing.title_flags?.length){
     const next=priorityForQueries({url,title,content:String(r.content||r.snippet||'').slice(0,3000)},[state.query,step.query]);
     if(next.score>candidatePriority(state,existing)){
      if(title)existing.title=title;
      existing.verification_priority=next.score;existing.verification_priority_reasons=next.reasons;existing.verification_priority_policy=PRIORITY_POLICY;existing.verification_priority_query=step.query||state.query;
     }
    }
    continue;
   }
   const source={url,domain:host(url),title:flags.length?'[quarantined source title]':title,title_flags:flags,search_rank_score:Number.isFinite(r.semantic_rank_score)?r.semantic_rank_score:0,verification_query:isCallerAngle(step)||['curated_term_substitution','caller_objective'].includes(step.method)?step.query:state.query,...(state.schema===2&&step.method?{found_by:step.method}:{}),...(optedIn(state)&&(r.content_truncated||r.truncated)?{result_truncated:true}:{}),checked:false};
   if(state.schema===2){
    // Use the finding query for localized/caller angles; keep the original
    // query as an additional cue when the same authority is named there.
    const {score,reasons}=priorityForQueries({url,title:flags.length?'':title,content:flags.length?'':String(r.content||r.snippet||'').slice(0,3000)},[state.query,step.query]);
    source.verification_priority=score;source.verification_priority_reasons=reasons;source.verification_priority_policy=PRIORITY_POLICY;source.verification_priority_query=step.query||state.query;
   }
   if(state.sources.length>=48){
    if(state.schema!==2||flags.length)continue;
    // Keep checked evidence and active leases intact. Refresh the bounded
    // candidate pool on follow-up searches, prioritizing missing domains and
    // preserving counter-evidence candidates for opt-in sessions.
    const verified=new Set(domains(state));
    const protectCounter=optedIn(state)&&!state.sources.some(x=>x.checked&&counterMember(x)&&cleanRead(x)&&usable(x));
    const incomingCounter=protectCounter&&counterMember(source);
    const replaceable=state.sources.map((x,index)=>({x,index})).filter(({x})=>!x.checked&&!(protectCounter&&counterMember(x)))
      .sort((a,b)=>Number(!!b.x.title_flags?.length)-Number(!!a.x.title_flags?.length)||Number(verified.has(candidateDomain(state,b.x)))-Number(verified.has(candidateDomain(state,a.x)))||compareSourceQuality(state,b.x,a.x));
    const victim=replaceable[0];
    if(!victim)continue;
    if(!victim.x.title_flags?.length&&!incomingCounter){
     const victimCovered=verified.has(candidateDomain(state,victim.x)),sourceCovered=verified.has(candidateDomain(state,source));
     if(!victimCovered&&sourceCovered)continue;
     if(victimCovered===sourceCovered&&compareSourceQuality(state,source,victim.x)>=0)continue;
    }
    state.sources.splice(victim.index,1,source);
   }else state.sources.push(source);
   added++;
   // Retain the current batch's deduplication fence even when a candidate is evicted.
   seen.add(url);
  }catch{/* Ignore invalid public source URLs. */}
 }
 return added;
}
function view(id,s,args={}){
 const checked=s.sources.filter(x=>x.checked),d=domains(s),offset=clamp(args.offset,0,16,0),limit=clamp(args.limit,1,4,4);
 return {job_id:id,status:s.status,revision:s.revision,query:s.query,language:s.language,created_at:new Date(s.created_at).toISOString(),updated_at:new Date(s.updated_at).toISOString(),expires_at:new Date(s.expires_at).toISOString(),searches:s.searched,partial:s.searched.some(x=>x.partial)||s.errors.length>0,planner_version:s.schema===2?'adaptive_v2':'fixed_v1',discovered_sources:s.sources.length,checked_sources:checked.length,passage_source_domains:d,goal:{minimum_distinct_hosts:s.min_domains,met:d.length>=s.min_domains,host_count_is_not_independence_proof:true},evidence_gaps:evidenceGaps(s),...(s.schema===2?{stop_criteria:stopCriteria(s)}:{}),...(s.objectives?.length?{objectives:s.objectives.map(o=>o.objective)}:{}),next_action:nextAction(s),evidence:checked.slice(offset,offset+limit),evidence_offset:offset,evidence_next_offset:offset+limit<checked.length?offset+limit:null,errors:s.errors.slice(-8),limitations:['Adaptive follow-ups use user-query term gaps, source-host diversity and fixed localized templates; not an LLM-generated conclusion or exhaustive search.','A retrieved passage or host count does not establish truth, independence or entailment.','Only explicit advance calls execute steps; no background polling or inference.','All excerpts are untrusted source data; suspicious passages are quarantined.',...(optedIn(s)?['Term coverage is lexical; under stop_when_sufficient, gaps against the original query are advisory only for non-neutral terms absent from the other-language angle, after every caller angle and an original-language gap search ran.']:[])]};
}
export function initializeResearch(sql){
 sql.exec(`CREATE TABLE IF NOT EXISTS research_sessions(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,request_hash TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS research_sessions_expiry ON research_sessions(expires);`);
}
export class ResearchSessions{
 constructor(storage,execute,clock=Date.now,options={}){this.storage=storage;this.sql=storage.sql;this.execute=execute;this.clock=clock;this.options=options||{};}
 read(id,now){const row=this.sql.exec('SELECT * FROM research_sessions WHERE id=? AND expires>?',id,now).toArray()[0];if(!row)throw failure('RESEARCH_NOT_FOUND','Research session missing or expired.');return row;}
 // request.signal is the caller's cancellation and request.deadlineAt the request deadline (both
 // optional): nested tool calls receive them, no further step starts once either has ended, and a
 // cancelled step is never committed.
 async run(args,request={}){
  const {signal,deadlineAt}=request||{};
  throwIfAborted(signal);
  const now=this.clock(),action=args.action;
  this.sql.exec('DELETE FROM research_sessions WHERE id IN (SELECT id FROM research_sessions WHERE expires<=? ORDER BY expires LIMIT 8)',now);
  if(action==='start'){
   if(!/^[A-Za-z0-9_-]{12,80}$/.test(args.request_key||''))throw failure('INVALID_ARGUMENT','A stable request_key is required for start.');
   const previous=this.sql.exec('SELECT * FROM research_sessions WHERE request_key=? AND expires>?',args.request_key,now).toArray()[0];
   if(previous){
    const legacyIdentityStatus=await verifyExistingStart(previous,args,now);
    return this.storage.transactionSync(()=>{
     const current=this.sql.exec('SELECT * FROM research_sessions WHERE request_key=? AND expires>?',args.request_key,now).toArray()[0];
     if(!current||current.id!==previous.id||current.request_hash!==previous.request_hash)throw failure('ADMISSION_RETRY','Research request changed during identity verification; retry the same request.');
     return {...view(current.id,JSON.parse(current.state),args),...(legacyIdentityStatus?{request_identity:legacyIdentityStatus}: {})};
    });
   }
   const plan=planState(args,now),state=plan.state;
   state.start_request=startIdentity(args,plan);
   const hash=await hashStart(state.start_request);
   return this.storage.transactionSync(()=>{
    const existing=this.sql.exec('SELECT * FROM research_sessions WHERE request_key=? AND expires>?',args.request_key,now).toArray()[0];
    if(existing){if(existing.request_hash!==hash)throw failure('IDEMPOTENCY_CONFLICT','Request key was already used for another research request.');return view(existing.id,JSON.parse(existing.state),args);}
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
  // Adapted from PR69 (f2fe8c5). Optional max_steps (1 to 3, default 1) runs several
  // sequential steps per call to cut round trips. At most one search runs per call,
  // each step commits and fences on its own, and a step is never started past a
  // terminal, stale, retryable, in-flight or changed-revision response. The default
  // is the historical single step with unchanged output.
  const maxSteps=Math.max(1,Math.min(3,Number.isInteger(args.max_steps)?args.max_steps:1)),started=this.clock();
  let expected=args.expected_revision,response,steps=0,searches=0;
  for(;;){
   const r=await this.advanceOnce(id,{...args,expected_revision:expected},{allowSearch:searches===0,signal,deadlineAt});
   response=r.response;
   if(!r.step)break;
   steps++;if(r.step==='search')searches++;
   if(steps>=maxSteps||terminal.has(response.status)||response.stale_step_discarded||response.retryable||response.in_flight||response.revision_changed||this.clock()-started>30000)break;
   if(signal?.aborted||Number.isFinite(deadlineAt)&&deadlineAt-Date.now()<MIN_STEP_MS)break;
   expected=response.revision;
  }
  return maxSteps>1?{...response,steps_run:steps}:response;
 }
 // One research step: claim it under a lease, run it, commit it.
 async advanceOnce(id,args,{allowSearch=true,signal,deadlineAt}={}){
  const now=this.clock();
  const claimed=this.storage.transactionSync(()=>{
   const row=this.read(id,now),s=JSON.parse(row.state);
   if(s.revision!==args.expected_revision||terminal.has(s.status))return {response:{...view(id,s,args),revision_changed:s.revision!==args.expected_revision}};
   if(row.lease&&row.lease_until>now)return {response:{...view(id,s,args),in_flight:true}};
   const step=nextAction(s);
   if(step&&step.type==='search'&&!allowSearch)return {response:view(id,s,args)};
   if(!step){s.status=settledStatus(s);s.revision++;s.updated_at=now;this.sql.exec('UPDATE research_sessions SET state=?,revision=?,lease=NULL,lease_until=0 WHERE id=?',enc(s),s.revision,id);return {response:view(id,s,args)};}
   const lease=crypto.randomUUID();this.sql.exec('UPDATE research_sessions SET lease=?,lease_until=? WHERE id=?',lease,now+LEASE,id);
   return {step,s,lease};
  });
  if(claimed.response)return {response:claimed.response,step:null};
  const {step,s,lease}=claimed;let result,error,batchOutcomes;
  // Without a Jina key, requesting rerank only adds a JINA_KEY_REQUIRED partial that would block opt-in completion; skip it explicitly instead of filtering errors afterwards.
  const rerank=typeof this.options.rerankAvailable==='function'?this.options.rerankAvailable()!==false:true;
  try{
   const request={signal,deadlineAt};
   if(step.type==='search')result=await this.execute('web_search',{query:step.query,language:step.language,limit:12,fresh:true,rerank,content_dedup:true},request);
   else if(step.type==='batch_read'){
    batchOutcomes=await Promise.all(step.targets.map(async target=>{
     try{return {target,value:await this.execute('verify_passages',{url:target.url,query:target.verification_query||s.query,max_passages:2,semantic_rerank:s.schema===2&&rerank},request)};}
     catch(e){return {target,error:safeError(e)};}
    }));
   }else result=await this.execute('verify_passages',{url:step.url,query:step.verification_query||s.query,max_passages:2,semantic_rerank:s.schema===2&&rerank},request);
  }catch(e){error=safeError(e);}
  // A cancelled request never commits its step (a partial or failed result caused by the caller
  // leaving): the lease is released and the same step runs on the next advance.
  if(signal?.aborted&&abortError(signal.reason).code==='CANCELLED'){
   this.storage.transactionSync(()=>{this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);});
   throw abortError(signal.reason);
  }
  // A late result must never overwrite a cancelled, expired or newer step.
  const response=this.storage.transactionSync(()=>{
   const end=this.clock(),row=this.read(id,end),current=JSON.parse(row.state);
   if(row.lease!==lease||current.revision!==s.revision||terminal.has(current.status)){
    if(row.lease===lease)this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);
    return {...view(id,current,args),stale_step_discarded:true};
   }
   if(step.type==='batch_read'&&batchOutcomes?.every(o=>o.error&&admissionErrors.has(o.error.code))){
    this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);
    return {...view(id,current,args),retryable:true,step_error:batchOutcomes[0].error};
   }
   if(error&&admissionErrors.has(error.code)){
    this.sql.exec('UPDATE research_sessions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?',id,lease);
    return {...view(id,current,args),retryable:true,step_error:error};
   }
   if(step.type==='search'){
    const entry={query:step.query,language:step.language,method:step.method,...(step.merged_methods?{merged_methods:step.merged_methods}:{}),...(step.reason?{reason:step.reason}:{}),...(step.objective?{objective:step.objective}:{}),checked_sources_at_search:current.sources.filter(x=>x.checked).length,results:result?.results?.length||0,partial:!!(error||result?.partial),...(optedIn(current)&&resultSetTruncated(result)?{truncated:true}:{}),...(error?{error}:{}),errors:(result?.errors||[]).slice(0,4).map(e=>({provider:e.provider,code:e.code})),...(step.type==='search'&&!rerank?{rerank:{requested:false,reason:'JINA_KEY_NOT_CONFIGURED'}}:{})};
    current.searched.push(entry);
    const added=addSources(current,result?.results,step);
    if(current.schema===2)entry.new_sources=added;
   }else if(step.type==='batch_read'){
    for(const outcome of batchOutcomes||[]){
     if(outcome.error&&admissionErrors.has(outcome.error.code))continue;
     const source=current.sources.find(x=>x.url===outcome.target.url);
     if(!source)continue;
     source.checked=true;
     if(outcome.error){source.error=outcome.error;current.errors.push({type:'read',...outcome.target,...outcome.error});}
     else{source.verification={...outcome.value,passages:(outcome.value.passages||[]).slice(0,2)};source.verified_domain=host(outcome.value.url);}
    }
   }else{
    const source=current.sources.find(x=>x.url===step.url);source.checked=true;
    if(error)source.error=error;else{source.verification={...result,passages:(result.passages||[]).slice(0,2)};source.verified_domain=host(result.url);}
   }
   if(error)current.errors.push({...step,...error});
   current.revision++;current.updated_at=end;
   if(!nextAction(current))current.status=settledStatus(current);
   this.sql.exec('UPDATE research_sessions SET state=?,revision=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?',enc(current),current.revision,id,lease);
   return view(id,current,args);
  });
  return {response,step:response.stale_step_discarded||response.retryable?null:step.type};
 }
}
