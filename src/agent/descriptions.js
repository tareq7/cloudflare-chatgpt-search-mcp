// One-sentence descriptions for every tool argument, shown to agents in tools/list.
// Shared text is keyed by argument name; TOOL_ARG_TEXT overrides it where the
// meaning differs for one tool. tests/agent-interface.test.mjs fails if any listed
// argument has no description.

export const ARG_TEXT=Object.freeze({
 // Shared search and read arguments
 query:'What to search for, in plain words (1-500 characters). Example: "storage latency benchmarks 2025".',
 queries:'1-4 different search angles run together, e.g. ["X benchmarks", "X criticism"]. Use distinct angles, not rephrasings.',
 url:'Full public http(s) URL, e.g. "https://example.com/page". Private, local and credentialed URLs are refused.',
 urls:'1-4 full public http(s) URLs to read in one call.',
 limit:'Maximum number of results to return.',
 fresh:'true bypasses the short-lived cache and asks the provider again. Leave unset unless you need results newer than a few minutes.',
 language:'Language as a 2-letter code: "en", "ar", "fr" and so on. Names like "Arabic" are also accepted.',
 time_range:'Only recent results: "day", "week", "month" or "year".',
 start_date:'Earliest publication date, YYYY-MM-DD (e.g. "2025-01-31"). Results without a date are excluded when set.',
 end_date:'Latest publication date, YYYY-MM-DD. Results without a date are excluded when set.',
 start_year:'First year to include, e.g. 2020.',
 end_year:'Last year to include, e.g. 2025.',
 max_chars:'Maximum characters of page text to return. Lower values save tokens.',
 max_chars_per_result:'Maximum characters of excerpt per result (200-1500, default 1000).',
 detail:'"brief" (default) returns url, title, excerpt and date per result. "full" adds ranking, provider and mirror metadata.',
 topic:'"general" (default), "news" (adds news sources and dates) or "finance".',
 include_domains:'Only return results from these domains, e.g. ["who.int", "*.gov"]. Up to 10.',
 exclude_domains:'Never return results from these domains, e.g. ["pinterest.com"]. Up to 10.',
 filetype:'Prefer one file type: "pdf", "html", "json", "xml" or "txt".',
 expansion_languages:'Also search in these languages ("ar", "en", "fr"). Weaker than query_translations; prefer giving your own translations.',
 query_translations:'Your own translations of the query, searched as extra angles. Example: [{"query":"latence du stockage","language":"fr"}]. Best way to cover Arabic or French sources.',
 content_dedup:'Merge results that are copies of the same text (mirrors, syndication), keeping every source URL. Default true.',
 verify_claims:'true compares the claims in `claims` (or numeric statements found automatically) across sources and flags agreement or conflict. Heuristic, not proof.',
 claims:'Claims to compare when verify_claims is true. Each needs subject, metric, value, source_url and an exact quote from that source; unit and time are optional.',
 providers:'Use only these providers instead of automatic routing. Leave unset for the best default mix.',
 jina_country:'2-letter country code to localize Jina results, e.g. "sa".',
 require_published_date:'true drops results that have no provider-reported publication date.',
 latency_budget_ms:'Stop waiting after this many milliseconds (2000-55000) and return what has arrived; the response is then marked partial.',
 diversify_by_site:'true limits results per organisation (registrable domain) instead of per hostname, for more independent sources.',
 rerank:'true reorders results by semantic relevance (needs the Jina key). Slightly slower.',
 rerank_model:'Jina reranking model when rerank is true. Default is fine.',
 max_per_domain:'Maximum results from one site (1-10, default 3).',
 quote:'Exact sentence to look for in the source. Returns whether it is present and where.',
 max_passages:'How many relevant passages to return per source (1-5).',
 semantic_rerank:'true ranks passages by meaning as well as keywords (needs the Jina key).',
 verify_top:'How many top results (from different sites) to read and check, 1-3 (default 2).',
 country:'Country to focus on.',
 id:'The id of a search result, which is its URL. Pass it exactly as returned by search.',
 // Research
 job_id:'The research job id returned by research_start.',
 expected_revision:'Optional. The revision from the last research response; pass it to make retries safe (a stale revision does nothing). Omit to continue from the latest state.',
 request_key:'Optional. A stable id (12-80 letters, digits, - or _) that makes research_start idempotent. Omit it and the server derives one from the arguments.',
 angles:'Up to 4 extra search angles, each {"query", "language"} with language "en", "ar" or "fr". Use for your own translations or sub-questions.',
 objectives:'Up to 4 short coverage goals the research must address, e.g. ["cost", "failure cases"].',
 stop_when_sufficient:'true lets the research finish early once coverage goals and a counter-evidence check are met.',
 batch_reads:'true reads up to two sources from different sites per step.',
 max_rounds:'Maximum search rounds (1-8). The default fits the query, angles and objectives.',
 max_sources:'Maximum sources to read (1-16, default 8).',
 min_domains:'How many different sites the evidence must come from before the research counts as complete (default 3).',
 max_steps:'How many research steps to run in this call, 1-3 (default 1). At most one search runs per call.',
 offset:'Skip this many evidence items (pagination). Use evidence_next_offset from the previous response.',
 delete:'true also deletes the stored research job after cancelling it. Default false (cancel only).',
 action:'Legacy research_session action: "start", "advance", "status", "cancel" or "delete". New code should use research_start, research_next, research_status and research_stop.'
});

