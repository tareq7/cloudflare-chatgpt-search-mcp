# PR69 (f2fe8c5) disposition against the v1.13.0 bundle (b7395f8)

Status of this document: written on branch `review/v113-pr69-reconcile-20261202`, created from
`b7395f8fa413a81728e0603e86240252adc0503c`. The bundle is authoritative. PR69 was not merged,
rebased onto, or applied wholesale.

## 1. What PR69 actually is

* `git merge-base b7395f8 f2fe8c5` = `5194b50` (v1.12.4). PR69 is **one commit** on top of v1.12.4 and does not
  contain the three bundle commits (`e7e0409`, `8783efe`, `b7395f8`). Both claim version 1.13.0 with different content.
* `git diff b7395f8..f2fe8c5` therefore shows the bundle's own work (the five keyless verticals,
  `search_and_verify`, `batch_reads`, native PDF hardening, v113 tests) as *deletions*. Those deletions are an artifact
  of the missing ancestry, not PR69 choices, and are **not** dispositioned as PR69 hunks. The PR's real delta is
  `git diff 5194b50..f2fe8c5` (58 files, +1284/-1313), and that is what is tabulated below.
* PR69's design direction is incompatible with the bundle's constraints in four places:
  1. it deletes the native PDF safe-subset gate, `pdf-pages.js`, the `unpdf` dependency and the PDF tests, and routes PDFs
     to Workers AI `toMarkdown` or, when no `AI` binding exists, to Jina Reader (README: "otherwise read with Jina Reader");
  2. it adds optional Workers AI and Browser Run bindings to `wrangler.jsonc`;
  3. it adds new tools (`search`, `fetch`, `source_search`) that overlap `web_search`, `fetch_page` and the bundle verticals;
  4. it removes `RELEASE_COMMIT` from the coordinator cache key.

Dispositions use: **ported** (taken as written), **adapted** (taken with changes), **rejected** (not taken; reason given),
**deferred** (needs a product decision, ownership outside this task, or a coordinator/server/schema change; not enabled).

## 2. Review findings and where each is resolved

| # | Finding | Repair on this branch | Regression tests (fail on base, pass after) |
|---|---|---|---|
| 1 | No fallback after origin refusal (401/403/451/robots/explicit refusal), including PDFs | A challenge is now an origin refusal: `verifyPassages` (HTML and PDF paths), `batch_read` auto and `validate_citation` stop on `SOURCE_BLOCKED` and never call Reader. 401/402/403/407/451 behaviour is unchanged and guarded. | `tests/pr69-reconcile-refusal-challenge.test.mjs` (finding 1 tests) |
| 2 | Reject challenge/bot-wall pages on all fetch paths | New `src/providers/challenge-pages.js`; enforced in `fetchPage` (2xx and non-2xx, `cf-mitigated`), `readPdfText`, `autoReadPage`, `batch_read provider=jina`, `verifyPassages`, and on provider-cache write and read | `tests/pr69-reconcile-refusal-challenge.test.mjs` (finding 2 tests), `tests/pr69-reconcile-units-challenge.test.mjs` |
| 3 | `dateModified` independent of `published_date` | New `src/core/page-dates.js`; `fetchPage` reports `published_date`, `modified_date` and `date_evidence` separately; `verifyPassages` reports each independently | `tests/pr69-reconcile-dates.test.mjs`, `tests/pr69-reconcile-units-dates.test.mjs` |
| 4 | Cache clipping must keep `truncated` state | `mergeEvidence` honours `truncated`, `content_truncated` and `source_truncated` (the bundle only read `truncated`); provider cache (adapted from PR69) marks every clip and drop | `tests/pr69-reconcile-truncation-cache.test.mjs`, `tests/pr69-reconcile-units-cache.test.mjs` |
| 5 | Cancel unfinished jobs when search completes or is cancelled | `latency_budget_ms` now runs provider jobs in a child run that expires with the budget, aborting in-flight requests; caller cancellation and deadline are propagated and tested | `tests/pr69-reconcile-cancellation.test.mjs` |

Not repairable inside the owned files (see `docs/reconcile/PR69-coordination-interface.md`): `robots.txt` enforcement,
cancel-on-first-failure for sibling jobs in `archive_search`, coordinator-side cache re-validation, schema declaration of the new
fields, and wiring of `run.providerCache`.

## 3. Disposition by file and hunk

### 3.1 Source files in scope (hunk level)

