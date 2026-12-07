# Offline benchmarks: method and thresholds

These benchmarks score the MCP's own steps on labeled public data. They never call a search, reading or reranking provider, so they cost nothing to run and are safe in CI.

| Benchmark | Code under test | Data | Splits |
| --- | --- | --- | --- |
| Source choice (`scripts/benchmarks/source-choice.mjs`) | which three sources `searchAndVerify` reads first | 60 hand-labeled candidate lists (`source-choice-fixtures.json`) | one set (see limitations) |
| Source choice, real set (`source-choice.mjs --fixtures …`) | the same | real web search results for sampled Wikidata organisations, labeled mechanically (`source-choice-real/`, see below) | development 58 (`source-choice-real-dev.json`); holdout 51, reserved (`source-choice-real-holdout.json`) |
| BEIR ranking (`beir-ranking.mjs`) | `mergeEvidence` reordering of 16 fixed candidates | BEIR SciFact, NFCorpus, FiQA test queries with BM25 candidates (`beir.py`) | development 80 per dataset; holdout the next 80 |
| SciFact passages (`passages.mjs`) | `verifyPassages` passage selection and quote matching | SciFact claims with annotated evidence sentences (`scifact_passages.py`) | development: validation claims (209 pairs, 188 claims); holdout: train claims (564 pairs) |
| MIRACL ranking (`miracl-ranking.mjs`) | `mergeEvidence` on dataset-provided candidates, Arabic, English, French | MTEB MIRACLReranking | development, holdout, fresh |
| Ranking ablation (`ranking-ablation.mjs`) | each signal of the `mergeEvidence` order, blend/cap/prior grids, deduplication and recorded Jina rankings | the BEIR and MIRACL samples above | development via `ablate`; holdout and fresh only via `confirm` |
| D03/D07 strategy comparison (`strategy-comparison.mjs`, `npm run benchmark:strategies`) | benchmark-only alternatives to the `mergeEvidence` order (provider order, RRF, lexical tie-break, authority intent, rerank pool), never `src/` | source-choice real development set, a seeded two-provider simulation of it, synthetic pools; committed BEIR/MIRACL development results | development only; all previously exposed holdouts refused as confirmation |
| D16 canonicalization (`canonicalization.mjs`) | `mergeEvidence` URL merging and `reconciledCandidates` content deduplication | 8 labelled candidate lists, 39 candidates (`canonicalization-fixtures.json`), including the IANA diagnostic variants and Kubernetes versioned subdomains | one set, acceptance thresholds in the file |
| D21 portable replay (`d21-replay-ingest.mjs`) | ingest of recorded provider results into a judged pool; no scoring of its own | 30 hand-written queries (`d21-manifest.json`) and replay files recorded against them | development 15; holdout 15, only with `--holdout` |
| D21 collection orchestration (`d21-collect.mjs`) | request planning, pre-dispatch budget and entitlement checks, Brave sanitizing, replay export and a per-dimension report; no scoring of its own | the D21 manifest; mocked runs use the synthetic transport only | development 15 by default; holdout only with `--holdout` at every step |

The ranking ablation, its pre-registered decision rule and its results are in [ranking-ablation.md](ranking-ablation.md). The D03/D07 strategy comparison, its pre-registered gates and its decision (no promotion: proxy-only labels) are in [d03-d07-ranking-investigation.md](d03-d07-ranking-investigation.md).

The CPU cost of the merge step is measured separately (`merge-cpu.mjs`, no baseline): see `docs/performance.md`.

## D16 canonicalization and deduplication

`npm run benchmark:canonicalization` (`node scripts/benchmarks/canonicalization.mjs --check`) runs each case of `canonicalization-fixtures.json` through the real `mergeEvidence` and `reconciledCandidates` and reports the spec §22 measurements. Every candidate carries a gold `source` label (one URL resource), a `family` label (the same content for the same version), and a `relevant` label. The implementing agent assigned these labels by machine from URL semantics; they are not independent human judgments. Pairs are counted within a case and summed over cases.

