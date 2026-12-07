# Coordination interface for the assembler (PR69 reconciliation)

The reconciliation branch edits only `src/providers/*` (not the Jina provider), `src/search.js`,
`src/research/passages.js`, `src/research/pdf-pages.js`, `src/core/page-dates.js` and tests. The items below need
`src/coordinator.js`, `src/server.js`, `src/output-schema.js`, `src/generated/*`, `src/core/deadline.js`,
`src/research/orchestrate.js` or release scripts, which this branch did not touch. Items 1 to 4 are small and
mechanical. Items 5 to 7 are product decisions.

Exports this branch adds that the items rely on:

* `src/providers/challenge-pages.js`: `challengeReason(page, headers?) -> string|null`,
  `assertNotChallenge(page, {headers?, status?})` (throws `SOURCE_BLOCKED`), `challengeFromMarkup(text, headers?)`,
  `challengeFromBytes(bytes, headers?)`.
* `src/providers/aggregate.js`: `clipForCache(results) -> {results, truncated, omitted_results}`.
* `src/core/page-dates.js`: `extractPageDates($|null, headers) -> {published_date, modified_date, date_evidence}|null`.

## 1. Activate the provider cache (adapted from PR69, currently inert)

`runSearch` reads `currentRun().providerCache`; without it nothing is cached and behaviour equals the bundle.

`src/core/deadline.js`, `withDeadline`, run object literal: add `providerCache: options.providerCache`.

`src/coordinator.js`, new method on `SearchCoordinator` (as in PR69):

```js
providerCache(){
  return {
    get:key=>{try{return this.readCache(key)?.value??null;}catch{return null;}},
    set:(key,value,ttl)=>{try{return this.writeCache(key,value,Date.now(),ttl);}catch{return false;}}
  };
}
```

Call site, `executeValue`, the `withDeadline(timing[0], ..., timing[1], {forceNew:true, beforeFetch, routingObservations, ...})`
options: add `providerCache: this.providerCache()`.

Contract the aggregate relies on:

* key: `'pv1:'+<64 hex>` (68 characters, inside the existing 128 limit). It already includes `VERSION`, `RELEASE_COMMIT`, the
  post-filter provider query, language, `topic`, `time_range`, dates, domain filters and result-shaping arguments.
* value: `{results:[...], truncated:boolean, omitted_results:number, coverage?:object}`. A hit with `truncated:true` is
  reported as a partial group and its rows carry `content_truncated`/`truncated`.
