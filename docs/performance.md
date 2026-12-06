# Search merge step: CPU time

Search runs inside the owner coordinator Durable Object (`executeAdmitted` in `src/coordinator.js`). Cloudflare documents 30 s of CPU per Durable Object request by default, but also says Durable Objects share the per-invocation CPU limits of Workers, which is 10 ms on Workers Free. Which limit applies on Workers Free is unclear, so 10 ms is the target for a typical request. Before this change an offline search request with 16 candidates took about 10 ms of CPU in Node, and 33 ms with 64, almost all of it in merging and deduplication.

## Method

`node scripts/benchmarks/merge-cpu.mjs --beir <development sample> --workerd [--src <dir>] [--before <report.json>]` measures a fixed workload (`scripts/lib/merge-workload.mjs`) built from the first four queries of the BEIR development sample (`scripts/benchmarks/beir.py`):

- `mergeEvidence` and `reconciledCandidates`: the call shapes of `docs/ranking-ablation.md` on branch `fix/ranking-ablation`, one provider list of 16 candidates or four lists of 16 (64).
- A whole request: `web_search` (one query) or `deep_search` (four queries), each query answered by a local stub with 5 Jina and 11 Tavily rows, so 16 or 64 candidates. This includes provider parsing and output truncation, which did not change.
- Each case also runs with every body padded to 3,000 characters, the length Jina returns.

Node: CPU time per call from `process.cpuUsage` (50 warm-up calls, then the median and p95 of 60 rounds of 20 calls). workerd, the production runtime, through Miniflare as in `tests/runtime`: Worker clocks do not advance during a request, so wall time is taken outside the Worker as (T(20 calls) − T(0 calls)) / 20 over 30 rounds. Host: Intel Xeon Platinum 8488C, Node v22.23.4, Miniflare 5.20261019.1-beta. "Before" is 48926db, measured with `--src`. No network is used.

## Results

Median ms per call, p95 in parentheses.

| Node | 16 before | 16 after | 64 before | 64 after |
| --- | --- | --- | --- | --- |
| mergeEvidence | 2.35 (3.17) | 1.73 (2.33) | 9.65 (9.97) | 6.64 (7.34) |
| reconciledCandidates | 3.87 (4.56) | 2.76 (3.70) | 16.29 (16.76) | 8.58 (11.92) |
| request (web_search 16, deep_search 64) | 9.63 (10.27) | 2.70 (3.29) | 33.12 (34.97) | 9.57 (11.49) |
| mergeEvidence, 3000-character content | 4.89 (5.13) | 2.39 (2.59) | 19.83 (20.23) | 9.63 (9.89) |
| reconciledCandidates, 3000-character content | 8.67 (9.05) | 3.83 (3.94) | 35.48 (36.23) | 16.21 (16.67) |
| request, 3000-character content | 19.52 (20.41) | 4.61 (5.14) | 69.17 (71.73) | 18.38 (18.89) |

| workerd | 16 before | 16 after | 64 before | 64 after |
| --- | --- | --- | --- | --- |
| mergeEvidence | 1.95 (2.07) | 1.40 (1.48) | 8.00 (8.20) | 5.63 (5.83) |
| reconciledCandidates | 3.26 (3.41) | 2.02 (2.13) | 13.98 (14.67) | 8.56 (9.00) |
| request (web_search 16, deep_search 64) | 7.79 (8.32) | 2.80 (2.97) | 28.62 (31.65) | 10.76 (11.54) |
| mergeEvidence, 3000-character content | 4.03 (4.25) | 2.76 (3.23) | 16.57 (17.12) | 11.36 (11.73) |
| reconciledCandidates, 3000-character content | 7.87 (8.29) | 4.49 (4.84) | 32.26 (33.29) | 18.53 (19.25) |
| request, 3000-character content | 16.53 (16.98) | 5.19 (5.37) | 61.29 (62.45) | 20.83 (22.53) |

A request with `rerank: true` (Node, rerank answered by the stub) went from 16.2 to 4.9 ms for 16 candidates and from 86 to 19 ms for 64 (173 to 35 ms with 3,000-character content), because the rerank pool sort no longer scores lexical overlap twice per comparison.

A one-query search with 16 candidates now takes about 3 ms; a four-query search with 64 candidates is near 10 ms, or 20 ms when every body is 3,000 characters.

## Profile

`node --cpu-prof`, one `deep_search` with 64 candidates (sample text), time under each function per request (Node, profiler overhead included; parts overlap because one function calls another):

| Part | before ms | after ms |
| --- | --- | --- |
| whole request | 35.9 | 11.3 |
| prompt-injection scans (`injectionIndicators`) | 12.4 | 1.5 |
| deduplication (`dedupeContent`) | 10.4 | 3.1 |
| lexical scoring (`lexicalScore`) | 6.0 | 2.7 |
| `mergeEvidence` (includes scans and lexical scoring) | 17.6 | 5.1 |
| provider clients and output truncation | 1.6 | 1.5 |