| Metric | Before (22668e8) | After |
| --- | --- | --- |
| Canonicalization precision / recall (pairs in one merged row vs same `source`) | 1 / 0.4348 | 1 / 1 |
| Duplicate-detection precision / recall (pairs in one content family vs same `family`) | 0.8 / 0.9333 | 1 / 0.9667 |
| False-merge rate (different-family pairs placed in one family) | 0.1 | 0 |
| Unique relevant sources (families with a relevant candidate; expected 16) | 18 | 17 |
| Relevant candidates lost through deduplication (of 33) | 0 | 0 |
| Citations retained (safe citation URL listed in its row) | 1 | 1 |

Before, the three IANA diagnostic variants were three rows, and Kubernetes 1.32, 1.33 and 1.34 subdomains with identical text were one family. The remaining duplicate-recall miss and the extra relevant row both come from one case. A signed S3 URL with an added `utm_source` stays a separate row, because its signature may cover that parameter. `--check` fails when a metric misses the file's `acceptance` block. `tests/canonicalization-benchmark.test.mjs` runs the same check.

## No paid API use

- Evaluators run inside `withoutNetwork` (`scripts/lib/paired-stats.mjs`): any `fetch` during scoring throws, so an accidental provider call fails the run instead of spending credits. Search and reading are stubs or injected page text.
- The Python samplers only download dataset files from Hugging Face at a pinned revision. Each file is checked against a SHA-256 in the script, written to its own exclusively created temporary file, and renamed into the cache only after the check (`pinned_fetch.py`).
- The workflows that run them (`ci.yml`, `benchmarks.yml`, `miracl.yml`) use no secrets and no provider keys; `tests/benchmark-tier1.test.mjs` checks that `benchmarks.yml` references no secrets.

## D21 portable manifest and replay ingest

`scripts/benchmarks/d21-manifest.json` is a fixed, portable query set: 30 queries, 10 each in English, Arabic and French, 5 development and 5 holdout per language. Each query has a stable ID (`d21-<language>-<split>-<nn>`), and a SHA-256 of its ID, language, split and text. `content_sha256` covers the whole manifest, including the budgets and the `version`. Changing a query needs a newly approved query-set version and new hashes, and replay files recorded against the old version are then refused. The validator (`scripts/lib/benchmark-manifest.mjs`) rejects any count other than 30, any language/split cell other than 5, duplicate IDs, duplicate normalized query text, text shared between dev and holdout, unknown keys and stale hashes. The D21 holdout is new. It does not change or reuse the BEIR, MIRACL, SciFact or source-choice holdouts. A test checks that every D21 query is disjoint from the committed query sets, and that the existing holdout samples still have their pinned hashes.

**Budgets.** The manifest declares `max_upstream_searches` 100, `max_tavily_credits` 30, `max_jina_reranks` 30 and `max_cost_usd` 0. A manifest may declare lower budgets, never higher ones. Ingest sums the usage of every record and fails if any total exceeds its budget: a total at the limit passes, the limit plus one fails.

**Fail closed.** Every replay record states `upstream_searches`, `tavily_credits`, `jina_reranks` (non-negative integers) and `cost_usd` (a non-negative number). The replay states each allowed provider's plan as `{plan, paygo}`, with `plan` one of `free`, `free_trial`, `startup_grant` and `paygo` literally `false`. Ingest rejects the replay when any of these is missing, null, a string, negative, fractional where an integer is required, unknown, or `paygo: true`. Unknown usage is never treated as zero. A counter must also be 0 for providers that do not spend it, such as Tavily credits on a Brave record.

**Brave: aggregate counts only.** A Brave record carries `aggregate: {result_count, distinct_domain_count}` and nothing else. Ingest rejects a record that has any other key (`url`, `urls`, `title`, `snippet`, `description`, `results`, `extra_snippets`, `ranking`, domain lists) or a non-integer count, and its error messages do not quote the record. The whole replay is validated before anything is written, so the CLI writes no output and exits non-zero when a record is rejected. The pool keeps Brave data only under `provider_aggregates.brave`.