* ttl: 120 000, 300 000 or 1 800 000 ms (all inside `writeCache`'s 21 600 000 limit).
* `writeCache` refuses payloads over 60 000 bytes and returns `false`; the aggregate treats that as "not cached".
* `fresh:true` bypasses reads and writes.

Keep `this.env.RELEASE_COMMIT` in the tool-level cache key (`search-cache-v14` digest). PR69 removes it; do not take that
hunk, because a same-version redeploy would then serve evidence produced by code that has since been repaired.

No change to `src/core/search-quality.js` is required: cached groups are filtered out before `run.observeQuality`.

## 2. Revalidate tool-level cache hits for challenge pages

After this branch no fetch path returns a challenge page, so new entries are clean. Defence in depth for entries written by a
build without `RELEASE_COMMIT` in its key:

`src/coordinator.js`, `executeValue`, the cache-hit line (`const hit=!fresh&&this.readCache(key);if(hit)return ...`):

```js
import {challengeReason} from './providers/challenge-pages.js';
const rejectedCachedEvidence=(tool,value)=>
  tool==='fetch_page'||tool==='jina_read' ? !!challengeReason(value)
  : tool==='batch_read' ? (value?.results||[]).some(r=>challengeReason(r))
  : false;
// ...
const hit=!fresh&&this.readCache(key);
if(hit&&!rejectedCachedEvidence(tool,hit.value))return {...hit.value,cache:{...}};
```

A rejected hit is treated as a miss (the result is recomputed and overwritten).

## 3. Declare the new response fields

`fetch_page` and `verify_passages` now return `modified_date` and `date_evidence` and (for `fetch_page`) keep `published_date`.
Output schemas are loose objects, so they are accepted today but undeclared.

`src/output-schema.js`:

* `pageFields`: add `published_date:nullable(text), modified_date:nullable(text), date_evidence:opt(metadata)`.
* `verify_passages`: add the same three optional fields.
* `batch_read` rows (`row`): add `content_truncated:opt(bool)`.

Then run `npm run schema:sync` and `npm run schema:check`. The schema hash changes; bump `SCHEMA_VERSION` in
`scripts/sync-tool-schema.mjs` (currently 8) and update any hash pinned in tests.

`date_evidence` shape: `{published:{date,basis}|null, modified:{date,basis}|null, note, modified_before_published?:true, conflicts?:[{field,date,basis}]}`;
bases are `json_ld`, `meta:<name>`, `html_time_element`, `http_last_modified`, `html_metadata` (fallback when the tag is unknown).
`conflicts` (D15) lists page-declared days that differ from the reported one for the same field; Last-Modified is never a conflict.

## 4. `search_and_verify` target selection

`src/research/orchestrate.js` line 52: `if(!row?.url||blockedEvidence(row))continue;`. Use the broader detector:

```js
import {challengeReason} from '../providers/challenge-pages.js';
if(!row?.url||blockedEvidence(row)||challengeReason(row))continue;
```

`verified_sources` entries already pass through `...v`, so they carry `modified_date` and `date_evidence` without a change.

## 5. Cancel sibling jobs on first failure (needs a scope handle in `deadline.js`)

Solved on this branch for the `latency_budget_ms` path (child run expiring with the budget). Not solvable inside the owned
files: `archive_search` (`src/providers/specialized.js`, `const completed=await Promise.all(jobs.map(async([name,p])=>[name,await p]))`)
rejects on the first failing job while the other job's request keeps running, because no abort handle exists for a
group of jobs. `withDeadline` only aborts on its own timer or its parent.

Proposed addition to `src/core/deadline.js`:

```js
// Run tasks under a child signal that follows the caller's run and can also be aborted on demand.
export function cancelScope(){
  const parent=currentRun(), controller=new AbortController();
  if(parent){
    if(parent.signal.aborted)controller.abort(parent.signal.reason);
    else parent.signal.addEventListener('abort',()=>controller.abort(parent.signal.reason),{once:true});
  }
  const derived=parent?Object.create(parent,{
    signal:{value:controller.signal},
    attempts:{get:()=>parent.attempts,set:v=>{parent.attempts=v;}}   // one shared request budget
  }):undefined;
  return {
    run:task=>derived?storage.run(derived,task):task(),
    cancel:reason=>{if(!controller.signal.aborted)controller.abort(reason??new Error('Cancelled.'));}
  };
}
```

Call site in `archiveSearch`: create `const scope=cancelScope()`, start `wayback` and `crawl` through `scope.run(...)`, and
`catch(e){scope.cancel(e);throw e;}` around the `Promise.all`. The same helper would let `runWithinBudget` in `aggregate.js`
drop its nested `withDeadline`. When an assembler adds fields to the run object (for example `providerCache`),
`Object.create(parent)` inherits them, unlike the nested run that `runWithinBudget` builds today (it forwards only
`beforeFetch`, `observeQuality`, `routingObservations` and charges `attempts` back to the parent).

## 6. Product decisions (not made here)

1. **robots.txt.** No fetch path consults robots.txt; only `discover_site` reads it. "Robots refusal" is therefore not
   enforced anywhere, and this branch does not claim it is. Enforcing it costs one extra subrequest per origin on a 50-request
   budget; it could be cached through `run.providerCache`. Decide whether to enforce, and whether a `robots.txt` that is
   unreachable (RFC 9309: 5xx means disallow-all) should block.
2. **Telemetry class for refusals.** PR69 adds `origin_refused` for `SOURCE_ACCESS_RESTRICTED`, `SOURCE_BLOCKED` and
   `NO_SOURCE_TEXT`. The bundle pins `SOURCE_BLOCKED` to `upstream_error` (`tests/v113-hardening.test.mjs`).
3. **`search` / `fetch` aliases, `source_search`, `TOOL_PROFILE`.** Overlap `web_search`, `fetch_page` and the bundle
   verticals. If adopted, PR69's `chatgptFetch` must first stop falling back to Reader after a challenge and stop returning a
   challenged page as `text`.
4. **Workers AI and Browser Run.** Not enabled. If adopted: the PDF path must keep native extraction first, `readPdfDocument`
   must not be the only PDF path, and any browser rendering must refuse origins that returned 401/402/403/407/451 or a
   challenge.
5. **Release script.** PR69 lets production `GLOBAL_KILL_SWITCH="1"` with local `"0"` pass drift checks. That changes a
   security-relevant rule and needs the release owner's decision.
6. **Claim-check cue lists.** PR69's added negation and bound cues in `src/core/evidence-analysis.js` are a candidate; run the
   claim-assertion corpus first (`nor`, `ni`).