| File | Hunk(s) | Disposition | Reason |
|---|---|---|---|
| `src/core/page-dates.js` (new) | whole file | **adapted** | Same sources (JSON-LD incl. `@graph`/`mainEntity`, meta tags, `<time>`, `Last-Modified`) and bounds. Changes: `modified_date` is a top-level field and never derived from or dropped with `published_date`; `dateCreated`, `dcterms.created` and the generic `name=date` meta are no longer treated as a publication date (a creation or ambiguous date is not a publication date); `modified_before_published` flag added; each date carries its own basis. |
| `src/search.js` | import of `extractPageDates` | **adapted** | Imported, plus the challenge detector. |
| `src/search.js` | `dates` variable and the HTML-branch call before `<script>` removal | **adapted** | Called before scripts are removed (JSON-LD). The bundle's own `extractHtmlMetadata` stays authoritative for `published_date`; page-dates adds `modified_date` and the evidence basis. |
| `src/search.js` | non-HTML branch (`Last-Modified` only) | **adapted** | Kept. |
| `src/search.js` | return-value spread | **adapted** | Replaced by `mergeDates()`, which keeps the bundle's `published_date` and records `html_metadata` as the basis when it disagrees with page-dates. |
| `src/search.js` | (not in PR69) | **added** | Challenge rejection before the empty-text check; non-2xx challenges typed `SOURCE_BLOCKED` with the origin status. |
| `src/research/passages.js` | import `readPdfText, pagesForSpan` removed | **rejected** | Native PDF gate and page mapping are preserved. |
| `src/research/passages.js` | import `aiRerank, aiAvailable`; `readPdfDocument, renderWithBrowser, browserAvailable` | **deferred** | Optional Workers AI and Browser Run paths. Product decision required; not enabled. |
| `src/research/passages.js` | `selectPdfPassages` removed | **rejected** | Required for physical page mapping. |
| `src/research/passages.js` | `assertNotRestricted` exported | **deferred** | Only consumed by PR69's `chatgpt-tools.js`. |
| `src/research/passages.js` | `pdfReader`/`browser` dependency wiring; PDF branch renamed `pdf_markdown_conversion` | **rejected** | Replaces native extraction with AI conversion. |
| `src/research/passages.js` | `let readerError` and `if(!page&&readerError)throw readerError` | **rejected** | Only needed to let the browser fallback run after a Reader failure. The bundle already rethrows when nothing usable exists. |
| `src/research/passages.js` | Browser Run last-resort block | **deferred** | Optional binding; product decision. |
| `src/research/passages.js` | existing `blockedEvidence` page checks | **adapted** | The bundle already had them; they now use the broader detector and are terminal (no Reader). |
| `src/research/passages.js` | semantic rerank via Workers AI | **deferred** | Optional AI. |
| `src/research/passages.js` | `pagesForSpan` mapping removed; `pdf_layout_uncertain` removed | **rejected** | PDF page mapping and layout uncertainty must remain. |
| `src/research/passages.js` | truncation `basis`/`character_limit`/note rewrite | **rejected** | Tied to the removal of PDF-specific truncation basis. |
| `src/research/passages.js` | `extraction_provenance` intermediaries for browser and Workers AI | **deferred** | Belong to the deferred features. |
| `src/research/passages.js` | return object: `source_page_mapping:'unavailable'`, PDF-specific fields removed, warning text | **rejected** | Would drop `document_pages`, `mapped_pages`, `layout_flags`, etc. |
| `src/research/passages.js` | return object: `published_date`, `date_evidence` | **adapted** | Reported only when present, each independently: `published_date`, `modified_date`, `date_evidence`. The PR gated `date_evidence` on `published_date`, which dropped a modified-only page. |
| `src/research/pdf-pages.js` | deleted | **rejected** | Native PDF extraction, the `unpdf` dependency and page mapping are required. |
| `src/research/pdf-safe-subset.js` | deleted | **rejected** | The safe-subset gate is required. |
| `src/research/documents.js` (new) | `readPdfDocument` | **rejected** | Replaces native extraction with unverified AI conversion; when no AI is bound it probes and then lets Reader fetch the PDF. The bundle's `readPdfText` already carries the origin status. |
| `src/research/documents.js` (new) | `renderWithBrowser`, budget constants | **deferred** | Optional Browser Run binding and budget; product decision. |
| `src/providers/aggregate.js` | imports: `open-sources`, `VULNERABILITY_ID`, `workers-ai`, `cache-keys` | **deferred** (open-sources, workers-ai) / **adapted** (cache-keys) | Normalisation and hashing are inlined in `aggregate.js`; no new core module. `VERSION` import ported. |
| `src/providers/aggregate.js` | `SOFT_DEADLINE_MS=12000` and the soft-deadline race (`closed`, `broadJobs`, `PROVIDER_SOFT_TIMEOUT`) | **rejected** | Overlaps the bundle's `latency_budget_ms` budget, which stays authoritative. The cancellation repair is built on the bundle's budget. |
| `src/providers/aggregate.js` | provider cache (`providerTtl`, key, `cacheableRows`, read branch, write line) | **adapted** | Key now includes the post-filter provider query, include/exclude domains, `RELEASE_COMMIT`; `clipForCache` marks every clip and drop and never stores challenge rows; hits are re-filtered; cached groups are excluded from provider-quality telemetry. Inert until the coordinator supplies `run.providerCache`. |
| `src/providers/aggregate.js` | `machineTranslations` and `machine_translations` | **deferred** | Workers AI. |
| `src/providers/aggregate.js` | open-source provider branches (`openalex`, `wikipedia`, `sec_edgar`, `hackernews`, `stackexchange`, `osv`) | **deferred** | OpenAlex, Wikipedia, SEC EDGAR and OSV overlap the bundle's verticals; Hacker News and Stack Exchange are distinct but need routing, schema and secrets decisions. |
| `src/providers/aggregate.js` | `on_snapshot` in the deadline snapshot | **deferred** | Serves the `search` alias. |
| `src/providers/aggregate.js` | Workers AI rerank fallback and `rerank_details` fallback fields | **deferred** | Optional AI. |
| `src/providers/specialized.js` | `source_search` registration, `OPEN_SOURCE_HOSTS` | **deferred** | New tool; overlaps verticals. |
| `src/providers/chatgpt-tools.js` (new) | `search` / `fetch` | **deferred** | Overlapping aliases need an explicit product decision. Defects found in PR69's version that must be fixed before any port: `chatgptFetch` falls back to Reader after a challenge, and a final fallback returns the challenged page itself as `text` (`weak`). |
| `src/providers/open-sources.js` (new) | whole file | **deferred** | See above. |
| `src/providers/workers-ai.js` (new) | whole file | **deferred** | Optional Workers AI; not enabled. |