**Ingest.** `node scripts/benchmarks/d21-replay-ingest.mjs --replay <recorded.json> --output <pool.json>` reads recorded data only. It installs a `fetch` guard and makes no provider call. It checks that the replay names this manifest (benchmark, version, `content_sha256`). It also checks that every record names a known query ID with the matching `query_sha256` and a provider in the manifest allowlist, with no duplicate query/provider pair. Rankings and judgment document identifiers must use canonical http(s) URLs without credentials; empty rankings are accepted. Self-declared independent-human replay labels are refused pending trusted provenance. Unknown keys are refused at every level. Holdout records are refused unless `--holdout` is passed. The output is a judged pool (`scripts/lib/judgments.mjs`). Ingest rejects any scored query missing any included ranked provider ranking; ablation items preserve the same cutoff as the judged pool. `rankings` holds the replay's `ranking_provider`, and `rankings_by_provider` holds every ranked provider. Score the output with `judged-pool.mjs --pool <pool.json>`. `toAblationItems` in `scripts/lib/replay-ingest.mjs` turns the same pool into items for `offlineEvaluate` in `ranking-ablation.mjs`. `npm run benchmark:d21-manifest` validates the manifest. The format is shown in `tests/fixtures/d21-replay.synthetic.json`, whose rankings and grades are synthetic test values, not provider output or human judgments. With 5 queries per cell, one query moves a per-language split mean by up to 0.2, so D21 checks portability and accounting. It does not have the statistical power to compare rankings.

## D21 collection orchestration

`scripts/benchmarks/d21-collect.mjs` (library: `scripts/lib/d21-collection.mjs`, `scripts/lib/d21-report.mjs`) turns the D21 manifest into a request plan, runs the plan through an injected backend, exports the recorded data in the replay format above and reports on it. **No live collection has been performed.** The repository ships no live transport: the CLI collects only with `--mock`, which uses the synthetic transport (`scripts/lib/d21-synthetic-transport.mjs`, generated results on `example.org` hosts). A real collection needs a separately authorized run. That run must declare and verify free-plan entitlements and inject its own transport through the library.

Every collection, mocked or recorded, requires a shared durable budget journal (`journalPath`, `scripts/lib/d21-budget-journal.mjs`) on a local filesystem supporting exclusive creation, atomic rename and fsync. All processes using the same budget must use the same canonical journal path; the journal is the budget scope, and a second journal is a second budget. A run holds the journal's exclusive lock from start to finish, so a concurrent run against the same budget is refused (`journal_locked`) before it dispatches anything. Under the lock, before the first request, the whole plan's declared cost must fit the budgets less the committed usage (`budget_refused`), and the stated prior usage must equal the journal's committed usage (`journal_prior_mismatch`). A plan that was already dispatched is never run again (`journal_replay`). These refusals throw, dispatch nothing and leave the journal unchanged. The journal then reserves each request's declared cost, persisted with fsync before transport dispatch, records settled usage and keeps completed collection audits. Nothing is retried: a request that threw or timed out is charged at its full reservation and not sent again. The mock CLI uses a private temporary journal because the synthetic transport spends nothing. An interrupted, timed-out or accounting-aborted run fails closed until an operator reconciles the journal with provider billing; automatic replay is prohibited. Do not delete orphan locks or reset the ledger to bypass accounting. The mock CLI remains offline. Reports using a judged pool must also supply its original judgment source (`--judgments`); exports preserve the source license and reject mismatches. Output files are create-only.


**Plan.** `buildRequestPlan(manifest, config, {splits})` is pure and deterministic. It verifies the manifest hashes first. It then lists one request per query and provider, in manifest query order and then config provider order. Each request carries the query ID and hash, language, split, provider, backend kind, `max_results` and the declared cost it will reserve. The plan carries the budgets and planned totals, and `plan_sha256` over its own content. The provider config (`tests/fixtures/d21-provider-config.mock.json` shows the format) must declare each manifest provider once, with:

- a backend: `direct` or `remote_mcp`;
- `max_results` within the API or MCP tool limit: Brave 20, Tavily 20, Jina 16;
- a full `cost_per_request`;
- an `entitlement` of `{plan, paygo}`, with the same rules as replay `plans`.

