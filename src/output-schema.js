// Public success-payload contracts. Keep extensions and provider-owned metadata
// intact. Error responses use the MCP isError envelope rather than these schemas.
import {z} from 'zod';
const text=z.string(), n=z.number(), int=z.number().int(), bool=z.boolean();
const opt=x=>x.optional(), nullable=x=>x.nullable().optional();
// Loose objects deliberately preserve evolving upstream fields. Known fields
// are checked; protocol tests exercise real provider adapters and CI gates catalog drift.
const obj=shape=>z.looseObject(shape);
const list=x=>z.array(x), strings=list(text);
const metadata=z.record(z.string(),z.unknown());
// A suggested follow-up call: {tool, arguments, why}.
const nextCall=obj({tool:z.string(),arguments:z.record(z.string(),z.unknown()),why:z.string().optional()});
const row=obj({url:opt(text),title:opt(text),content:opt(text),published_date:nullable(text),content_truncated:opt(bool),score:opt(n)});
// Direct text/JSON/XML may have no title; Jina always supplies a string.
const pageFields={url:text,content:text,truncated:bool,published_date:nullable(text),modified_date:nullable(text),date_evidence:opt(metadata),source_truncated:opt(bool),renderer:opt(text),provider:opt(text),content_type:opt(text),extraction:opt(text)};
const page=obj({...pageFields,title:opt(text)}), jinaPage=obj({...pageFields,title:text});
const error=obj({code:opt(text),message:opt(text),provider:opt(text),url:opt(text),query:opt(text),status:opt(int)});
const cache=obj({status:text,age_ms:opt(n)});
const compact={truncated:opt(bool),_note:opt(text),_output_summary:opt(metadata),cache:opt(cache)};
// Compaction is an explicit variant, not a license to accept an empty response.
const compactObject=(shape,required=[],oneOf=[],always=[])=>obj({...compact,...shape}).superRefine((value,ctx)=>{
 const compacted=value.truncated===true&&typeof value._note==='string'&&value._note.length>0;
 const missing=always.filter(k=>value[k]==null);
 if(!compacted){
  missing.push(...required.filter(k=>value[k]==null));
  if(oneOf.length&&!oneOf.some(k=>value[k]!=null))missing.push(oneOf.join(' or '));
 }
 if(missing.length)ctx.addIssue({code:'custom',message:'Missing successful response field(s): '+missing.join(', ')});
}).describe('Ordinary success requires '+(required.join(', ')||'the provider acknowledgement')+(oneOf.length?'; at least one of '+oneOf.join(', '):'')+(always.length?'; always requires '+always.join(', '):'')+'. Fields may be omitted only for an explicitly truncated response with a nonempty _note; always-required fields remain mandatory.');
// Compaction can omit even normally present fields when the output budget is
// exceeded. These contracts describe available fields without inventing them.
const aggregate=compactObject({no_results_reason:opt(z.enum(['sources_failed','no_matches']).describe('Set only when no provider returned a result list: sources_failed when every provider failed.')),queries:opt(strings),retrieved_at:opt(text),results:opt(list(row)),providers:opt(list(obj({provider:text,query:text,usage:opt(metadata)}))),errors:opt(list(error)),partial:opt(bool),reranked:opt(bool),expansion:opt(metadata),routing:opt(metadata),verification:opt(metadata),specialist_coverage:opt(list(obj({provider:text,query:text,coverage:metadata,partial:bool}))),content_duplicates_removed:opt(int),blocked_results_removed:opt(int),detail:opt(z.enum(['brief','full'])),next_call:nullable(nextCall)},['queries','retrieved_at','results','errors','partial','reranked']);
const official=(fields,shape={})=>obj({provider:text,source_url:text,retrieved_at:text,results:list(obj(fields)),note:opt(text),cache:opt(cache),...shape});
const tvResult=obj({url:opt(text),title:opt(text),content:nullable(text),raw_content:nullable(text),score:nullable(n),favicon:nullable(text)});
const tvCommon={request_id:opt(text),response_time:opt(n),usage:nullable(metadata)};
const tvRows={...tvCommon,results:opt(list(tvResult)),failed_results:opt(list(obj({url:opt(text),error:opt(text)})))};
const research=compactObject({...tvCommon,status:opt(text),model:opt(text),content:nullable(z.union([text,metadata,list(z.unknown())])),citations:nullable(list(z.union([text,metadata]))),sources:nullable(list(z.union([text,metadata]))),report:nullable(z.union([text,metadata]))},[],[],['request_id','status']);
const extractionAttempt=obj({method:text,outcome:text,reason:opt(text),status:opt(int),quality:opt(metadata)});
const extractionProvenance=obj({selected_method:text,selection:text,attempts:list(extractionAttempt),content_origin:z.enum(['origin_response','third_party_rendering']),attributed_source_url:text,intermediary:opt(obj({provider:text,role:text,attribution:text})),fallback_policy:text});
const truncation=obj({source_truncated:bool,extracted_characters:int,basis:z.enum(['none','pdf_page_or_character_limit','byte_limit','character_limit']),character_limit:opt(int),quote_absence_conclusive:bool,note:text});
const passage=obj({start:int,end:int,matched_terms:int,quote_match:bool,fallback_match:opt(bool.describe('True for a passage one query term short of minimum_matching_terms, returned only when no passage reaches it, no quote is found and one term short is still at least two terms: a weaker lead, not evidence.')),flags:strings,quarantined:bool,untrusted_excerpt:opt(text),page_start:opt(int.positive()),page_end:opt(int.positive()),cross_page:opt(bool),page_basis:opt(z.literal('physical_pdf_page_index'))});
const researchView=obj({job_id:text,status:text,revision:opt(int),query:opt(text),language:opt(text),created_at:opt(text),updated_at:opt(text),expires_at:opt(text),searches:opt(list(metadata)),partial:opt(bool),planner_version:opt(text),discovered_sources:opt(int),checked_sources:opt(int),passage_source_domains:opt(strings),goal:opt(metadata),evidence_gaps:opt(metadata),next_action:nullable(metadata),evidence:opt(list(metadata)),evidence_offset:opt(int),evidence_next_offset:nullable(int),errors:opt(list(metadata)),limitations:opt(strings),in_flight:opt(bool),retryable:opt(bool),revision_changed:opt(bool),stop_criteria:opt(metadata),objectives:opt(strings),request_identity:opt(text),next_call:nullable(nextCall),input_warnings:opt(strings)}).refine(v=>v.status==='deleted'||Number.isInteger(v.revision)&&Array.isArray(v.evidence)&&Array.isArray(v.searches),{message:'Expected deleted acknowledgement or revisioned research state'});
export const TOOL_OUTPUT_SCHEMAS=Object.freeze({
 search:obj({results:list(obj({id:text,title:text,url:text,text:opt(text)})),errors:opt(list(error)),no_results_reason:opt(z.enum(['sources_failed','no_matches'])),partial:opt(bool),next_call:nullable(nextCall),cache:opt(cache)}),
 fetch:obj({id:text,title:text,text:text,url:text,metadata:opt(metadata),cache:opt(cache)}),
 fetch_page:page,
 github_search:obj({query:text,kind:text,total_count:opt(int),incomplete_results:bool,results:list(obj({name:text,url:text,description:text,repository:opt(text),stars:opt(n),language:nullable(text),updated_at:opt(text)})),cache:opt(cache)}),
 jina_read:jinaPage,
 jina_search:obj({provider:text,query:text,results:list(jinaPage),cache:opt(cache)}),
 jina_rerank:obj({provider:text,model:text,results:list(obj({index:int.nonnegative(),relevance_score:n})),cache:opt(cache)}),
 web_search:aggregate,deep_search:aggregate,
 batch_read:compactObject({provider:opt(text),results:opt(list(row)),errors:opt(list(error)),partial:opt(bool)},['provider','results','errors','partial']),
 you_free_search:obj({provider:text,retrieved_at:text,results:list(row),cache:opt(cache)}),
 archive_search:obj({target:text,results:list(obj({provider:text,url:text,capture_at:opt(text),archive_url:opt(text),source_url:opt(text),page:opt(metadata),content_error:opt(error)})),errors:list(error),coverage:metadata,partial:bool,retrieved_at:text,note:text,response_truncated:opt(bool),cache:opt(cache)}),
 gdelt_news:obj({provider:text,results:list(row),coverage:metadata,retrieved_at:text,partial:opt(bool),errors:opt(list(error)),note:opt(text),cache:opt(cache)}),
 crossref_verify:obj({provider:text,results:list(obj({doi:opt(text),url:opt(text),title:opt(text),published:opt(metadata),updates:list(metadata),updates_to:list(metadata),retraction_indicated:bool})),retrieved_at:text,note:text,cache:opt(cache)}),
 validate_citation:obj({url:text,quote_found:bool,matched_in:z.enum(['title','body']).nullable(),retrieved_at:text,scope:text,semantic_support:text,note:text,cache:opt(cache)}),
 provider_health:obj({schema:opt(int),version:opt(text),schema_sha256:opt(text),schema_version:opt(int),tools:opt(strings),observed_at:opt(n),snapshot_max_age_ms:opt(n),providers:opt(z.union([metadata,list(metadata)])),limits:opt(metadata),tool_metrics:opt(list(metadata)),kill_switch:opt(bool),upstream_probes_performed:opt(bool),production_coordinator_required:opt(bool),configured_only:opt(bool),cache:opt(metadata)}).refine(v=>v.production_coordinator_required===true&&v.configured_only===true||typeof v.version==='string'&&Array.isArray(v.tools)&&v.providers!=null,{message:'Expected a provider snapshot or explicit local diagnostic'}),
 evidence_ledger:obj({records:list(metadata),production_coordinator_required:opt(bool)}),
 brave_search:official({url:text,title:text,content:text,page_age:nullable(text),language:nullable(text)},{offset:opt(int),more_results_available:nullable(bool),attribution:opt(text)}),
 world_bank_indicator:official({country:opt(text),country_code:opt(text),indicator:opt(text),indicator_name:opt(text),year:opt(text),value:nullable(n),unit:nullable(text),observation_status:nullable(text),url:text},{page:opt(z.union([int,text])),pages:opt(int.describe('Upstream page count, computed before records that do not match the request are dropped.')),total:opt(int.describe('Upstream record count across all pages, including records later dropped as not matching the request.')),last_updated:opt(text),returned_records:int.nonnegative().describe('Records returned in results on this page, after dropping records that do not match the requested country, indicator or years.'),dropped_records:int.nonnegative().describe('Records on this upstream page dropped because they did not match the requested country, indicator or years.'),partial:bool.describe('True when dropped_records is above zero.'),more_results_available:bool.nullable().describe('Whether World Bank reports further upstream pages; null when its page counts are missing.'),next_page:int.positive().nullable().describe('The page argument for the next upstream page, or null on the last or an unknown page.')}),
 un_comtrade_preview:official({year:opt(int),period:opt(z.union([int,text])),reporter_code:opt(int),partner_code:opt(int),flow:opt(text),hs_code:opt(text),primary_value_usd:nullable(n),cif_value_usd:nullable(n),fob_value_usd:nullable(n),net_weight_kg:nullable(n),quantity:nullable(n),url:text},{preview:bool}),
 federal_register_search:official({url:opt(text),official_pdf_url:nullable(text),title:text,document_number:opt(text),document_type:opt(text),publication_date:opt(text),abstract:text,agencies:strings},{page:int,total:opt(int),total_pages:opt(int)}),
 eurostat_data:official({dimensions:z.record(z.string(),text),value:n,status:nullable(text),url:text},{dataset:text,dimension_labels:list(metadata),total_cells:int,returned_cells:int,partial:bool}),
 search_quality_report:obj({mode:z.literal('passive_only'),rows:list(metadata),additional_provider_requests:int,additional_ai_requests:int,schema:opt(int),days:opt(int),view:opt(text),generated_at:opt(text),notes:opt(strings),truncated:opt(bool),production_coordinator_required:opt(bool)}),
 research_session:researchView,
 research_start:researchView,research_next:researchView,research_status:researchView,research_stop:researchView,
 verify_passages:obj({url:text,requested_url:text,title:text,retrieved_at:text,extraction:text,published_date:nullable(text),modified_date:nullable(text),date_evidence:opt(metadata),source_page_mapping:opt(z.enum(['physical_page_index','unavailable'])),document_pages:opt(int.positive()),mapped_pages:opt(int.positive()),unreadable_pages:opt(list(int.positive())),document_sha256:opt(text),passage_offset_basis:opt(text),extracted_characters:int,source_truncated:bool,extraction_sha256:text,passages:list(passage),quote_status:text,quote_excerpt_status:text,source_flags:strings,query_term_count:int,minimum_matching_terms:int,retrieval_method:text,not_entailment_verification:bool,semantic_rerank:metadata,structured_rows:list(metadata),warning:text,extraction_provenance:opt(extractionProvenance),truncation:opt(truncation),fallback_reason:opt(text)}),
 tavily_search:compactObject({...tvRows,query:opt(text),answer:nullable(text),images:opt(list(z.union([text,metadata]))),follow_up_questions:nullable(strings)},['results']),
 tavily_extract:compactObject(tvRows,['results']),
 tavily_map:compactObject({...tvCommon,base_url:opt(text),results:opt(strings)},['results']),
 tavily_crawl:compactObject({...tvRows,base_url:opt(text)},['results']),
 tavily_research:research,tavily_research_status:research,
 tavily_usage:compactObject({...tvCommon,account:opt(metadata),key:opt(metadata),api_key:opt(metadata),plan:opt(z.union([text,metadata]))},[],['account','key','api_key']),
 tavily_logs:compactObject({...tvCommon,logs:opt(list(metadata)),results:opt(list(metadata)),total_count:opt(int),count:opt(int)},[],['logs','results']),
 tavily_feedback:compactObject({...tvCommon,status:opt(text),success:opt(bool),message:opt(text)},[],['status','success','message','request_id']),
 scholarly_search:obj({provider:text,query:text,selected_sources:strings,source_selection:z.enum(['auto','explicit']),sources:list(metadata),results:list(obj({source:text,url:text,open_access_url:nullable(text),doi:nullable(text),title:text,authors:strings,published_date:nullable(text),publication_year:nullable(int),venue:nullable(text),cited_by_count:nullable(int),open_access:bool,abstract:text})),errors:list(error),partial:bool,retrieved_at:text,note:text,cache:opt(cache)}),
 sec_edgar_search:obj({provider:text,mode:text,query:text,source_urls:metadata,results:list(obj({source:text,url:text,title:text,form:nullable(text),file_type:nullable(text),document_role:opt(z.enum(['primary','exhibit','unknown'])),filed_date:nullable(text),period_ending:nullable(text),entity_name:nullable(text),cik:nullable(text),accession_number:nullable(text),content:text})),entities:list(obj({source:text,url:text,lei:text,entity_name:text,country:nullable(text),jurisdiction:nullable(text),status:nullable(text),registration_status:nullable(text)})),errors:list(error),partial:bool,incomplete_reason:opt(z.enum(['primary_document_not_returned'])),primary_documents_missing:opt(list(obj({accession_number:text,filing_index_url:nullable(text),reason:z.enum(['not_returned_by_upstream'])}))),retrieved_at:text,note:text,cache:opt(cache)}),
 wiki_lookup:obj({provider:text,language:text,source_url:text,results:list(obj({url:text,title:text,extract:text,language:text,wikidata_id:nullable(text),langlinks:opt(z.record(z.string(),text))})),wikidata:list(obj({id:text,url:text,label:text,description:text})),errors:list(error),partial:bool,retrieved_at:text,note:text,cache:opt(cache)}),
 tech_registry_search:obj({provider:text,registry:text,query:text,source_url:text,results:list(obj({registry:text,id:text,url:text,title:text,content:text,published_date:nullable(text),datatracker_time:nullable(text),publication_year:opt(int),publication_month:opt(int.min(1).max(12)),publication_date_precision:opt(z.literal('month')),publication_date_status:opt(z.enum(['verified_metadata','metadata_unavailable','not_requested_for_broad_search'])),publication_date_source_url:opt(text),publication_metadata_error:opt(metadata)})),partial:opt(bool),retrieved_at:text,note:text,cache:opt(cache)}),
 discover_site:obj({provider:text,target:text,mode:text,source_url:text,robots:opt(metadata),sitemaps:strings,urls:list(obj({url:text,lastmod:nullable(text)})),items:list(obj({url:text,title:text,published_date:nullable(text),summary:text})),errors:list(error),partial:bool,retrieved_at:text,note:text,cache:opt(cache)}),
 search_and_verify:compactObject({queries:opt(strings),retrieved_at:opt(text),search:opt(metadata),verified_sources:opt(list(metadata)),verification_errors:opt(list(error)),distinct_verified_units:opt(strings),claim_verification:opt(metadata),summary:opt(metadata),partial:opt(bool),note:opt(text)},['queries','retrieved_at','search','verified_sources','verification_errors','distinct_verified_units','summary','partial'])
});
