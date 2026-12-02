// Public success-payload contracts. Keep extensions and provider-owned metadata
// intact. Error responses use the MCP isError envelope rather than these schemas.
import {z} from 'zod';
const text=z.string(), n=z.number(), int=z.number().int(), bool=z.boolean();
const opt=x=>x.optional(), nullable=x=>x.nullable().optional();
const obj=shape=>z.looseObject(shape);
const list=x=>z.array(x), strings=list(text);
const metadata=z.record(z.string(),z.unknown());
const row=obj({url:opt(text),title:opt(text),content:opt(text),published_date:nullable(text),score:opt(n)});
const page=obj({url:text,title:text,content:text,truncated:bool,source_truncated:opt(bool),renderer:opt(text),provider:opt(text),content_type:opt(text),extraction:opt(text)});
const error=obj({code:opt(text),message:opt(text),provider:opt(text),url:opt(text),query:opt(text),status:opt(int)});
const cache=obj({status:text,age_ms:opt(n)});
const compact={truncated:opt(bool),_note:opt(text),_output_summary:opt(metadata),cache:opt(cache)};
const compactObject=shape=>obj({...compact,...shape});
// Compaction can omit even normally present fields when the output budget is
// exceeded. These contracts describe available fields without inventing them.
const aggregate=compactObject({queries:opt(strings),retrieved_at:opt(text),results:opt(list(row)),providers:opt(list(obj({provider:text,query:text,usage:opt(metadata)}))),errors:opt(list(error)),partial:opt(bool),reranked:opt(bool),expansion:opt(metadata),routing:opt(metadata),verification:opt(metadata),specialist_coverage:opt(metadata),content_duplicates_removed:opt(int),blocked_results_removed:opt(int)});
const official=(fields,shape={})=>obj({provider:text,source_url:text,retrieved_at:text,results:list(obj(fields)),note:opt(text),cache:opt(cache),...shape});
const tvResult=obj({url:opt(text),title:opt(text),content:nullable(text),raw_content:nullable(text),score:nullable(n),favicon:nullable(text)});
const tvCommon={request_id:opt(text),response_time:opt(n),usage:opt(metadata)};
const tvRows={...tvCommon,results:opt(list(tvResult)),failed_results:opt(list(obj({url:opt(text),error:opt(text)})))};
const research=compactObject({...tvCommon,status:opt(text),model:opt(text),content:opt(z.union([text,metadata,list(z.unknown())])),citations:opt(list(z.union([text,metadata]))),sources:opt(list(z.union([text,metadata]))),report:opt(z.union([text,metadata]))});
const passage=obj({start:int,end:int,matched_terms:int,quote_match:bool,flags:strings,quarantined:bool,untrusted_excerpt:opt(text)});
export const TOOL_OUTPUT_SCHEMAS=Object.freeze({
 fetch_page:page,
 github_search:obj({query:text,kind:text,total_count:opt(int),incomplete_results:bool,results:list(obj({name:text,url:text,description:text,repository:opt(text),stars:opt(n),language:nullable(text),updated_at:opt(text)})),cache:opt(cache)}),
 jina_read:page,
 jina_search:obj({provider:text,query:text,results:list(page),cache:opt(cache)}),
 jina_rerank:obj({provider:text,model:text,results:list(obj({index:int.nonnegative(),relevance_score:n})),cache:opt(cache)}),
 web_search:aggregate,deep_search:aggregate,
 batch_read:compactObject({provider:opt(text),results:opt(list(row)),errors:opt(list(error)),partial:opt(bool)}),
 you_free_search:obj({provider:text,retrieved_at:text,results:list(row),cache:opt(cache)}),
 archive_search:obj({target:text,results:list(obj({provider:text,url:text,capture_at:opt(text),archive_url:opt(text),source_url:opt(text),page:opt(metadata),content_error:opt(error)})),errors:list(error),coverage:metadata,partial:bool,retrieved_at:text,note:text,response_truncated:opt(bool),cache:opt(cache)}),
 gdelt_news:obj({provider:text,results:list(row),coverage:metadata,retrieved_at:text,partial:opt(bool),errors:opt(list(error)),note:opt(text),cache:opt(cache)}),
 crossref_verify:obj({provider:text,results:list(obj({doi:opt(text),url:opt(text),title:opt(text),published:opt(metadata),updates:list(metadata),updates_to:list(metadata),retraction_indicated:bool})),retrieved_at:text,note:text,cache:opt(cache)}),
 validate_citation:obj({url:text,quote_found:bool,matched_in:z.enum(['title','body']).nullable(),retrieved_at:text,scope:text,semantic_support:text,note:text,cache:opt(cache)}),
 provider_health:obj({schema:opt(int),version:opt(text),schema_sha256:opt(text),schema_version:opt(int),tools:opt(strings),observed_at:opt(n),snapshot_max_age_ms:opt(n),providers:opt(z.union([metadata,list(metadata)])),limits:opt(metadata),tool_metrics:opt(list(metadata)),kill_switch:opt(bool),upstream_probes_performed:opt(bool),production_coordinator_required:opt(bool),configured_only:opt(bool),cache:opt(metadata)}),
 evidence_ledger:obj({records:list(metadata),production_coordinator_required:opt(bool)}),
 brave_search:official({url:text,title:text,content:text,page_age:nullable(text),language:nullable(text)},{offset:opt(int),more_results_available:nullable(bool),attribution:opt(text)}),
 world_bank_indicator:official({country:opt(text),country_code:opt(text),indicator:opt(text),indicator_name:opt(text),year:opt(text),value:nullable(n),unit:nullable(text),observation_status:nullable(text),url:text},{page:opt(z.union([int,text])),pages:opt(int),total:opt(int),last_updated:opt(text)}),
 un_comtrade_preview:official({year:opt(int),period:opt(z.union([int,text])),reporter_code:opt(int),partner_code:opt(int),flow:opt(text),hs_code:opt(text),primary_value_usd:nullable(n),cif_value_usd:nullable(n),fob_value_usd:nullable(n),net_weight_kg:nullable(n),quantity:nullable(n),url:text},{preview:bool}),
 federal_register_search:official({url:opt(text),official_pdf_url:nullable(text),title:text,document_number:opt(text),document_type:opt(text),publication_date:opt(text),abstract:text,agencies:strings},{page:int,total:opt(int),total_pages:opt(int)}),
 eurostat_data:official({dimensions:z.record(z.string(),text),value:n,status:nullable(text),url:text},{dataset:text,dimension_labels:list(metadata),total_cells:int,returned_cells:int,partial:bool}),
 search_quality_report:obj({mode:z.literal('passive_only'),rows:list(metadata),additional_provider_requests:int,additional_ai_requests:int,schema:opt(int),days:opt(int),view:opt(text),generated_at:opt(text),notes:opt(strings),truncated:opt(bool),production_coordinator_required:opt(bool)}),
 research_session:obj({job_id:text,status:text,revision:opt(int),query:opt(text),language:opt(text),created_at:opt(text),updated_at:opt(text),expires_at:opt(text),searches:opt(list(metadata)),partial:opt(bool),planner_version:opt(text),discovered_sources:opt(int),checked_sources:opt(int),passage_source_domains:opt(strings),goal:opt(metadata),evidence_gaps:opt(metadata),next_action:nullable(metadata),evidence:opt(list(metadata)),evidence_offset:opt(int),evidence_next_offset:nullable(int),errors:opt(list(metadata)),limitations:opt(strings),in_flight:opt(bool),retryable:opt(bool),revision_changed:opt(bool)}),
 verify_passages:obj({url:text,requested_url:text,title:text,retrieved_at:text,extraction:text,extracted_characters:int,source_truncated:bool,extraction_sha256:text,passages:list(passage),quote_status:text,quote_excerpt_status:text,source_flags:strings,query_term_count:int,minimum_matching_terms:int,retrieval_method:text,not_entailment_verification:bool,semantic_rerank:metadata,structured_rows:list(metadata),warning:text}),
 tavily_search:compactObject({...tvRows,query:opt(text),answer:nullable(text),images:opt(list(z.union([text,metadata]))),follow_up_questions:nullable(strings)}),
 tavily_extract:compactObject(tvRows),
 tavily_map:compactObject({...tvCommon,base_url:opt(text),results:opt(strings)}),
 tavily_crawl:compactObject({...tvRows,base_url:opt(text)}),
 tavily_research:research,tavily_research_status:research,
 tavily_usage:compactObject({...tvCommon,account:opt(metadata),key:opt(metadata),api_key:opt(metadata),plan:opt(z.union([text,metadata]))}),
 tavily_logs:compactObject({...tvCommon,logs:opt(list(metadata)),results:opt(list(metadata)),total_count:opt(int)}),
 tavily_feedback:compactObject({...tvCommon,status:opt(text),success:opt(bool),message:opt(text)})
});