The plan fails closed in these cases:

- a counter the provider is metered on is declared as 0 (an undeclared upstream cost);
- the plan is paygo, paid or unknown;
- the planned totals exceed a budget.

Splits default to dev; holdout needs `--holdout`. `verifyPlan` rebuilds the plan from the manifest and the plan's own provider declarations. It refuses any edited, reordered or stale plan.

**Backends.** `createDirectBackend(provider, transport)` uses a provider adapter with a symbolic endpoint (`brave.web_search`, `tavily.search`, `jina.rerank`). The transport's `send({provider, endpoint, params})` resolves to `{status, body, usage}`. `createRemoteMcpBackend(provider, transport)` calls this server's tools (`brave_search`, `tavily_search`, `jina_rerank`). The transport's `callTool({name, arguments})` resolves to `{result, usage}`. Neither has a default transport, and the code holds no endpoint address or credential. Jina is a reranker: it orders the candidates that the ranked search provider named in `candidates_from` (Tavily; never Brave) returned for the same query. Candidate titles and snippets stay in memory only until that rerank, and records keep URLs only.

**Before the first dispatch.** Under the journal lock, the collector asks the injected `entitlement(provider)` for every provider in the plan, then checks that the whole plan fits the remaining budget. If any answer is not the declared no-charge plan with `paygo: false`, the run is refused with `entitlement_refused`; if the check throws or is unavailable, it is refused with `entitlement_check_error`, which fails closed in the same way but is not reported as a confirmed refusal. A refused run throws, writes no collection and dispatches nothing.

**Before each dispatch.** The collector does two checks, in this order:

1. It asks `entitlement(provider)` again. The answer must be a known no-charge plan, with `paygo: false`, and equal to the plan's declaration.
2. It reserves the request's declared cost against the budgets, less the committed usage, and persists the reservation.

Prior usage is required: `--fresh-budget` or `--prior-usage <usage.json>`. If either check fails, the request is recorded as `refused` (`entitlement_refused`, `entitlement_check_error` or `budget_refused`) and never reaches the transport. The run then halts. Each request has a deadline (`requestTimeoutMs`, default 30 s): a request that does not settle in time is aborted through its signal, recorded as `request_timeout`, charged at its reservation, and the run halts until the journal is reconciled. After dispatch, the reservation is settled with the usage the transport metered. These cases abort the run, and an aborted collection is never exported:

- usage that is missing or unparseable (`usage_unknown`, charged at the full reservation);
- usage above the reservation (`usage_exceeds_reservation`, still charged, so the overrun is on record).

A transport that throws is recorded as `transport_error` and charged at its reservation. Errors are recorded by class only, never by message.

**Brave and labels.** Brave responses are reduced to `{result_count, distinct_domain_count}` as soon as they are parsed. No Brave URL, title or snippet is kept in memory-held records or written to any file. Reading a collection back refuses Brave records with any other field. The collector emits no relevance labels. `export` copies judgments unchanged from an existing judged source, a replay or judged pool file, passed as `--judgments`. The source's `judgment_origin` must be `synthetic_fixture` or `public_qrels`. `independent_human` and assessors that declare `kind: "human"` or `independent: true` are refused as self-declared provenance.

**Export.** `export` writes only the fields the strict ingest allows:

- query ID and hash, and provider;
- metered usage;
- canonical URLs for ranked providers;
- aggregate counts for Brave;
- plans from the declared entitlements.

It then checks its own output with `ingestReplay`. A partial collection (errors, skips, a halt, or planned requests without a record) needs `--allow-partial`, and the export then says in `limitations` what is missing and what it cost. A collection marked `complete` with fewer records than planned is rejected when read back. Judgments for a query that lacks a ranking from any ranked provider are left out of the partial export and the query is listed in `limitations`; no empty ranking is invented for it. The judgments source must name this manifest and prove each judged query by ID and hash. The replay license is the judgments source's license; a different `--license` is refused. Holdout needs `--holdout`. The ingest CLI accepts the exported file unchanged.

**Report.** `report` prints one table for each of authority, relevance, latency, reliability and resource usage, followed by an "Unsupported / not measured" section. The tables cover:

