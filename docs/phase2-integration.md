# Phase 2 integration contracts (current as of v1.12.4, schema version 7)

Scope: additive contracts and two unwired helper modules. Nothing here adds an MCP tool, a SQL table, a provider, paid inference or new storage. `VERSION` (`1.12.4`) and `SCHEMA_VERSION` (`7`) were not bumped by this work; the optional output fields below changed the tool schema, so only the generated schema hash moved.

## Output contract: `verify_passages`

`src/output-schema.js` now declares three **optional** fields (older payloads still validate; the object stays loose):

- `extraction_provenance`: `selected_method`, `selection`, `attempts[]` (`method`, `outcome`, optional `reason`, `status`, `quality`), `content_origin` (`origin_response` | `third_party_rendering`), `attributed_source_url`, optional `intermediary`, `fallback_policy`.
- `truncation`: `source_truncated`, `extracted_characters`, `basis` (`none` | `pdf_page_or_character_limit` | `byte_limit` | `character_limit`), optional `character_limit`, `quote_absence_conclusive`, `note`.
- `fallback_reason` (text).

`tests/phase2-integration.test.mjs` validates real `verifyPassages` results (direct and Reader paths) against this schema and rejects wrong types.

## Error catalog

`src/core/error-catalog.js` holds frozen metadata (`retryable`, `class`, `provider_health_failure`, `cacheable`, `description`) for a small set of codes: `SOURCE_ACCESS_RESTRICTED`, `SOURCE_BLOCKED`, `NO_SOURCE_TEXT`, `URL_BLOCKED` (nonretryable) and `BUSY`, `ADMISSION_TIMEOUT`, `ADMISSION_RETRY`, `PROVIDER_COOLDOWN`, `PROVIDER_RECOVERING` (retryable). A test fails if a catalogued code no longer appears in `src`. Unlisted codes behave as before.

`SOURCE_ACCESS_RESTRICTED` means the origin answered HTTP 401, 402, 403, 407 or 451 to the direct read (`LEGAL_RESTRICTION_STATUSES` in `src/research/passages.js`). HTTP 403 is included because an origin that forbids access is treated like any other refusal: the URL is never forwarded to Reader. The status is taken from the page object or from the error (or its cause) raised by the direct read; a 403 whose status is not carried on either is not recognised as restricted.

- It is nonretryable and is **not** a provider-health failure, so it is not added to `tool_metrics.errors`.
- Reader fallback is never attempted for it, so the URL is never sent to `r.jina.ai`.
- It is not cached; every call re-dispatches to the origin.
- `errorResult` adds `retryable` and `error_class` only for catalogued codes. The coordinator reply carries `retryable:false` for nonretryable catalogued codes, and `productionCall` passes `retryable` through. Retryable catalogued codes get `retryable:true` from `errorResult` only.
- Research sessions: the existing `session.js` already treats only its admission set as retryable. A refused source is recorded as checked with `error.code === 'SOURCE_ACCESS_RESTRICTED'` and the advance is not marked `retryable` (unit test; `session.js` is unchanged).

Runtime evidence: `tests/runtime/phase2-restricted.test.mjs` (Miniflare) shows two calls, two origin dispatches, zero Reader dispatches, `errors===0`, and no blocked circuits.

## External evidence ingestion (`src/research/external-evidence.js`) — NOT wired

`ingestExternalEvidence({query,urls,existing_hashes},{verify})` treats caller URLs as leads only. Each accepted URL (at most 8, public http(s), deduplicated; at most `EXTERNAL_EVIDENCE_MAX_CANDIDATES` = 32 supplied entries are examined, and any beyond that are reported as one `rejected` entry with `reason:'candidate_limit_exceeded'` and `omitted_count`) is refetched through the injected `verify(url,query)`; caller text, snippets and hashes are ignored. A record has `counted:true` only if verification yields a non-quarantined passage with `matched_terms >= minimum_matching_terms`, no `source_flags` and a new `extraction_sha256`. Errors are reported as not-counted records with `error_code`; there are no retries. See `EXTERNAL_EVIDENCE_CONTRACT`.

Wiring for the `session.js` owner (not done here): bind `verify` to `(url,query)=>this.execute('verify_passages',{url,query,max_passages:2})`, pass the session's already-counted `extraction_sha256` values as `existing_hashes`, and merge only `counted` records, labelled `origin:'caller_provided'`. Input exposure (a tool argument or session action) and its schema are also undecided and not implemented.

## Provenance lineage (`src/core/provenance-lineage.js`) — NOT wired

`buildLineage(records,{source_url,evidence_id})` is a pure, read-only grouping of `evidence_ledger` records by URL (query and fragment stripped), ordered by `created_at`, bounded to 256 records and 40 sources per record, ignoring malformed records. The 2,048-character URL bound applies to the normalized URL (a long query or fragment that normalization drops is accepted; percent-encoding that expands past the bound is rejected); raw input over 16,384 characters is not parsed. It is not connected to the coordinator or the `evidence_ledger` tool, and no schema was changed for it.

## HTTP conditional revalidation (ETag / If-None-Match) — evaluated, not implemented

The codebase has no ETag or `If-None-Match` handling today. A real benefit needs validators persisted per URL (new storage or a change to the result-cache entry shape) and a 304 path in `fetchPage` and the coordinator cache, which changes cache semantics and storage; both are out of scope. Origin conformance is also uneven for dynamic pages, and a 304 saves bytes but not a dispatch. No tested benefit could be shown without those changes, so nothing was added.