export const TOOL_ARG_TEXT=Object.freeze({
 fetch_page:{max_chars:'Maximum characters of page text (1000-50000, default 30000). Use 5000-10000 when you only need the main points.'},
 batch_read:{provider:'"direct" (default, fastest), "jina" (rendered pages) or "auto" (direct first, then Jina Reader for weak pages and PDFs).',max_chars:'Maximum characters per page (1000-6000, default 3000).'},
 verify_passages:{query:'What the passages should be about. Optional when quote is given (the quote is then used).',url:'Public URL of the source to check, e.g. a search result url.'},
 search_and_verify:{query:'One search query. Give query or queries, not both.',queries:'1-4 search angles. Give query or queries, not both.'},
 deep_search:{limit:'Maximum results across all angles (1-20, default 10).'},
 web_search:{limit:'Maximum results (1-20, default 10).'},
 search:{query:'What to search for, in plain words.'},
 crossref_verify:{doi:'A DOI such as "10.1038/nature14539". Give doi or query.',query:'Title or keywords to find a paper when you do not have the DOI. Give doi or query.',limit:'Maximum works to return for a query search.'},
 scholarly_search:{source:'"auto" (default) searches OpenAlex and arXiv; Europe PMC is explicit via "europe_pmc". You can also select "openalex" or "arxiv".',open_access_only:'true returns only works with a free full text.'},
 wiki_lookup:{query:'Topic, person, place or organisation name.',language:'Wikipedia language, 2-letter code (default "en"). Supported: en, ar, fr, de, es, zh, ja, ru, tr, pt, it, ko, nl, id, fa, he.',include_wikidata:'true (default) adds the Wikidata QID and short description for disambiguation.',limit:'Maximum articles (1-10, default 5).'},
 sec_edgar_search:{query:'Company name or full-text phrase, e.g. "Apple" or "\\"supply chain risk\\"".',mode:'"filings" (default) searches filing text, "entity" looks up GLEIF legal entities (LEI), "both" does both.',forms:'SEC form types to include, e.g. ["10-K", "8-K"].',entity:'Legal entity name for the GLEIF lookup when mode is "entity" or "both".'},
 tech_registry_search:{query:'Package name, CVE/GHSA id, or RFC number/keyword. Examples: "lodash", "CVE-2021-44228", "RFC 9110".',registry:'"auto" (default) picks from the query; or "osv" (vulnerabilities), "npm", "pypi", "rfc".',ecosystem:'Package ecosystem for OSV, e.g. "npm", "PyPI", "Go", "Maven".',version:'Package version for OSV vulnerability checks, e.g. "4.17.15".'},
 github_search:{query:'GitHub search syntax allowed, e.g. "durable objects language:TypeScript".',kind:'"repositories" (default) or "issues" (issues and pull requests).'},
 gdelt_news:{query:'Keywords to find in news articles worldwide.',language:'Source language, 2-letter code or English name (e.g. "ar" or "arabic").',time_range:'"day", "week" (default), "month" or "year".',timespan:'Exact window instead of time_range, e.g. "36h", "10d", "8w" (1-999 hours, days or weeks).',search_in:'"auto" (default), "fast" (one quick request), "doc", "body_ngrams" (article body terms) or "metadata".',batches:'Advanced: GDELT 15-minute batch timestamps (YYYYMMDDHHMM00) for body_ngrams. Leave unset.'},
 archive_search:{url:'The page URL whose old versions you want.',provider:'"both" (default), "wayback" or "common_crawl".',collection:'One Common Crawl collection id, e.g. "CC-MAIN-2025-08". Use collection or collections, not both.',collections:'Up to 3 Common Crawl collection ids. Use collection or collections, not both.',page_size:'Captures per Common Crawl page (1-5).',max_pages:'Common Crawl index pages to scan (1-4).',cursor:'Continuation object from coverage.common_crawl.next_cursor in a previous response. Pass it back unchanged.',include_content:'true also returns archived page text for up to content_limit captures.',content_limit:'How many captures to return text for when include_content is true (1-2).'},
 discover_site:{url:'Site root or any page on the site, e.g. "https://example.com".',mode:'"auto" (default), "robots", "sitemap" or "feed" (RSS/Atom).',query:'Optional keywords to filter discovered URLs and feed titles.',limit:'Maximum URLs to return (1-50, default 20).'},
 world_bank_indicator:{country:'ISO country code, 2 or 3 letters, e.g. "SAU" or "SA".',indicator:'World Bank indicator code, e.g. "NY.GDP.MKTP.CD" (GDP, current US$).',page:'Result page (1-100) for long series.'},
 eurostat_data:{dataset:'Eurostat dataset code, e.g. "prc_hicp_minr" (inflation).',filters:'Dimension filters, e.g. {"geo":"EU27_2020","coicop18":"TOTAL"}. Narrow them to keep the result small.',last_periods:'How many most recent periods to return (1-12, default 3).'},
 un_comtrade_preview:{year:'Trade year, e.g. 2023.',reporter_code:'Reporting country UN M49 code, e.g. "682" (Saudi Arabia).',partner_code:'Partner country code; "0" means the world (default).',hs_code:'HS product code: "TOTAL" or 2, 4 or 6 digits, e.g. "8528".',flow:'"M" imports (default) or "X" exports.'},
 federal_register_search:{type:'Document type: "RULE", "PRORULE" (proposed rule), "NOTICE" or "PRESDOCU" (presidential document).',page:'Result page (1-100).'},
 research_start:{query:'The research question.',language:'Language of the question: "en", "ar" or "fr".',expansion_languages:'Also research in these languages ("ar", "en", "fr").'},
 research_status:{limit:'Evidence items to return (1-4).'},
 research_session:{limit:'Evidence items to return with status (1-4).',language:'Language of the question: "en", "ar" or "fr".',query:'The research question (start only).'},
 jina_read:{max_chars:'Maximum characters (1000-12000, default 10000).',token_budget:'Stop after about this many tokens (200-10000).',engine:'"direct" or "browser" (renders JavaScript; slower).',respond_with:'"markdown" (default), "text" or "html".',target_selector:'CSS selector to extract only part of the page, e.g. "article".'},
 jina_search:{limit:'Maximum results (1-5, default 5).',max_chars_per_result:'Excerpt length per result (500-3000, default 2000).',country:'2-letter country code, e.g. "sa".'},
 jina_rerank:{query:'What the documents should be relevant to.',documents:'1-16 text excerpts to rank (each up to 1500 characters).',top_n:'Return only the best N (1-16).',model:'"jina-reranker-v3.5" or "jina-reranker-v2-base-multilingual".'},
 brave_search:{count:'Maximum results (1-20).',country:'2-letter country code, e.g. "us".',language:'Search language, 2-3 letter code.',freshness:'"pd" past day, "pw" past week, "pm" past month, "py" past year.',offset:'Result page offset (0-9).'},
 you_free_search:{limit:'Maximum results (1-20).'},
 validate_citation:{quote:'Exact sentence to look for in the source.'},
 search_quality_report:{days:'How many recent days to summarise (1-90, default 30).',view:'"summary" (default) or "daily".',provider:'Only this provider.',category:'Only this query category.',language:'Only this query language.',limit:'Maximum rows (1-40).'},
 evidence_ledger:{limit:'How many recent records to list (1-100, default 20).'},
 tavily_search:{query:'Search query (up to 12000 characters; shorter is better).',search_depth:'"basic" (default), "advanced" (better, costs more), "fast" or "ultra-fast".',max_results:'Maximum results (1-20, default 10).',chunks_per_source:'Relevant chunks per source (1-3), for advanced depth.',time_range:'"day", "week", "month" or "year" (short forms d, w, m, y also accepted).',include_published_date:'true includes each result\'s publication date.',filter_by_published_date:'true applies start_date/end_date strictly to publication dates.',max_age_hours:'Only results newer than this many hours (1-720; -1 for no limit).',include_answer:'true, "basic" or "advanced" adds a short generated answer.',include_raw_content:'true, "markdown" or "text" includes the full page text (large).',include_images:'true includes image results.',include_image_descriptions:'true adds descriptions to image results.',include_favicon:'true includes site icons.',include_domains:'Only these domains (up to 50).',exclude_domains:'Never these domains (up to 50).',include_domains_mode:'"restrict" (only include_domains) or "prefer" (rank them higher).',country:'Country to boost, as an English name, e.g. "saudi arabia".',language:'Result language, e.g. "arabic" or "en".',filter_by_language:'true applies language strictly.',auto_parameters:'true lets Tavily choose search settings automatically.',exact_match:'true requires the exact query phrase.',include_usage:'true (default) reports credit usage.',safe_search:'true filters adult content.',timeout:'Provider timeout in seconds (1-60).'},
 tavily_extract:{urls:'1-20 public https:// URLs to extract.',query:'Optional: rank extracted chunks by relevance to this query.',chunks_per_source:'Relevant chunks per URL (1-5); requires query.',extract_depth:'"basic" (default) or "advanced" (tables, embedded content; costs more).',format:'"markdown" (default) or "text".',include_images:'true includes image URLs.',include_favicon:'true includes site icons.',timeout:'Provider timeout in seconds (1-60).',include_usage:'true (default) reports credit usage.'},
 tavily_map:{url:'Root https:// URL of the site to map.',instructions:'Natural-language guidance for which pages to find (costs more).',max_depth:'Link depth from the root (1-5, default 1).',max_breadth:'Links followed per page (1-500).',limit:'Maximum URLs (1-100, default 50).',select_paths:'Only paths matching these regex patterns, e.g. ["/docs/.*"].',select_domains:'Only these domains or subdomains (regex).',exclude_paths:'Skip paths matching these regex patterns.',exclude_domains:'Skip these domains (regex).',allow_external:'true follows links to other domains.',timeout:'Provider timeout in seconds (10-150).',include_usage:'true (default) reports credit usage.'},
 tavily_crawl:{url:'Root https:// URL of the site to crawl.',instructions:'Natural-language guidance for which pages to extract (costs more).',chunks_per_source:'Relevant chunks per page (1-5); needs instructions.',max_depth:'Link depth from the root (1-5, default 1).',max_breadth:'Links followed per page (1-500).',limit:'Maximum pages (1-100, default 50).',select_paths:'Only paths matching these regex patterns.',select_domains:'Only these domains or subdomains (regex).',exclude_paths:'Skip paths matching these regex patterns.',exclude_domains:'Skip these domains (regex).',allow_external:'true follows links to other domains.',include_images:'true includes image URLs.',extract_depth:'"basic" (default) or "advanced".',format:'"markdown" (default) or "text".',include_favicon:'true includes site icons.',timeout:'Provider timeout in seconds (10-150).',include_usage:'true (default) reports credit usage.'},
 tavily_research:{input:'The research task or question (up to 12000 characters).',model:'"auto" (default), "mini" (faster, cheaper) or "pro" (deeper).',citation_format:'"numbered", "mla", "apa" or "chicago".',include_domains:'Only research these domains (up to 20).',exclude_domains:'Never use these domains (up to 20).',output_length:'"short", "standard" or "long".',output_schema:'JSON Schema ({"properties":{...},"required":[...]}) for a structured report.',files:'Optional attachments: [{"name":"notes.md","data":"<base64>"}]; .txt, .md or .json, 20,000 base64 characters in total.'},
 tavily_research_status:{request_id:'The request_id returned by tavily_research.',include_usage:'true (default) reports credit usage.'},
 tavily_usage:{project_id:'Optional Tavily project id to scope usage.'},
 tavily_logs:{limit:'Maximum log entries (1-100, default 10).',endpoints:'Only these endpoints: "search", "extract", "map", "crawl", "research".',project_id:'Optional Tavily project id.',filter_by_api_key:'true shows only requests made with this server\'s key.'},
 tavily_feedback:{request_id:'Tavily request id the feedback is about (give request_id or session_id).',session_id:'Tavily research session id the feedback is about.',agent_score:'Your relevance score, number or short label.',human_score:'The user\'s relevance score, number or short label. Only send with user consent.',comment:'Free-text feedback (up to 10000 characters).',extra_scores:'Extra labelled scores, [{"label":"accuracy","value":4}].',used_ids:'Result ids that were actually used.',used_urls:'Result URLs that were actually used.',response_delivered:'The answer text that was delivered to the user.'}
});

export function argDescription(tool,name){
 return TOOL_ARG_TEXT[tool]?.[name]??ARG_TEXT[name];
}
// Returns a copy of a raw zod shape with every field described. A curated text
// replaces an existing provider description; fields with neither keep theirs.
export function describeShape(tool,shape){
 const out={};
 for(const [name,field] of Object.entries(shape||{})){
  // A description written next to the field (e.g. src/tavily/register.js) wins.
  const text=field?.description?null:argDescription(tool,name);
  out[name]=text&&typeof field?.describe==='function'?field.describe(text):field;
 }
 return out;
}
