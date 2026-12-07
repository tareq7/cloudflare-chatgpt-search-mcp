export const VERSION='1.15.0';
// Tools listed by default (TOOL_PROFILE unset or "core"). One clear tool per job.
// The schema hash, /health tool list and release readiness all describe this list.
export const TOOL_NAMES=Object.freeze([
 // Find and read
 'search','fetch','web_search','deep_search','search_and_verify','verify_passages','fetch_page','batch_read',
 // Multi-step research
 'research_start','research_next','research_status','research_stop',
 // Specialist sources
 'scholarly_search','crossref_verify','wiki_lookup','sec_edgar_search','tech_registry_search','github_search','gdelt_news','archive_search','discover_site',
 // Official data
 'world_bank_indicator','eurostat_data','un_comtrade_preview','federal_register_search'
]);
// Provider-specific tools: shown with TOOL_PROFILE "extended" or "full", and
// only when the provider is configured. research_session and validate_citation
// are kept for existing callers; research_* and verify_passages replace them.
export const PROVIDER_TOOL_NAMES=Object.freeze(['jina_read','jina_search','jina_rerank','tavily_search','tavily_extract','tavily_map','tavily_crawl','tavily_research','tavily_research_status','brave_search','you_free_search','research_session','validate_citation']);
// Owner diagnostics and provider-account tools: TOOL_PROFILE "full" only.
export const ADMIN_TOOL_NAMES=Object.freeze(['tavily_usage','tavily_logs','tavily_feedback','provider_health','evidence_ledger','search_quality_report']);
export const ALL_TOOL_NAMES=Object.freeze([...TOOL_NAMES,...PROVIDER_TOOL_NAMES,...ADMIN_TOOL_NAMES]);
export const TOOL_PROFILES=Object.freeze(['core','extended','full']);
export const toolProfile=env=>TOOL_PROFILES.includes(env?.TOOL_PROFILE)?env.TOOL_PROFILE:'core';
// research_* are server-side views over the coordinator's research_session tool.
export const COORDINATOR_TOOL_FOR=Object.freeze({research_start:'research_session',research_next:'research_session',research_status:'research_session',research_stop:'research_session'});