- **Authority:** host categories of recorded ranked URLs from `src/core/source-kind.js`. These are hints, not accuracy.
- **Relevance:** judged-pool scoring per ranked provider and language. It needs the pool ingested from this collection's export, and refuses any other pool.
- **Latency:** nearest-rank percentiles of dispatched requests.
- **Reliability:** planned, dispatched, ok, error, refused, skipped and zero-result counts.
- **Resource usage:** budget, prior, planned, spent and remaining for each counter.

No composite or weighted score is computed. The unsupported section lists at least:

- Brave relevance and authority;
- human-judged relevance;
- statistical significance;
- answer quality, citation accuracy and freshness;
- billed cost;
- live latency, for synthetic runs;
- holdout, when it was not collected.

Commands for a mocked run, from the repository root:

```sh
node scripts/benchmarks/d21-collect.mjs plan --config tests/fixtures/d21-provider-config.mock.json --output /tmp/d21-plan.json
node scripts/benchmarks/d21-collect.mjs collect --plan /tmp/d21-plan.json --mock --fresh-budget --output /tmp/d21-collection.json
node scripts/benchmarks/d21-collect.mjs export --collection /tmp/d21-collection.json --judgments tests/fixtures/d21-replay.synthetic.json --output /tmp/d21-replay.json
node scripts/benchmarks/d21-replay-ingest.mjs --replay /tmp/d21-replay.json --output /tmp/d21-pool.json
node scripts/benchmarks/d21-collect.mjs report --collection /tmp/d21-collection.json --pool /tmp/d21-pool.json --judgments tests/fixtures/d21-replay.synthetic.json
```

Every output is byte-stable for the same inputs. The synthetic run uses a fake clock and the fixed timestamp `2000-01-01T00:00:00Z`. `collect` writes the collection even when the run halts or aborts, for audit, and then exits non-zero. A run refused before dispatch writes nothing and exits non-zero. An existing output path is refused before the run starts. Limitations:

- The numbers from a mocked run are generated test values. Its latencies are not live, and its relevance uses the synthetic fixture labels, not human judgments.
- The transport contract requires each transport to meter the usage of the one upstream request it makes. A real transport must report what the provider charged, not echo the declaration.
- The entitlement callback in a mocked run returns the config's declaration. A real run must check the provider account.

## Regression rule

Each run is compared with a committed baseline report, query by query (`compareWithBaseline`). For every group and metric the comparison reports the mean change and a 95% percentile bootstrap interval of the paired differences (2,000 resamples, seeded, so a report never changes between runs). Rows that are not independent are resampled together: in the passage benchmark, all evidence documents of one claim form one cluster.

A metric regresses when either holds:
1. **Practical:** the mean gets worse by more than 0.01 (0.01 nDCG or one percentage point of a rate is about the smallest difference retrieval studies treat as meaningful).
2. **Statistical:** the mean gets worse at all and the whole 95% interval lies on the worse side of zero, i.e. the drop is consistent across queries rather than one outlier.

Why both: scores are deterministic, so any change comes from a code change, not from run-to-run noise. The statistical clause catches small but consistent losses. The practical clause catches larger losses on few queries, which a wide interval alone would let through. Resolution depends on the number of queries:

| Group | Queries | One query changes the mean by |
| --- | --- | --- |
| BEIR, per dataset | 80 | up to 0.0125 |
| BEIR, all datasets (also checked) | 240 | up to 0.004 |
| SciFact passages | 209 pairs, 188 claims | 0.005 |
| Source choice, per language | 15 to 30 | 0.033 to 0.067 |
| Source choice, all (also checked) | 60 | 0.017 |
| Source choice real development, per language | 18 to 22 | 0.045 to 0.056 |
| Source choice real development, all (also checked) | 58 | 0.017 |

So in source choice a single case that gets worse fails the check. That is deliberate for a small hand-labeled set: each flip should be looked at. For BEIR per dataset, one query rarely fails alone unless it drops by more than about 0.8 nDCG; several queries dropping with none improving fail through the statistical clause, and losses spread across datasets fail through the combined group.