### 3.2 Core, coordinator, server and schema files (outside ownership; no edits made)

| File | Hunks | Disposition | Reason |
|---|---|---|---|
| `src/core/cache-keys.js` (new) | 1 | **adapted** | Inlined in `aggregate.js`. |
| `src/core/deadline.js` | `providerCache`, `browserBudget` on the run object | **deferred** (interface doc) | `providerCache` passthrough is required to activate the adapted cache; `browserBudget` belongs to Browser Run. |
| `src/core/evidence-analysis.js` | 6 hunks: `machine_translations` (AI); added negation cues (`nothing`, `none`, `neither`, `nor`, `nobody`, `rien`, `ni`); added bound cues (`above`, `below`, `exceed*`, `nearly`, `roughly`, French and Arabic equivalents) | **deferred** | Outside ownership. The cue lists are a candidate for adoption but need the claim-assertion test corpus run first (`nor` and `ni` can negate unrelated clauses). |
| `src/core/provider-routing.js` | 5 hunks (`secConfigured`, new specialists) | **deferred** | Routing for the deferred sources. |
| `src/core/search-quality.js` | 2 hunks: provider set for new sources; skip `g.cached` | **deferred** / **adapted** | Provider set follows the deferred sources. Skipping cached groups is done inside `aggregate.js` (`observeQuality` receives `groups.filter(g=>!g.cached)`), so no change is needed there. |
| `src/core/telemetry.js` | 5 hunks: `origin_refused` class, `ORIGIN` set, placeholder-origin test class | **rejected** (class) / **deferred** (placeholder) | The bundle's `tests/v113-hardening.test.mjs` pins `classifyError({code:'SOURCE_BLOCKED',status:403})==='upstream_error'`. Adding an outcome class changes the telemetry contract; product decision. |
| `src/catalog.js` | 1 hunk: `TOOL_NAMES`/`ADMIN_TOOL_NAMES`/`TOOL_PROFILE` | **deferred** | Changes the advertised catalogue, schema hash and tool count. |
| `src/output-schema.js` | 3 hunks | **deferred** | Needed for the new tools; the new date fields are declared in the interface doc. |
| `src/generated/tool-schema.js` | generated | **rejected** | Regenerate with `npm run schema:sync` after assembler changes. |
| `src/server.js` | 9 hunks: server instructions, `TOOL_PROFILE`, `search`/`fetch`/`source_search` | **deferred** | Overlapping aliases; product decision. |
| `src/coordinator.js` | `ALL_TOOL_NAMES`, new tools in `tasks`/`timing`/`cacheable`/TTL (7 hunks) | **deferred** | Tied to the deferred tools. |
| `src/coordinator.js` | `providerCache()` and `providerCache:` passed to `withDeadline` | **deferred** (interface doc) | Required to activate the adapted cache. |
| `src/coordinator.js` | `browserBudget()` and `browserBudget:` option | **deferred** | Browser Run. |
| `src/coordinator.js` | `CACHE_MAX_ENTRIES=1024`, `CACHE_MAX_BYTES=32 MB` (3 hunks) | **deferred** | Capacity decision; the 60 000-byte per-entry cap remains. |
| `src/coordinator.js` | cache key `search-cache-v15`: drops `RELEASE_COMMIT`, adds `AI`/`BROWSER`/`CONTACT_EMAIL`, normalises query text | **rejected** (drop `RELEASE_COMMIT`) / **deferred** (others) | A same-version redeploy would keep serving evidence produced by older code, including any repaired defect. |
| `src/coordinator.js` | `rerankAvailable` includes `AI`; `secConfigured` import and provider snapshot | **deferred** | AI and SEC source. |
| `src/research/session.js` | 6 hunks: `max_steps` (1 to 3), at most one search per call | **deferred** | Distinct and plausible but outside ownership and not part of the five findings. |

