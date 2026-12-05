// What an agent should do after each error. Every error result carries
// `retryable`, a one-sentence `hint` and, when one can be built, `suggested_call`
// with corrected arguments. tests/agent-interface.test.mjs fails if a code used in
// src/ has no entry here.
import {errorMetadata} from '../core/error-catalog.js';

const R=(retryable,hint)=>Object.freeze({retryable,hint});
export const ERROR_GUIDE=Object.freeze({
 INVALID_ARGUMENT:R(false,'Fix the arguments listed in `fields` and call again; `suggested_call` has a corrected call when one could be built.'),
 UNKNOWN_TOOL:R(false,'Call one of the tools in `available_tools`; `did_you_mean` lists the closest names.'),
 // Uncatalogued failures are not retried: a deterministic bug would only repeat.
 TOOL_FAILED:R(false,'An unexpected failure. Repeating the same call is unlikely to help; try different arguments, another tool or another source.'),
 // Capacity and timing
 BUSY:R(true,'The server is busy. Wait a few seconds and retry the same call.'),
 ADMISSION_TIMEOUT:R(true,'The request waited too long in the queue. Retry in a few seconds.'),
 ADMISSION_RETRY:R(true,'Retry the same call now.'),
 DEADLINE_EXCEEDED:R(true,'The call ran out of time. Retry with fewer queries, a smaller limit or a latency_budget_ms to get partial results.'),
 LATENCY_BUDGET_EXCEEDED:R(true,'latency_budget_ms ran out before any results arrived. Raise it or narrow the query.'),
 BUDGET_EXHAUSTED:R(false,'This call reached its outside-request budget. Split the work into smaller calls.'),
 CANCELLED:R(true,'The request was cancelled. Retry if you still need the result.'),
 RATE_LIMITED:R(true,'The provider is rate limiting. Wait for retry_after (or about a minute) before retrying, or use another tool.'),
 PROVIDER_COOLDOWN:R(true,'The provider is cooling down after errors. Wait for retry_after, or use another tool now.'),
 PROVIDER_RECOVERING:R(true,'The provider is being re-checked after errors. Retry shortly or use another tool.'),
 SERVICE_DISABLED:R(false,'The owner has disabled the service. Do not retry; tell the user.'),
 SERVICE_UNAVAILABLE:R(true,'The research store is unavailable on this connection. Retry later or use web_search instead.'),
 KILL_SWITCH_STATE_UNVERIFIABLE:R(false,'Release readiness could not be confirmed. Not a tool-call problem; tell the owner.'),
 READINESS_UNAVAILABLE:R(true,'Readiness is temporarily unavailable. Retry later.'),
 RPC_FAILED:R(true,'An internal call failed. Retry once.'),
 REMOTE_TOOL_FAILED:R(true,'An internal tool call failed. Retry once.'),
 RESERVATION_EXISTS:R(true,'A duplicate internal reservation was refused. Retry the same call.'),
 INVALID_RESERVATION:R(false,'Internal reservation error. Not caused by your arguments; tell the owner if it repeats.'),
 // Providers
 PROVIDER_NOT_CONFIGURED:R(false,'That provider is not set up on this server. Use web_search, which routes to configured providers.'),
 PROVIDER_DISABLED:R(false,'That provider is turned off on this server. Use web_search instead.'),
 PROVIDER_FAILED:R(true,'One provider failed. The others may still have results; retry once or use web_search.'),
 JINA_KEY_REQUIRED:R(false,'Jina needs an API key that is not configured. Use web_search, fetch or batch_read instead.'),
 JINA_AUTH_FAILED:R(false,'The Jina key was rejected. Use web_search, fetch or batch_read instead, and tell the owner.'),
 JINA_CREDITS_EXHAUSTED:R(false,'Jina credits are used up. Use web_search, fetch or batch_read instead.'),
 JINA_RATE_LIMITED:R(true,'Jina is rate limiting. Wait about a minute or use fetch_page instead.'),
 JINA_UNAVAILABLE:R(true,'Jina is temporarily unavailable. Retry later or use fetch_page.'),
 JINA_INVALID_RESPONSE:R(true,'Jina returned an unusable response. Retry once or use fetch_page.'),
 TAVILY_INVALID_RESPONSE:R(true,'Tavily returned an unusable response. Retry once or use web_search.'),
 TAVILY_HTTP:R(true,'Tavily returned an HTTP error. Retry once; if it repeats, use web_search.'),
 UPSTREAM_HTTP:R(true,'The upstream service returned an HTTP error. Retry once, or check http_status: 404 means the resource does not exist.'),
 UPSTREAM_API_ERROR:R(false,'The upstream API rejected the request. Check the arguments (codes, ids, filters) against the tool description.'),
 UPSTREAM_API_WARNING:R(false,'The upstream API returned a warning; the result may be incomplete.'),
 INVALID_RESPONSE:R(true,'The upstream service returned an unexpected response. Retry once or use another tool.'),
 UNSUPPORTED_HTTP_STATUS:R(false,'The upstream service answered with an unsupported status. Try another source.'),
 // Sources and reading
 URL_BLOCKED:R(false,'Only public http(s) URLs are allowed (no localhost, private IPs or credentials). Use another URL.'),
 SOURCE_ACCESS_RESTRICTED:R(false,'The website refuses access (login, payment or legal restriction). Do not retry or work around it; pick another source.'),
 SOURCE_BLOCKED:R(false,'The website returned a bot challenge instead of content. Pick another source.'),
 NO_SOURCE_TEXT:R(false,'No readable text could be extracted. Try batch_read with provider "auto", or another source.'),
 PAGE_EMPTY:R(false,'The page has no readable text. Try fetch (it falls back to a rendering reader) or another source.'),
 NO_USABLE_RESULTS:R(false,'Results were all blocked or challenge pages. Rephrase the query or use another tool.'),
 UNSUPPORTED_CONTENT_TYPE:R(false,'This tool cannot read that file type. Use fetch or batch_read with provider "auto".'),
 UNSUPPORTED_ENCODING:R(false,'The page uses an unsupported text encoding. Use fetch or batch_read with provider "jina".'),
 PDF_CONTENT:R(false,'The URL is a PDF. Use fetch or verify_passages, which handle PDFs.'),
 REDIRECT_DENIED:R(false,'The site redirected somewhere that is not allowed. Use another URL.'),
 INVALID_REDIRECT:R(false,'The site sent a broken redirect. Use another URL.'),
 TOO_MANY_REDIRECTS:R(false,'The site redirects in a loop. Use another URL.'),
 RESPONSE_TOO_LARGE:R(false,'The result was too large. Call again with a smaller limit or max_chars, fewer urls, or detail "brief".'),
 DIRECT_READ_FAILED:R(true,'Reading the page directly failed. Try fetch, which falls back to a rendering reader.'),
 READER_FAILED:R(true,'The rendering reader failed. Retry once or use another source.'),
 VERIFY_FAILED:R(true,'Checking this source failed. Retry once or check another source.'),
 STEP_FAILED:R(true,'A research step failed. Call research_next again; the session continues.'),
 SEMANTIC_POOL_TOO_SMALL:R(false,'Too few passages to rank by meaning; keyword ranking was used instead.'),
 SEMANTIC_RERANK_FAILED:R(true,'Semantic ranking failed; keyword ranking was used instead.'),
 INVALID_RERANK_MODEL:R(false,'Use rerank_model "jina-reranker-v3.5" or "jina-reranker-v2-base-multilingual", or leave it unset.'),
 // PDFs
 PDF_INVALID:R(false,'The file is not a valid PDF. Try another copy of the document.'),
 PDF_BYTE_LIMIT:R(false,'The PDF is too large to read here (over 2 MB). Try another copy or the HTML version.'),
 PDF_PAGE_LIMIT:R(false,'The PDF has too many pages to read here. Try a shorter version or another source.'),
 PDF_TIME_LIMIT:R(false,'Reading the PDF took too long. Try another copy or the HTML version.'),
 PDF_NO_TEXT_LAYER:R(false,'The PDF is scanned images without text. Use an OCR tool or another source.'),
 PDF_PARSE_FAILED:R(false,'The PDF could not be parsed. Try another copy of the document.'),
 PDF_AMBIGUOUS_STRUCTURE:R(false,'The PDF structure is not supported natively; the rendering reader is used when available.'),
 PDF_UNSUPPORTED_ENCODING:R(false,'The PDF encoding is not supported natively; the rendering reader is used when available.'),
 // Archives and news data
 INVALID_COLLECTION:R(false,'Use a Common Crawl collection id like "CC-MAIN-2025-08", or leave collection unset.'),
 INVALID_CURSOR:R(false,'Pass coverage.common_crawl.next_cursor back exactly as returned, with the same url.'),
 INVALID_RANGE:R(false,'The archive byte range is invalid. Call archive_search again without content options.'),
 INVALID_WARC:R(false,'The archived record could not be read. Try another capture.'),
 INVALID_WARC_REFERENCE:R(false,'The archive reference is invalid. Call archive_search again for fresh captures.'),
 UNSUPPORTED_WARC:R(false,'That archived record format is not supported. Try another capture.'),
 WARC_TARGET_MISMATCH:R(false,'The archived record is for a different URL. Try another capture.'),
 DATASET_FAILED:R(true,'A GDELT data file could not be read. Retry with search_in "fast".'),
 DATASET_MISSING_CACHED:R(true,'A GDELT data file is missing. Retry later or use search_in "fast".'),
 NO_DATASET_FILES_READ:R(true,'No GDELT data files could be read. Retry with search_in "fast" or a shorter time_range.'),
 DOC_NOT_REQUESTED:R(false,'Informational: the GDELT DOC API was not used in this mode.'),
 FALLBACK_UNSUPPORTED_QUERY:R(false,'This query form is not supported by the fallback source. Use simpler keywords.'),
 UNSUPPORTED_QUERY:R(false,'The query uses syntax this source does not support. Use plain keywords.'),
 INVALID_DATE_RANGE:R(false,'Use start_date and end_date as YYYY-MM-DD, not in the future, with start_date not after end_date.'),
 // Research
 RESEARCH_NOT_FOUND:R(false,'The research job does not exist or expired (after 7 days). Start a new one with research_start.'),
 RESEARCH_BUSY:R(true,'A step is still running for this job. Call research_status, then research_next when in_flight is false.'),
 RESEARCH_STORAGE_FULL:R(false,'Too many stored research jobs. Delete a finished one with research_stop (delete: true).'),
 IDEMPOTENCY_CONFLICT:R(false,'This request_key was already used for a different research request. Omit request_key or use a new one.')
});