Before, both reconciliations of a request merged every candidate, `protectEvidence` scanned each row three times (title, body, both joined) and the claim-verification sources were scanned even without `verify_claims`. What remains is one pass of lexical scoring, one deduplication pass and one injection scan per candidate.

## What changed

Every change keeps every output identical; the reason is given for each.

- **One merge per request** (`mergePool` in `src/providers/aggregate.js`). `mergeEvidence(groups, L, L)` returns the first L rows of the unbounded merge: the per-domain cap of L can only skip a row once a bucket holds L rows, and by then L rows are out. The coverage reconciliation already merges without a limit, so the final reconciliation slices that pool. A pool is used only for the same arguments and the same group objects in the same order, so fallback groups get a fresh merge. Rows and their deduplication descriptions are shared between the two calls and never mutated.
- **One injection scan for a clean row** (`protectEvidence`). A pattern that matches one field also matches the newline-joined text (NFKC does not change across the newline; `\b`, `^` and `(?:^|\n)` hold next to it as at a string edge). The joined text is scanned first; field scans, which only decide the order of the flags, run only when it is flagged.
- **Pattern prefilter** (`injectionIndicators`). Patterns are compiled once. Each lists word groups that every match contains; a pattern runs only when the lowercased NFKC text contains a word of each group. In NFKC text every character that the `iu` flags match to an ASCII letter lowercases to that letter (checked over all code points in the test).
- **Challenge pages** (`blockedEvidence`): the body is normalized only when the title is a challenge-page title; it is not used otherwise.
- **Verification sources** are built and scanned only when `verify_claims` is set, the only case that reads them.
- **Deduplication** (`src/core/evidence-analysis.js`): the body is normalized a second time only when it is not ASCII (`normalizeContent` returns its own ASCII results unchanged); sensitive values are computed when a pair first needs them, without the `n't` alternative for text that contains neither `n't` nor `n’t` (that alternative cannot match there, and dropping it changes no other match); whitespace collapsing skips single spaces, which it would replace with themselves.
- **Lexical scoring**: query terms are tokenized once per provider list instead of once per row, terms of ASCII text skip the second `normalizeText` (the identity there), and the rerank pool sort scores each candidate once.

## Equivalence evidence

- `tests/merge-equivalence.test.mjs` compares the new code with a verbatim copy of the 48926db merge step (`tests/fixtures/merge-reference.mjs`) and asserts deep-equal output for `injectionIndicators` (every pattern alternative in several letter cases and widths, 6,000 fuzzed strings with look-alike characters), `protectEvidence` (3,000 records with every text field, arrays and split title/body attacks), `blockedEvidence`, `dedupeContent` (also with descriptions shared between pools), `mergeEvidence` (120 seeded inputs, any limits and filters) and `reconciledCandidates` (40 seeded inputs, with a shared pool, without one and with a pool that must be rejected). Inputs are BEIR-like lists of 16 documents from several providers and queries, the source-choice fixture candidates in Arabic, English and French, duplicates, tracking parameters, trailing-slash aliases, exact and near mirrors, the injection patterns, challenge pages, conflicting and future publication dates, and domain, filetype and date filters. Hand-made cases cover the normalization corner cases (whitespace-only, `n't` and tatweel-before-accent differences).
- The same test runs 13 offline `web_search` and `deep_search` requests and compares them with outputs recorded with 48926db (`tests/fixtures/merge-request-outputs.json`): defaults, no deduplication, date ranges, required dates, domain filters, filetype, site diversification, claim verification, rerank, a reconciliation pool over 100, and the keyless fallback. Quarantined rows are among the returned results.
- Breaking any one of the changes on purpose (field scans skipped, a prefilter word dropped, any pool reused, each normalization shortcut removed) makes the test fail.
- The offline benchmarks produce the same reports as before, key for key: BEIR development and holdout, MIRACL development and holdout, `npm run benchmark`, `npm run benchmark:sources` and `node scripts/benchmarks/telemetry-replay.mjs --check`. No baseline changed.

## Regression guard

`tests/merge-cpu-guard.test.mjs` counts work instead of timing it, so it cannot be flaky. Every text pass of the merge starts with an NFKC normalization, so it wraps `String.prototype.normalize` and counts calls by caller during the offline 16- and 64-candidate requests (built from `guardSample` in `tests/fixtures/merge-scenarios.mjs`). It requires one injection scan per candidate (16 and 64; 112 and 376 before), two challenge-page title checks per provider row (the merge and the count of removed rows; 8 before) and at most 6 normalized characters per input character (5.0 now, 17 to 19 before). Merging twice again or scanning every field again fails it.

## Limits

- Times depend on the host; the ratios are the useful part. Miniflare measures wall time, which equals CPU time here because the workload does no I/O.
- The 64-candidate request with 3,000-character bodies still takes about 20 ms. Most of it is lexical scoring and deduplication, which scale with text length; reducing them further would change how they work, not only how often they run.