### 3.3 Dependencies, configuration, scripts, CI

| File | Hunks | Disposition | Reason |
|---|---|---|---|
| `package.json` | 2: version `1.13.0`; remove `unpdf` | **rejected** | Version already `1.13.0`; `unpdf` must stay. |
| `package-lock.json` | 4 | **rejected** | Removes `unpdf`. |
| `wrangler.jsonc` | `ai` and `browser` bindings | **rejected** | Workers AI and Browser Run must not be enabled. |
| `scripts/cloud-release.mjs` | 7: `TOOL_PROFILE`/`CONTACT_EMAIL` managed vars; `OPTIONAL_BINDINGS` (`AI`, `BROWSER`); `GLOBAL_KILL_SWITCH` production `"1"` with local `"0"` no longer drift; `RELEASE_PREFLIGHT_ONLY` | **deferred** | Release tooling outside ownership. The kill-switch relaxation is a security-relevant semantic change and needs an explicit release-owner decision; the binding hunks belong with AI/Browser. |
| `scripts/sync-tool-schema.mjs` | 1: `SCHEMA_VERSION` 7 to 8 | **rejected** | The bundle is already at `SCHEMA_VERSION=8` with a different schema. The assembler bumps it again only if the schema changes (interface doc, section 3). |
| `.github/workflows/live-providers.yml` (new) | 1 | **deferred** | Live provider calls by design; this task forbids live calls. |

### 3.4 Documentation and skill files

| File | Hunks | Disposition | Reason |
|---|---|---|---|
| `README.md` | 9 | **deferred** | Documents tools, PDF behaviour (Jina fallback) and bindings that were not adopted. Update after product decisions. |
| `SECURITY.md` | 2 | **deferred** | Describes the optional bindings and secrets of the deferred features. |
| `docs/agensi-listing-dossier.md`, `docs/release-acceptance.md`, `docs/research-output-targets.md` | 1 each | **rejected** | Tool counts (29/35) belong to PR69's catalogue. |
| `docs/v1.12.4-evidence.md` | 1: "Superseded" banner | **rejected** | The native pdf.js path is **not** superseded. |
| `skills/cloudflare-search-mcp/SKILL.md` | 11 | **deferred** | Describes `search`/`fetch`/`source_search` and AI/browser behaviour. |
| `skills/.../references/search-profiles-reference.md` | 7 | **deferred** | Same. |
| `skills/.../references/mcp-setup-guide.md` | 1: version heading | **rejected** | Version already current. |

### 3.5 Tests