Many metrics are checked (for BEIR: 4 groups, 3 metrics, 2 splits), so a change that is harmless in general can still fail on one of them. A failure is a review trigger, not proof of harm.

## Updating a baseline

A change that is meant to move a metric writes a new baseline with `--write-baseline` in the same pull request, and the description states the before and after numbers. `--check` and `--write-baseline` cannot be combined. A changed sample (new dataset revision, different sampling) fails the comparison with "sample changed" until a baseline is written for it.

## Holdouts

Development splits are for analysing and improving the code. Holdout splits confirm a finished change once: do not tune against them. The BEIR and SciFact holdouts have their own baselines and run in `benchmarks.yml`; a holdout regression is reported like any other.

The real source-choice holdout (`source-choice-real-holdout.json`) is reserved for confirming a finished source-selection change once. It has no baseline, CI does not run it, and `source-choice.mjs` refuses it (the file carries a `reserved` field) unless `--holdout` is passed. When a source-selection change is finished and passes the development split, score it once with `node scripts/benchmarks/source-choice.mjs --fixtures scripts/benchmarks/source-choice-real-holdout.json --holdout --report <path>` and put the result in the pull request. The report compares the selection with search order on the same cases, with 95% intervals. If the result leads to further changes, the holdout no longer confirms them; say so rather than scoring it again.

## Real source-choice set

The hand-labeled set above was written by the author of the selection heuristic. The real set is sourced independently of that code: entities from Wikidata, candidates from a web search, and labels from a mechanical rule. Everything used to build it is in `scripts/benchmarks/source-choice-real/`.

- **Entities** (`sample-entities.mjs` → `entities.json`, retrieved 2026-12-06): Wikidata organisations with an official website (P856) and English, Arabic and French labels, in eight classes (central banks, statistics offices, health authorities, standards bodies, intergovernmental organisations, universities, open-source projects, listed companies). An item is eligible when every P856 is at a site root, no other item in the pool shares its registrable domain, and no other item shares one of its labels (this removes generic names such as "Ministry of Health"). Items are ordered by the SHA-256 of the QID and the first 20 per class are taken, per language. Arabic and French samples only include items where that language is official (P37) for the item or its country (P17). Samples: 160 English, 79 Arabic, 100 French. The Wikidata response the sample was drawn from is committed as `wikidata-pool.json.gz` (Wikidata is CC0); `sample-entities.mjs --pool scripts/benchmarks/source-choice-real/wikidata-pool.json.gz` re-derives `entities.json` exactly, and a test checks its digests.
- **Queries** (`templates.json`, `queries.mjs` → `queries.json`): one template per class and language, such as "<name> inflation rate" for a central bank, committed before any search.
- **Candidates** (`searches/`): the first 8 results of one call to the agent environment's web search tool per query, in the order returned, searched on 2026-12-06. Each keeps the URL, and a title and snippet each cut to at most 25 words and 200 characters (four longer titles in the recorded files were cut to that limit after recording; labels depend on the URL only, and no score changed). Exact duplicate URLs within a case are dropped.
- **Labels** (`build-fixtures.mjs`): a result is `primary` when its registrable domain equals the registrable domain of one of the entity's P856 websites (subdomains included), otherwise `secondary`. No result is labeled `copy`. Registrable domains come from the Public Suffix List at commit `e371ced15b1b762f8665f8c7e966cf57f8eb9819`, checked against its SHA-256 (`psl.mjs`); nothing in `src/` is used.
- **Exclusions:** a case with no primary result, or fewer than two results, is excluded and listed in `provenance.json`.
- **Split:** by organisation. The first 32 bits of the SHA-256 of the QID decide: even goes to development, odd to holdout. Every language of one organisation is in the same split, so no official site is shared between the splits. Bootstrap intervals on this set resample organisations rather than cases (`bootstrap_unit` in the report).
- **Stopping:** queries were searched per language in rounds: round r holds the r-th sampled organisation of every class, and classes with fewer organisations drop out of later rounds. After each complete round a language stopped once it had at least 15 cases in both splits after exclusions. The rule looks only at counts, never at scores. English stopped after round 7, French after round 7, Arabic after round 17; 166 queries were not searched.