export function guideFor(code){
 if(typeof code==='string'&&code.startsWith('TAVILY_HTTP_'))return ERROR_GUIDE.TAVILY_HTTP;
 return Object.hasOwn(ERROR_GUIDE,code)?ERROR_GUIDE[code]:ERROR_GUIDE.TOOL_FAILED;
}

const SEARCH_TOOLS=new Set(['web_search','deep_search','search_and_verify','search']);
// A corrected call for common runtime failures, when the fix is mechanical.
export function suggestedCallFor(code,tool,args={}){
 const call=(name,a)=>({tool:name,arguments:a});
 if(!tool)return undefined;
 if((code==='DEADLINE_EXCEEDED'||code==='RESPONSE_TOO_LARGE')&&SEARCH_TOOLS.has(tool)){
  const next={...args};
  if(Array.isArray(next.queries)&&next.queries.length>2)next.queries=next.queries.slice(0,2);
  if(tool!=='search')next.limit=Math.min(5,next.limit||10);
  if(tool!=='search')next.detail='brief';
  if(code==='DEADLINE_EXCEEDED'&&tool!=='search')next.latency_budget_ms=20000;
  return call(tool,next);
 }
 if(code==='RESPONSE_TOO_LARGE'&&Number.isInteger(args.max_chars))return call(tool,{...args,max_chars:Math.max(1000,Math.floor(args.max_chars/2))});
 if(code==='RESPONSE_TOO_LARGE'&&Array.isArray(args.urls)&&args.urls.length>1)return call(tool,{...args,urls:args.urls.slice(0,Math.ceil(args.urls.length/2))});
 // Dropping request_key only helps when the caller gave one; otherwise the same call would fail again.
 if(code==='IDEMPOTENCY_CONFLICT'&&(tool==='research_start'||tool==='research_session')&&args?.request_key!==undefined){const {request_key,...rest}=args;return call(tool,rest);}
 if(code==='RESEARCH_BUSY'&&args.job_id)return call('research_status',{job_id:args.job_id});
 if(['PROVIDER_NOT_CONFIGURED','PROVIDER_DISABLED','JINA_KEY_REQUIRED','JINA_AUTH_FAILED','JINA_CREDITS_EXHAUSTED'].includes(code)&&args.query&&!SEARCH_TOOLS.has(tool))return call('web_search',{query:args.query});
 if(['PROVIDER_NOT_CONFIGURED','JINA_KEY_REQUIRED','JINA_AUTH_FAILED','JINA_CREDITS_EXHAUSTED','UNSUPPORTED_CONTENT_TYPE','PDF_CONTENT','PAGE_EMPTY'].includes(code)&&args.url&&tool!=='fetch')return call('fetch',{id:args.url});
 return undefined;
}