| File | Disposition | Reason |
|---|---|---|
| `tests/free-plan-features.test.mjs` (new, 13 tests) | **deferred** | Covers PR69's aliases, AI, browser and sources. The provider-cache, dates, and refusal ideas are re-expressed against the bundle in `tests/pr69-reconcile-*.test.mjs`. |
| `tests/live/providers.test.mjs` (new) | **deferred** | Live network. |
| `tests/pdf-pages.test.mjs`, `tests/pr44-pdf-review.test.mjs`, `tests/pr50-pdf-safety-gate.test.mjs`, `tests/runtime/pdf-safety.test.mjs`, `tests/fixtures/make-pdf.mjs` (all deleted) | **rejected** | Original PDF page-mapping and safety tests are required and all still pass. |
| `tests/cloud-release.test.mjs` | **deferred** | Follows the deferred release-script changes. |
| `tests/fixtures/telemetry-replay.expected.json`, `tests/fixtures/tool-acceptance.json` | **deferred** | Follow the deferred telemetry class and new tools. |
| `tests/integration-consolidation.test.mjs`, `tests/output-schema.test.mjs`, `tests/release-acceptance.test.mjs`, `tests/server.test.mjs`, `tests/runtime/auth.test.mjs`, `tests/runtime/coordinator.test.mjs`, `tests/runtime/research-session.test.mjs`, `tests/review-regressions.test.mjs`, `tests/v192-regression.test.mjs`, `tests/pr47-review.test.mjs` | **deferred** | Count and catalogue edits that follow the deferred tools/profile. Not applied. |

### 3.6 Existing bundle test changed on this branch

`tests/research-passages.test.mjs`: "challenge detection attempts Reader fallback and rejects a repeated challenge" asserted the
behaviour finding 1 forbids (a bot wall being "repaired" through Reader). It is rewritten as "a challenge page is refused
without Reader fallback, while Reader still repairs an empty extraction". The Reader repair of ordinary defects (empty
extraction, JavaScript shell) is kept and asserted. This is the only existing assertion that was changed.

## 4. Behaviour changes to confirm

* A challenge page (Cloudflare "Just a moment", "Attention Required", Akamai "Access Denied", `cf-mitigated: challenge`) now
  ends the read with `SOURCE_BLOCKED`. Previously a 200 challenge in `verify_passages` was retried through Reader.
* `fetch_page` of a challenged page now fails instead of returning the interstitial as content.
* `fetch_page`/`verify_passages` output gains `modified_date` and `date_evidence`; schemas are loose objects, so these are
  accepted but not yet declared (interface doc).
* Detection is structural (challenge title or phrase on a page under 2 500 characters, or the platform challenge header). A
  long article that discusses captchas is not rejected; a legitimate page under 2 500 characters titled "Access Denied" or
  "Security Check" would be.

## 5. Verification record

Environment: Node v24.13.0, `npm ci --ignore-scripts --no-audit --no-fund` (202 packages), real dependencies including `unpdf`,
`cheerio`, `miniflare` and `wrangler`. No live provider calls; network is a stub of `globalThis.fetch` or Miniflare. No
credentials were used.

| Command | Result |
|---|---|
| `npm test` on the unmodified bundle (b7395f8) | 731 tests, 731 pass, 0 fail |
| `npm run package:skill` | pass |
| `npm run check` | pass (syntax check of `src`, `scripts`, `tests`) |
| `npm run schema:check` | pass (38 tools, hash unchanged) |
| `node --test tests/release-acceptance.test.mjs` | 40 tests, 40 pass |
| `node scripts/relevance-benchmark.mjs --check` | pass |
| `node scripts/benchmarks/telemetry-replay.mjs --check` | pass |
| `npm test` on this branch | 762 tests, 762 pass, 0 fail, 0 skipped (731 bundle + 31 new) |
| `npm run test:runtime` | 15 tests, 15 pass |
| `npm run check:deploy` (`wrangler deploy --dry-run`) | pass, 5197.57 KiB, no credentials or network needed |
| `npm audit --omit=dev --audit-level=low` and `npm audit` | 0 vulnerabilities (reported, nothing force-fixed) |

Regression tests were run against the unmodified bundle sources (`git checkout b7395f8 -- src`, then restored) using the
four behavioural files `tests/pr69-reconcile-{refusal-challenge,dates,truncation-cache,cancellation}.test.mjs`
(24 tests): **16 fail on base and pass after the repair; 8 are guards that pass in both** (401/403/451 refusal, refused PDF,
native PDF gate extraction, Reader repair of JavaScript shells, no false positive on long articles, degraded text kept when
Reader returns a challenge, caller deadline abort, request-budget accounting). The seven `*-units-*` files test new modules and
cannot run on base.