| Language | Searched | Excluded, no primary result | Development | Holdout |
| --- | --- | --- | --- | --- |
| English | 56 | 14 | 18 | 24 |
| Arabic | 70 | 32 | 22 | 16 |
| French | 47 | 14 | 16 | 17 |
| All | 173 | 60 | 56 | 57 |

No case had fewer than two results.

**Split amendment.** The first build split by the SHA-256 of the case ID, which put 5 organisations (for example IRENA, `Q392739`, in English and Arabic) in both splits. Review of PR #85 caught this before the holdout was ever scored, and the split became by QID. No searched case was dropped. Under the QID split English had 14 development cases after round 6, one below the target, so English round 7 (8 queries, `searches/en-07.json`) was searched as the stopping rule requires; 4 of them had a primary result. Under the QID split Arabic would have stopped after round 15 and French after round 6; their later rounds had already been searched and are kept. Some cases that moved from development to holdout had been seen in the development ranking view, which led to no code change. `provenance.json` records this as `split_amendment`.

**Protocol history.** One search ("Bank of England inflation rate") was run before the templates were committed, to see the result format; it is not a case. The first protocol sampled the same organisations for all three languages. Its pilot of 6 queries per language found a primary result for 3 of 6 English, 0 of 6 Arabic and 2 of 6 French queries, so Arabic could not reach 15 cases per split. The amendment in `templates.json` (`protocol_amendment`), committed before any further search, introduced the official-language rule for Arabic and French. The 6 English pilot queries are unchanged under the amendment and kept as cases. The 12 Arabic and French pilot searches are kept in `searches/pilot/v1-ar-fr.json` and not used.

Rebuild the fixtures with `node scripts/benchmarks/source-choice-real/build-fixtures.mjs` (it downloads the pinned suffix list once). Check the development split with `node scripts/benchmarks/source-choice.mjs --fixtures scripts/benchmarks/source-choice-real-dev.json --baseline scripts/benchmarks/source-choice-real-dev-baseline.json --check`; CI runs this. A deliberate change rewrites that baseline with the same command and `--write-baseline` instead of `--check`. With `--fixtures`, `--baseline` is required for `--check` and `--write-baseline`, so the hand-labeled baseline is never overwritten, and `--write-baseline` is refused with `--holdout`.

**Ranking view (development only).** `source-choice-real/ranking-view.mjs` reports the reciprocal rank of the first primary result in search order and after `mergeEvidence` (limit and per-domain cap 8, so no candidate is dropped), with a paired bootstrap interval for the change. It changes no ranking code, does not run in CI, and refuses the holdout. On the development split at the time of writing, `mergeEvidence` moved the first primary result down: MRR 0.880 in search order against 0.612 after `mergeEvidence` (change −0.268, 95% CI −0.357 to −0.176, resampling organisations). It changed the first result in 34 of 56 cases. With a single provider, the rank score differs little between positions, so lexical overlap decides the order.

## Limitations

- Source-choice cases were written by the author of the selection heuristic. They are a regression test, not an accuracy estimate.
- Real source-choice labels come from the registrable domain alone. A page on the official site counts as primary even when it does not answer the query, and an official source on another domain (a government portal, a regulator's filing) counts as secondary. P856 values are taken from Wikidata as retrieved and can be outdated.
- The real set only contains queries where the search returned at least one result on the official site, so it measures whether a primary source that is present gets read, not whether one is found. Arabic lost the most cases this way (32 of 70).
- The real candidates come from one search tool on one day. Snippets are shorter than what providers return, which leaves less text for relevance signals.
- BEIR candidates come from BM25 without stemming, a lexical ranker. Adding lexical overlap on top of it gains little, and real provider candidates differ, so BEIR results do not predict live search quality.
- SciFact pages are built from abstracts, not real HTML or PDF extraction, and distractor abstracts may contain relevant text that counts as a miss.
- A passage hit means the passages contain an annotated evidence sentence in full; a sentence cut at a passage boundary is a miss.