// The structured error value placed in structuredContent (and as JSON text).
export function errorValue(error,{tool,args}={}){
 const code=error?.code||'TOOL_FAILED',meta=errorMetadata(code),guide=guideFor(code);
 const retryable=typeof error?.retryable==='boolean'?error.retryable:typeof meta?.retryable==='boolean'?meta.retryable:guide.retryable;
 const suggested=error?.suggested_call||suggestedCallFor(code,tool,args);
 return {
  error:String(error?.message||error||'Tool failed.').slice(0,500),code,retryable,
  // A provider's own INVALID_ARGUMENT has no fields list; the message names the problem.
  hint:error?.hint||(code==='INVALID_ARGUMENT'&&!error?.fields?'Change the argument described in error and call again.':guide.hint),
  ...(meta?{error_class:meta.class}:{}),
  ...(Number.isInteger(error?.status)?{http_status:error.status}:{}),
  ...(error?.retryAfter?{retry_after:String(error.retryAfter).slice(0,100)}:{}),
  ...(error?.fields?{fields:error.fields}:{}),
  ...(error?.accepted_arguments?{accepted_arguments:error.accepted_arguments}:{}),
  ...(error?.did_you_mean?{did_you_mean:error.did_you_mean}:{}),
  ...(error?.available_tools?{available_tools:error.available_tools}:{}),
  ...(suggested?{suggested_call:suggested}:{})
 };
}
