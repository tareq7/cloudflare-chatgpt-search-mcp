export const VERSION='1.13.0';
// Tools advertised by default (TOOL_PROFILE unset or "core"). The schema hash,
// /health tool count and release readiness all describe this list.
export const TOOL_NAMES=Object.freeze(['search','fetch','fetch_page','github_search','jina_read','jina_search','jina_rerank','tavily_search','tavily_extract','tavily_map','tavily_crawl','tavily_research','tavily_research_status','web_search','deep_search','batch_read','source_search','you_free_search','archive_search','gdelt_news','crossref_verify','validate_citation','brave_search','world_bank_indicator','un_comtrade_preview','federal_register_search','eurostat_data','research_session','verify_passages']);
// Owner diagnostics and provider-account tools. Shown only with TOOL_PROFILE="full";
// the coordinator still accepts them so the full profile works unchanged.
export const ADMIN_TOOL_NAMES=Object.freeze(['tavily_usage','tavily_logs','tavily_feedback','provider_health','evidence_ledger','search_quality_report']);
export const ALL_TOOL_NAMES=Object.freeze([...TOOL_NAMES,...ADMIN_TOOL_NAMES]);
export const toolProfile=env=>env?.TOOL_PROFILE==='full'?'full':'core';
