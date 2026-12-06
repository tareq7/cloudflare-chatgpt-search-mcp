# Ranking ablation: why merge-and-rank lowered BEIR nDCG@10

This study asks why `mergeEvidence` (src/providers/aggregate.js), the step that merges provider result lists and orders them, scored below the order it starts from on the offline BEIR benchmark (development nDCG@10 0.655 for the BM25 input order, 0.618 after `mergeEvidence`). It isolates each ranking signal on fixed candidates, chooses a change on development data only under a rule fixed before the run, and confirms it once on holdout and fresh data.

Script: `scripts/benchmarks/ranking-ablation.mjs` (tests: `tests/ranking-ablation.test.mjs`). It runs offline: all scoring runs inside `withoutNetwork`, so no search, reading or reranking provider is called. Jina results come from rankings recorded earlier (`scripts/benchmarks/miracl-jina-v35-rankings.json`).

Outcome: the development data selected a saturating lexical factor (cap at L=0.3). It raised BEIR holdout nDCG@10 from 0.656 to 0.705, but lowered the MIRACL holdout French score by 0.016, which fails the confirmation gate fixed before the run. The change was reverted, so the ranking code is unchanged and the baselines are not rewritten. Neither provisional target (BEIR development 0.655, holdout 0.719) is met by the unchanged code (0.618 and 0.656) or by the tested change (0.649 and 0.705).

## Findings

The lexical factor in the final sort causes the degradation. With one provider list, `rank_score` is `1/(60+i+1)`, which varies only 1.25 times across 16 positions, while the lexical factor `0.45+0.70*L` varies 2.56 times (0.45 to 1.15). Lexical overlap can therefore reorder the list almost freely, and on these candidates it is a weaker signal than the input order:

- **The input order carries more information than lexical overlap.** Mean within-query AUC (the chance that a relevant candidate outscores a non-relevant one) is 0.764 for the BM25 input position against 0.683 for the lexical score `L` on BEIR, and 0.705 against 0.647 on MIRACL. Ranking by `L` alone gives 0.589 on BEIR and 0.547 on MIRACL, below both the input order and the current blend.
- **The loss comes from demoting correct first results.** When the input's first candidate is already relevant (118 of 240 BEIR queries, 84 of 210 MIRACL queries), the current blend loses 0.079 nDCG@10 on BEIR (95% interval −0.113 to −0.048) and 0.108 on MIRACL (−0.155 to −0.061). When the first relevant candidate is at input rank 11 to 16, it gains 0.137 on BEIR (17 queries) and 0.224 on MIRACL (35 queries). On MIRACL the two effects cancel (all +0.0003); on BEIR the first dominates (all −0.037).
- **The candidate source matters.** BEIR candidates are BM25 top 16: BM25 already ranks by lexical overlap, so `L` is partly redundant with the input order (mean Kendall tau 0.32 between input position and `L`, against 0.18 on MIRACL) and adds little that is new. MIRACL candidates come with the dataset; there `L` both rescues buried relevant passages and demotes correct first ones.
- **By dataset.** FiQA loses most (0.537 to 0.473, interval −0.106 to −0.020): its forum answers have no titles, and content overlap barely separates relevant from non-relevant answers (AUC 0.55). SciFact loses 0.038: BM25 is strong there (relevant documents sit at mean input position 2.8, AUC 0.88), so any reordering costs. NFCorpus loses 0.008: queries have 4.3 relevant documents on average and `L` is as informative as the input position (AUC 0.705 and 0.706).
- **By query length.** Queries with one term (after stop words) are never reordered, because `L` is a constant 0.5 for them. On BEIR the loss grows with query length: 2 to 3 terms +0.008, 4 to 6 terms −0.040, 7 or more −0.055 (interval −0.096 to −0.014). MIRACL shows no consistent direction (2 to 3 terms +0.014, 4 to 6 −0.012, 7 or more +0.021).
- **No single lexicalScore component explains it.** Removing one component at a time changes BEIR all by at most 0.011 (the title field), against a gap of 0.037 to the input order. Two components lower MIRACL scores: plural folding (removing it: English +0.030, interval +0.011 to +0.053; MIRACL all +0.014) and, for French, the stop-word list (keeping stop words: +0.020, interval +0.007 to +0.038). These are reported for follow-up only (see Decision).
- **URL canonicalisation, deduplication, source-kind and primary-source signals do not cause it.** No benchmark URL changes under `canonicalSource`; content deduplication merges 9 BEIR and 3 MIRACL near-duplicate rows (nDCG@10 change −0.0004 and 0). No source-kind bonus, primary-source bonus or URL penalty affects the order of `web_search` or `deep_search` results (next section).
- **Jina reranking replaces the order when it runs on 16 or fewer candidates.** Recorded Jina v3.5 rankings score 0.876 nDCG@10 on MIRACL development (current order 0.563). Combined the way `runSearch` combines them, the result equals the recorded Jina order on all 210 queries for every merge order tested, because all 16 candidates fall inside the 16-row rerank pool.

## What orders web_search and deep_search results

1. `mergeEvidence` merges the provider lists, sums `1/(60+i+1)` per provider list (`rank_score`, reciprocal rank fusion), computes `lexical_relevance` (`lexicalScore` of title, content and URL against each query, maximum over queries), sorts, then applies the per-host cap. `source_kind` is computed for output only.
2. `reconciledCandidates` keeps that order and merges content mirrors (`dedupeContent`), keeping the first member of each family in place. `runSearch` calls it twice per request (fallback coverage check and final candidates).
3. With `rerank: true` (off by default for `web_search`; research sessions turn it on when a Jina key is configured), `runSearch` sends a pool of at most 16 candidates to Jina. The pool is chosen by `lexicalScore`, not by the merge order; pool rows are ordered by Jina, and rows outside the pool follow in merge order.
4. `selectResults` applies `max_per_domain` (default 3) and `limit`.

The primary-source bonus and the URL penalties (`url_repeats_query`, `non_production_host`) are in `src/research/source-priority.js` (`rankForVerification`). They only choose which results `search_and_verify` reads first; they never reorder search results. Applied to the benchmark rows, `rankForVerification` reorders 0 queries: the synthetic `benchmark.example.org` URLs carry no host or path signal, so URL-based signals cannot be measured on these benchmarks.

## Data and method

| Benchmark | Candidates | Sample (SHA-256) | Queries |
| --- | --- | --- | --- |
| BEIR development | BM25 (no stemming, `scripts/benchmarks/bm25.py`) top 16 over SciFact, NFCorpus, FiQA | `90467bb24eb927288700d41cee7d3efbe60f00885990f6e9046751628826f14d` | 80 per dataset |
| MIRACL development | first 16 `top_ranked` candidates of MTEB MIRACLReranking (Arabic, English, French) | `14155ccfac8d7438d24db0a6f79985d3eaf3d7261ef77dd614a7c2ff424cc56a` | 70 per language |

The dataset card of [mteb/MIRACLReranking](https://huggingface.co/datasets/mteb/MIRACLReranking) names `miracl/mmteb-miracl` as its source and [the MIRACL project](https://project-miracl.github.io/) as reference, but does not say how the `top_ranked` candidates were produced; the source repository's card carries only a license. The diagnostics above describe them instead: the input order is informative (AUC 0.705, relevant passages at mean position 5.6 of 16) and less correlated with lexical overlap than BM25 is.

Method:
- The script re-implements the merge order with switches for every signal. Before scoring, it checks that the re-implementation with the configuration in `src` reproduces the real `mergeEvidence` order on every scored query, the synthetic suite and the probe cases (458 cases), with `lexical_relevance` equal to its reported 3 decimals; and that the pre-change configuration reproduces the committed pre-change BEIR per-query scores and MIRACL per-language means exactly. Any mismatch aborts the run.
- Metrics: nDCG@10 (primary), MRR@10 and precision@10 (`scripts/lib/relevance-benchmark.mjs`). Every variant is compared with the input order and with the current code, query by query, with a 95% percentile bootstrap interval of the paired differences (2,000 seeded resamples; each comparison has its own seed label, so intervals differ slightly from those printed by `beir-ranking.mjs`). The regression rule is the one in [benchmarks.md](benchmarks.md): a mean drop larger than 0.01, or any drop whose whole interval lies below zero.
- The split guards are in code: `ablate` refuses anything but the pinned development samples, and `confirm` refuses anything but the pinned holdouts and a fresh MIRACL split proven disjoint from both reserved samples.

Commands (outputs outside the repository):

```
python3 scripts/benchmarks/beir.py --cache <beir-cache> --output beir-dev.json
python scripts/benchmarks/miracl.py --cache <miracl-cache> --output miracl-dev.json        # needs pyarrow
git show 48926db:scripts/benchmarks/beir-baseline.json > base-beir-dev.json            # pre-change baselines
git show 48926db:scripts/benchmarks/miracl-baseline.json > base-miracl-dev.json
node scripts/benchmarks/ranking-ablation.mjs ablate --beir beir-dev.json --miracl miracl-dev.json \
  --jina-rankings scripts/benchmarks/miracl-jina-v35-rankings.json --jina-report scripts/benchmarks/miracl-jina-v35-report.json \
  --base-beir base-beir-dev.json --base-miracl base-miracl-dev.json --output ablation-dev.json --markdown ablation-dev.md
node scripts/benchmarks/ranking-ablation.mjs cpu --beir beir-dev.json --label before --output cpu-before.json --markdown cpu-before.md
```

Confirmation (run once; to reproduce the tested change, check out 16f1be8, where `src` and `CURRENT_CONFIG` carry the cap; on later commits `confirm` reports "no change under test"):

```
python3 scripts/benchmarks/beir.py --cache <beir-cache> --output beir-holdout.json --holdout
python scripts/benchmarks/miracl.py --holdout --cache <miracl-cache> --output miracl-holdout.json
python scripts/benchmarks/miracl.py --fresh ar,en,fr --fresh-size 32 --cache <miracl-cache> --output miracl-fresh.json
git show 48926db:scripts/benchmarks/beir-holdout-baseline.json > base-beir-holdout.json
git show 48926db:scripts/benchmarks/miracl-holdout-baseline.json > base-miracl-holdout.json
node scripts/benchmarks/ranking-ablation.mjs confirm --beir beir-holdout.json --miracl miracl-holdout.json --miracl-fresh miracl-fresh.json \
  --reserved miracl-dev.json --reserved miracl-holdout.json --base-beir base-beir-holdout.json --base-miracl base-miracl-holdout.json \
  --output confirm.json --markdown confirm.md
```

## Variants

All variants share the sort key `P_k(e) * (a + b * min(1, L/tau))`, where `P_k` sums `1/(k+i+1)` over the provider lists containing the candidate and `L` is its lexical score. The code before this study is `k=60, a=0.45, b=0.70, tau=1`.

- **input**: the candidate order as given (BM25 or the MIRACL order). **current**: the real `mergeEvidence`. **rrf-only**: `b=0`; with one provider list it equals the input order (checked on every query). **lexical-only**: sort by `L`, ties by `rank_score`.
- **blend** grid: `b` from 0 to 4.5 (ratio `b/a` 0 to 10), including 1.55, the value before v1.12.3.
- **cap** grid: `tau` from 0.1 to 0.9. Lexical overlap above `tau` earns the full factor, so it only separates candidates below `tau`.
- **prior** grid: ordering constant `k` from 0 to 45 with `b` from 0.225 to 2.25, kept in an internal accumulator so the reported `rank_score` stays RRF with k=60.
- **components**: each lexicalScore component switched off in the current blend (fields, weight and coverage terms, the one-term rule, plural folding, separator alternative, non-ASCII substring match, docs synonym, Arabic folding, stop words), and each field alone.
- **URL and deduplication**: URLs changed by `canonicalSource`, trailing-slash aliases, content-family merging by the real `reconciledCandidates`, and `rankForVerification` applied to the merged order.
- **Jina** (MIRACL development): the recorded ranking, and the `runSearch` combination of it with the input, current, pre-change and chosen merge orders. Pool-8 rows simulate a candidate list larger than the rerank pool; they assume Jina orders a subset as it orders all 16, which cannot be checked without new calls.

## Results (development)

nDCG@10, with the change and its 95% interval. The appendix has every variant and group.

BEIR development:

| Variant | SciFact | NFCorpus | FiQA | all | all vs input | all vs current |
| --- | --- | --- | --- | --- | --- | --- |
| input (BM25) | 0.7649 | 0.6632 | 0.5371 | 0.6551 | | +0.0367 (+0.0125..+0.0623) |
| current | 0.7269 | 0.6553 | 0.4730 | 0.6184 | −0.0367 (−0.0615..−0.0100) | |
| rrf-only | 0.7649 | 0.6632 | 0.5371 | 0.6551 | +0.0000 | +0.0367 (+0.0119..+0.0613) |
| lexical-only | 0.6857 | 0.6576 | 0.4223 | 0.5885 | −0.0665 (−0.0997..−0.0356) | −0.0299 (−0.0446..−0.0162) |
| cap tau=0.3 | 0.7441 | 0.6604 | 0.5437 | 0.6494 | −0.0057 (−0.0220..+0.0083) | +0.0310 (+0.0106..+0.0530) |

MIRACL development:

| Variant | Arabic | English | French | all | all vs input | all vs current |
| --- | --- | --- | --- | --- | --- | --- |
| input | 0.6383 | 0.5827 | 0.4674 | 0.5628 | | −0.0003 (−0.0328..+0.0310) |
| current | 0.6493 | 0.5857 | 0.4544 | 0.5631 | +0.0003 (−0.0332..+0.0334) | |
| lexical-only | 0.6379 | 0.5689 | 0.4350 | 0.5472 | −0.0156 (−0.0513..+0.0206) | −0.0159 (−0.0255..−0.0066) |
| cap tau=0.3 | 0.6697 | 0.5922 | 0.4884 | 0.5834 | +0.0206 (+0.0067..+0.0340) | +0.0203 (−0.0078..+0.0471) |
| Jina v3.5 (recorded) | 0.8970 | 0.9001 | 0.8317 | 0.8763 | +0.3135 (+0.2682..+0.3635) | +0.3132 (+0.2718..+0.3585) |

Selected grid points (all groups, flags and regressions in the appendix):

| Variant | BEIR all | MIRACL all | J (mean change vs current) | Probes P1/P2/P3 | Regressions vs current |
| --- | --- | --- | --- | --- | --- |
| blend b=0 (input order) | 0.6551 | 0.5628 | +0.0182 | fail/fail/ok | MIRACL Arabic nDCG@10, P@10; all P@10 |
| blend b=0.045 | 0.6581 | 0.5770 | +0.0268 | fail/ok/ok | none |
| blend b=0.45 | 0.6287 | 0.5603 | +0.0037 | fail/ok/ok | none |
| blend b=0.70 (current) | 0.6184 | 0.5631 | 0 | ok/ok/ok | none |
| blend b=1.55 (before v1.12.3) | 0.6046 | 0.5549 | −0.0110 | ok/ok/ok | 11 rows |
| cap tau=0.25 | 0.6494 | 0.5759 | +0.0219 | ok/ok/ok | none |
| cap tau=0.3 | 0.6494 | 0.5834 | +0.0256 | ok/ok/ok | none |
| cap tau=0.35 | 0.6302 | 0.5826 | +0.0157 | ok/ok/ok | none |
| prior k=5, b=0.70 | 0.6602 | 0.5829 | +0.0308 | fail/ok/ok | none |
| prior k=5, b=1.55 | 0.6581 | 0.5812 | +0.0289 | ok/ok/ok | none |
| prior k=10, b=0.70 | 0.6564 | 0.5814 | +0.0281 | ok/ok/ok | none |

Probes are the behaviours existing tests pin: P1, relevant evidence found by one provider beats an unrelated result that two providers return (`tests/v14-providers.test.mjs`); P2, the BEIR evaluator test case improves on the input order (`tests/benchmark-tier1.test.mjs`); P3, the synthetic suite keeps nDCG=1 and MRR=1 (`tests/relevance-benchmark.test.mjs`). Every blend with `b/a` of 1.0 or less fails P1: with little weight on lexical overlap, agreement between providers outranks the relevant result.

CPU time per call before any change (Node v22.23.4, Intel Xeon Platinum 8488C; 50 warm-up calls, 60 rounds of 20 calls, `process.cpuUsage`):

| Function | Case | median ms | p95 ms |
| --- | --- | --- | --- |
| mergeEvidence | 16 candidates, sample text | 2.49 | 3.52 |
| mergeEvidence | 16 candidates, 3000-character content | 5.10 | 5.21 |
| mergeEvidence | 64 candidates, sample text | 10.18 | 10.37 |
| mergeEvidence | 64 candidates, 3000-character content | 20.63 | 20.98 |
| reconciledCandidates | 64 candidates, sample text | 16.92 | 17.30 |
| reconciledCandidates | 64 candidates, 3000-character content | 36.67 | 37.13 |

A CPU profile of these calls puts about 44% of the time in the prompt-injection patterns that `protectEvidence` runs on every merged row, about 20% in lexical scoring (`terms`, `normalizeText`, `lexicalScore`, `present` and the token pattern), and about 13% in the text normalization of content deduplication. The sort itself is negligible.

## Decision (pre-registered, development data only)

The rule was fixed in code (`SELECTION` in the script) before the development run:

- Candidates are the blend, cap and prior grids. lexicalScore components are diagnostics, not candidates: fewer free choices leave less room to overfit the development data.
- Admissible: no regression against the current code under the regression rule for any group and metric of BEIR development and MIRACL development (24 checks), and probes P1 to P3 pass.
- Objective J: the mean of the BEIR all and MIRACL all nDCG@10 changes against the current code, so BM25 candidates alone cannot pick the change.
- Eligible: admissible, J of at least 0.01, and the 95% interval of at least one benchmark's all nDCG@10 change above 0. If none is eligible, no change is justified.
- Among eligible candidates within 0.005 of the best J, prefer the blend family, then cap, then prior; within a family, the parameter closest to the current code (blend: smallest |b − 0.70|; cap: largest tau; prior: largest k, then smallest |b − 0.70|). The prior family comes last because it changes how lists from several providers are fused, which no offline data here measures.

Result: 29 candidates are admissible and 18 eligible. The best eligible J is 0.0289 (prior k=5, b=1.55); 11 candidates lie within 0.005 of it, none from the blend family (every blend that gains enough fails P1). The rule picks **cap tau=0.3**: J 0.0256; BEIR all +0.0310 against the current code (interval +0.0106 to +0.0530); MIRACL all +0.0203 (−0.0078 to +0.0471), and +0.0206 (+0.0067 to +0.0340) against the input order. No group or metric regresses under the regression rule. Precision@10 falls slightly in MIRACL Arabic (−0.0043, 3 of 700 slots) and English (−0.0014) and in BEIR SciFact (−0.0025), all with intervals that include 0.

BEIR development with the cap is 0.649, below the provisional target of 0.655 (the BM25 input order). No candidate was tuned toward the target. Several prior candidates pass 0.655 on BEIR development (for example k=5, b=1.55 at 0.658, MIRACL 0.581); the rule ranks them after the cap because the prior family changes cross-provider fusion.

The cap has a sharp edge on BEIR: tau=0.35 gives 0.630 on BEIR (FiQA 0.503) against 0.649 at 0.3. Lexical scores take a few discrete values per query (multiples of `0.755/q` for content matches), so moving tau across one of them changes many queries at once. The holdout confirmation below tests whether the gain at 0.3 carries over.

### Tested change (reverted after the confirmation)

Commit 4fb7c23 changed the `mergeEvidence` sort to `rank_score * (0.45 + 0.70 * min(1, lexical_relevance / 0.3))`. A row whose lexical score reaches 0.3 got the full factor 1.15, so rows that match the query reasonably well kept their upstream order; rows below 0.3 were still demoted in proportion to their overlap. For a query of `q` terms, 0.3 corresponds to about 40% of the terms found in the content, or 30% in the title. The reported `rank_score` (RRF, k=60) and `lexical_relevance` were unchanged. It passed every existing test (`npm test` 972/972 with three new cases in `tests/merge-ranking.test.mjs`, `npm run test:runtime`, `npm run benchmark`, `npm run benchmark:sources`), so no fallback candidate was needed. With the change, `ablate` reproduced the new `mergeEvidence` on all 458 parity cases and its `current` scores equalled the cap tau=0.3 scores of the decision run on every query; against the new code the same rule found no further candidate justified. Commit 7686f4e reverts it (see Confirmation).

CPU time per call before the change and with it (same host and method as above; bound: p95 with the change at most p95 before × 1.10 + 0.05 ms, met in every case):

| Function | Case | median before | median with cap | p95 before | p95 with cap |
| --- | --- | --- | --- | --- | --- |
| mergeEvidence | 16 candidates, sample text | 2.49 | 2.52 | 3.52 | 3.17 |
| mergeEvidence | 16 candidates, 3000-character content | 5.10 | 5.08 | 5.21 | 5.17 |
| mergeEvidence | 64 candidates, sample text | 10.18 | 10.25 | 10.37 | 10.42 |
| mergeEvidence | 64 candidates, 3000-character content | 20.63 | 20.70 | 20.98 | 20.98 |
| reconciledCandidates | 64 candidates, sample text | 16.92 | 17.31 | 17.30 | 17.60 |
| reconciledCandidates | 64 candidates, 3000-character content | 36.67 | 37.36 | 37.13 | 37.93 |

The cap adds one multiplication, a division and a map lookup per candidate; the differences are within run-to-run noise. After the revert the code is the "before" column.

A request runs `reconciledCandidates` twice, so with 64 candidates merging and deduplication alone take about 35 ms of CPU on this host (75 ms with 3000-character content). That is above the 10 ms CPU limit of Workers Free if Workers CPU time is similar. It is a pre-existing cost, not caused by ranking; the profile above points at `protectEvidence` running its patterns on every merged row (it could run only on returned rows) and at repeated text normalization as the first things to reduce. Not changed here.

## Confirmation gate (pre-registered)

The BEIR holdout, the MIRACL holdout and one fresh MIRACL split run once, after the change is committed, with `ranking-ablation.mjs confirm`. Keep the change unless nDCG@10 regresses against the pre-change code under the regression rule in any BEIR holdout group (SciFact, NFCorpus, FiQA, all) or any MIRACL holdout group (Arabic, English, French, all), or the whole 95% interval of the fresh split's all nDCG@10 change lies below 0. Other flagged rows (MRR, precision, fresh per-language) are review triggers. If the gate fails, the change is reverted and reported as not confirmed. No second candidate is tried after a holdout result.

## Confirmation (run once)

Run once on commit 16f1be8 (the cap in place), after the decision was committed: `ranking-ablation.mjs confirm` on the BEIR holdout (`b21e6d794bfb25ea096d39dbeba2cd703b64aa7815bdd2ac1abd3bb7de09d082`), the MIRACL holdout (`1dd3ca31c32e41da7d5d34d1d21cf79da5fd38381a75b655a503e61fc91d4f90`) and a fresh MIRACL split of 32 queries per language (`0931a5ebd538e3c145d4bca271af2497e32c5a0ee97e66eaa1f6bd8288694030`; disjoint from both reserved samples, 0 contaminated rows dropped; French has exactly 32 unreserved queries). The script checked parity on 554 cases and reproduced the pre-change holdout baselines exactly. "base" is the code before and after this study, "cap" the tested change.

BEIR holdout (BM25 top-16):

| Group | input | base | cap | cap vs base | cap vs input | base vs input |
| --- | --- | --- | --- | --- | --- | --- |
| SciFact | 0.8467 | 0.7760 | 0.8127 | +0.0367 (−0.0040..+0.0782) | −0.0340 (−0.0768..+0.0037) | −0.0707 (−0.1204..−0.0221) |
| NFCorpus | 0.6565 | 0.5924 | 0.6474 | +0.0550 (+0.0229..+0.0905) | −0.0091 (−0.0462..+0.0234) | −0.0641 (−0.1097..−0.0211) |
| FiQA | 0.6551 | 0.5991 | 0.6537 | +0.0547 (+0.0135..+0.0959) | −0.0014 (−0.0210..+0.0164) | −0.0560 (−0.1000..−0.0154) |
| all | 0.7194 | 0.6558 | 0.7046 | +0.0488 (+0.0264..+0.0706) | −0.0148 (−0.0347..+0.0032) | −0.0636 (−0.0899..−0.0381) |

MIRACL holdout (already seen by the v1.12.3 calibration):

| Group | input | base | cap | cap vs base | cap vs base, MRR@10 | regression vs base |
| --- | --- | --- | --- | --- | --- | --- |
| Arabic | 0.6407 | 0.6273 | 0.6574 | +0.0300 (−0.0240..+0.0846) | +0.0464 | none |
| English | 0.5631 | 0.5706 | 0.5674 | −0.0032 (−0.0531..+0.0444) | +0.0375 | none |
| French | 0.5028 | 0.5199 | 0.5039 | −0.0160 (−0.0644..+0.0279) | −0.0336 | nDCG@10, MRR@10 |
| all | 0.5689 | 0.5726 | 0.5762 | +0.0036 (−0.0237..+0.0329) | +0.0168 | none |

MIRACL fresh split (fewer than 50 queries per language; per-language differences are not statistically reliable):

| Group | input | base | cap | cap vs base | regression vs base |
| --- | --- | --- | --- | --- | --- |
| Arabic | 0.7757 | 0.8079 | 0.7830 | −0.0249 (−0.0842..+0.0276) | nDCG@10, MRR@10 |
| English | 0.5420 | 0.4652 | 0.5554 | +0.0903 (+0.0089..+0.1648) | none |
| French | 0.3679 | 0.3619 | 0.3657 | +0.0038 (−0.0586..+0.0710) | none |
| all | 0.5619 | 0.5450 | 0.5680 | +0.0231 (−0.0156..+0.0615) | none |

Gate verdict: **not confirmed.** MIRACL holdout French nDCG@10 drops by 0.016, more than the 0.01 practical threshold, so it is a regression under the rule even though its interval includes 0. Review triggers: MIRACL holdout French MRR@10, fresh Arabic nDCG@10 and MRR@10. The fresh split's all-language interval does not lie below 0. The evaluators agree: `beir-ranking.mjs` on the BEIR holdout passes against the committed holdout baseline with the cap (all 0.6558 to 0.7046), while `miracl-ranking.mjs`, whose per-language check fails on any drop, fails with the cap on the MIRACL holdout ("Per-language regression: en ndcg_at_k", 0.5706 to 0.5674). On the fresh split `miracl-ranking.mjs` reports the dataset order against the cap as all 0.5619 to 0.5680 (Arabic 0.7757 to 0.7830, English 0.5420 to 0.5554, French 0.3679 to 0.3657).

As pre-registered, commit 7686f4e reverts the change (`git revert`, no history rewrite). The ranking code, its tests and the four ranking baselines are as at 48926db, so no baseline is rewritten. No other candidate was tried after the holdout result.

With the code unchanged, the confirmation also measures the existing `mergeEvidence` on unseen data (the "base vs input" columns): on the BEIR holdout it loses 0.064 against the BM25 order (interval −0.090 to −0.038); on the MIRACL fresh split it loses 0.017 against the dataset order (−0.058 to +0.025), with Arabic +0.032, English −0.077 and French −0.006.

## Conclusions

- The degradation on BEIR is caused by the lexical factor of the final sort overriding an upstream order that is more informative than lexical overlap. It costs most when the first input candidate is already relevant, on long queries, and on FiQA. URL canonicalisation, deduplication, source-kind and primary-source signals play no part, and none of the latter applies to search result order.
- On dataset-provided MIRACL candidates the current blend is close to neutral overall because it also rescues relevant passages buried deep in the list. Results there differ by language.
- Preserving upstream order among rows that match the query (the cap) improves BM25 candidates consistently: development +0.031, holdout +0.049. It did not hold up across languages: MIRACL holdout French and fresh Arabic fell. Under the rule fixed in advance it is not shipped. The provisional targets of 0.655 and 0.719 are not reached.
- The BEIR and MIRACL holdouts and this fresh split have now been used to judge this candidate. A later attempt should be chosen on development data and confirmed on a new fresh MIRACL split (Arabic and English have unreserved queries left; French has none) and on recorded live candidate lists.
- Follow-ups that need their own pre-registered experiment: plural folding lowers MIRACL English (removing it: +0.030 on development), the stop-word list lowers French (+0.020 when stop words are kept), recorded real-provider and multi-provider candidate lists to measure fusion and live behaviour, and the CPU cost of `protectEvidence` and repeated normalization in `reconciledCandidates`.

## Limitations

- Each benchmark query has one provider list, so cross-provider fusion (the `rank_score` sum, consensus between providers) is not measured. P1 is the only check on it, and it is a single constructed case.
- Benchmark URLs are synthetic, so URL-based signals (the URL field of lexicalScore, canonicalisation, slash aliases, primary-source and URL-penalty rules) cannot be tested here.
- BEIR candidates come from BM25 and MIRACL candidates from an undocumented first stage; neither is a live provider's list. No recorded live candidate lists exist yet.
- The MIRACL holdout was already used by the v1.12.3 calibration, so it is not unseen. The fresh MIRACL split is unseen but small for French (32 queries is the whole French pool beyond the reserved 140).
- The Jina combination assumes Jina's order of the 16 candidates does not depend on the order they are sent in (runSearch sends the pool sorted by lexicalScore; the recordings sent the original order). The pool-8 rows also assume a subset is ordered as within the full list.
- CPU times are from Node on a server CPU, not from the Workers runtime.

## Appendix: generated development tables

Pasted from `ablation-dev.md` (output of the `ablate` command above, run on 92cbb52 before any `src` change). "current" here is the code at 48926db. The selection it reports (cap tau=0.3) is the development decision; the confirmation above rejected it.

### Headline: BEIR development (BM25 top-16 candidates)

| Variant | Group | nDCG@10 | vs input | vs current | MRR@10 vs current | P@10 vs current |
| --- | --- | --- | --- | --- | --- | --- |
| input | SciFact | 0.7649 | +0.0000 (+0.0000..+0.0000) | +0.0379 (−0.0099..+0.0854) | +0.0446 | +0.0025 |
| input | NFCorpus | 0.6632 | +0.0000 (+0.0000..+0.0000) | +0.0080 (−0.0246..+0.0422) | +0.0384 | −0.0025 |
| input | FiQA | 0.5371 | +0.0000 (+0.0000..+0.0000) | +0.0641 (+0.0205..+0.1093) | +0.0599 | +0.0112 |
| input | all | 0.6551 | +0.0000 (+0.0000..+0.0000) | +0.0367 (+0.0125..+0.0623) | +0.0476 | +0.0038 |
| current | SciFact | 0.7269 | −0.0379 (−0.0840..+0.0096) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | NFCorpus | 0.6553 | −0.0080 (−0.0425..+0.0225) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | FiQA | 0.4730 | −0.0641 (−0.1062..−0.0204) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | all | 0.6184 | −0.0367 (−0.0615..−0.0100) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| rrf-only | SciFact | 0.7649 | +0.0000 (+0.0000..+0.0000) | +0.0379 (−0.0095..+0.0863) | +0.0446 | +0.0025 |
| rrf-only | NFCorpus | 0.6632 | +0.0000 (+0.0000..+0.0000) | +0.0080 (−0.0251..+0.0439) | +0.0384 | −0.0025 |
| rrf-only | FiQA | 0.5371 | +0.0000 (+0.0000..+0.0000) | +0.0641 (+0.0179..+0.1103) | +0.0599 | +0.0112 |
| rrf-only | all | 0.6551 | +0.0000 (+0.0000..+0.0000) | +0.0367 (+0.0119..+0.0613) | +0.0476 | +0.0038 |
| lexical-only | SciFact | 0.6857 | −0.0792 (−0.1414..−0.0182) | −0.0412 (−0.0667..−0.0175) | −0.0314 | −0.0063 |
| lexical-only | NFCorpus | 0.6576 | −0.0056 (−0.0481..+0.0330) | +0.0023 (−0.0146..+0.0227) | −0.0079 | +0.0075 |
| lexical-only | FiQA | 0.4223 | −0.1148 (−0.1755..−0.0574) | −0.0508 (−0.0790..−0.0252) | −0.0463 | −0.0087 |
| lexical-only | all | 0.5885 | −0.0665 (−0.0997..−0.0356) | −0.0299 (−0.0446..−0.0162) | −0.0285 | −0.0025 |
| cap:tau=0.3 | SciFact | 0.7441 | −0.0207 (−0.0557..+0.0118) | +0.0172 (−0.0250..+0.0601) | +0.0321 | −0.0025 |
| cap:tau=0.3 | NFCorpus | 0.6604 | −0.0029 (−0.0312..+0.0193) | +0.0051 (−0.0180..+0.0274) | +0.0239 | +0.0012 |
| cap:tau=0.3 | FiQA | 0.5437 | +0.0066 (−0.0149..+0.0261) | +0.0707 (+0.0306..+0.1116) | +0.0654 | +0.0137 |
| cap:tau=0.3 | all | 0.6494 | −0.0057 (−0.0220..+0.0083) | +0.0310 (+0.0106..+0.0530) | +0.0405 | +0.0042 |

### Headline: MIRACL development (dataset-provided candidates)

| Variant | Group | nDCG@10 | vs input | vs current | MRR@10 vs current | P@10 vs current |
| --- | --- | --- | --- | --- | --- | --- |
| input | Arabic | 0.6383 | +0.0000 (+0.0000..+0.0000) | −0.0109 (−0.0664..+0.0525) | +0.0166 | −0.0114 |
| input | English | 0.5827 | +0.0000 (+0.0000..+0.0000) | −0.0030 (−0.0510..+0.0511) | +0.0249 | −0.0043 |
| input | French | 0.4674 | +0.0000 (+0.0000..+0.0000) | +0.0130 (−0.0427..+0.0691) | +0.0443 | −0.0086 |
| input | all | 0.5628 | +0.0000 (+0.0000..+0.0000) | −0.0003 (−0.0328..+0.0310) | +0.0286 | −0.0081 |
| current | Arabic | 0.6493 | +0.0109 (−0.0514..+0.0696) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | English | 0.5857 | +0.0030 (−0.0466..+0.0530) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | French | 0.4544 | −0.0130 (−0.0689..+0.0394) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| current | all | 0.5631 | +0.0003 (−0.0332..+0.0334) | +0.0000 (+0.0000..+0.0000) | +0.0000 | +0.0000 |
| rrf-only | Arabic | 0.6383 | +0.0000 (+0.0000..+0.0000) | −0.0109 (−0.0713..+0.0534) | +0.0166 | −0.0114 |
| rrf-only | English | 0.5827 | +0.0000 (+0.0000..+0.0000) | −0.0030 (−0.0508..+0.0471) | +0.0249 | −0.0043 |
| rrf-only | French | 0.4674 | +0.0000 (+0.0000..+0.0000) | +0.0130 (−0.0420..+0.0689) | +0.0443 | −0.0086 |
| rrf-only | all | 0.5628 | +0.0000 (+0.0000..+0.0000) | −0.0003 (−0.0337..+0.0307) | +0.0286 | −0.0081 |
| lexical-only | Arabic | 0.6379 | −0.0004 (−0.0696..+0.0683) | −0.0114 (−0.0262..+0.0028) | −0.0073 | −0.0014 |
| lexical-only | English | 0.5689 | −0.0138 (−0.0692..+0.0432) | −0.0168 (−0.0357..−0.0008) | −0.0318 | −0.0029 |
| lexical-only | French | 0.4350 | −0.0324 (−0.0915..+0.0278) | −0.0194 (−0.0371..−0.0047) | −0.0239 | −0.0014 |
| lexical-only | all | 0.5472 | −0.0156 (−0.0513..+0.0206) | −0.0159 (−0.0255..−0.0066) | −0.0210 | −0.0019 |
| cap:tau=0.3 | Arabic | 0.6697 | +0.0314 (+0.0042..+0.0606) | +0.0204 (−0.0318..+0.0742) | +0.0447 | −0.0043 |
| cap:tau=0.3 | English | 0.5922 | +0.0095 (+0.0001..+0.0228) | +0.0065 (−0.0396..+0.0527) | +0.0281 | −0.0014 |
| cap:tau=0.3 | French | 0.4884 | +0.0210 (−0.0067..+0.0474) | +0.0340 (−0.0154..+0.0816) | +0.0497 | −0.0000 |
| cap:tau=0.3 | all | 0.5834 | +0.0206 (+0.0067..+0.0340) | +0.0203 (−0.0078..+0.0471) | +0.0408 | −0.0019 |
| jina | Arabic | 0.8970 | +0.2587 (+0.1924..+0.3227) | +0.2478 (+0.1887..+0.3134) | +0.2818 | +0.0143 |
| jina | English | 0.9001 | +0.3174 (+0.2347..+0.4008) | +0.3144 (+0.2443..+0.3866) | +0.3561 | +0.0286 |
| jina | French | 0.8317 | +0.3643 (+0.2716..+0.4526) | +0.3773 (+0.2901..+0.4619) | +0.4108 | +0.0300 |
| jina | all | 0.8763 | +0.3135 (+0.2682..+0.3635) | +0.3132 (+0.2718..+0.3585) | +0.3496 | +0.0243 |

### Blend grid (k=60, a=0.45, tau=1; nDCG@10, change vs current in brackets)

| b | b/a | BEIR all | SciFact | NFCorpus | FiQA | MIRACL all | ar | en | fr | J | P1/P2/P3 | regressions vs current |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.000 | 0.6551 (+0.0367) | 0.7649 | 0.6632 | 0.5371 | 0.5628 (−0.0003) | 0.6383 | 0.5827 | 0.4674 | +0.0182 | FAIL/FAIL/ok | MIRACL ar ndcg_at_k, MIRACL ar precision_at_k, MIRACL all precision_at_k |
| 0.045 | 0.100 | 0.6581 (+0.0397) | 0.7767 | 0.6588 | 0.5387 | 0.5770 (+0.0138) | 0.6498 | 0.6017 | 0.4794 | +0.0268 | FAIL/ok/ok | none |
| 0.1125 | 0.250 | 0.6540 (+0.0356) | 0.7732 | 0.6595 | 0.5294 | 0.5769 (+0.0138) | 0.6594 | 0.6038 | 0.4674 | +0.0247 | FAIL/ok/ok | none |
| 0.225 | 0.500 | 0.6382 (+0.0198) | 0.7630 | 0.6537 | 0.4980 | 0.5677 (+0.0046) | 0.6457 | 0.6153 | 0.4422 | +0.0122 | FAIL/ok/ok | MIRACL fr ndcg_at_k |
| 0.3375 | 0.750 | 0.6354 (+0.0170) | 0.7562 | 0.6560 | 0.4941 | 0.5620 (−0.0011) | 0.6426 | 0.5958 | 0.4478 | +0.0080 | FAIL/ok/ok | none |
| 0.45 | 1.000 | 0.6287 (+0.0103) | 0.7431 | 0.6554 | 0.4876 | 0.5603 (−0.0029) | 0.6429 | 0.5894 | 0.4484 | +0.0037 | FAIL/ok/ok | none |
| 0.5625 | 1.250 | 0.6221 (+0.0037) | 0.7363 | 0.6541 | 0.4759 | 0.5635 (+0.0004) | 0.6502 | 0.5876 | 0.4527 | +0.0020 | ok/ok/ok | none |
| 0.7 | 1.556 | 0.6184 (+0.0000) | 0.7269 | 0.6553 | 0.4730 | 0.5631 (+0.0000) | 0.6493 | 0.5857 | 0.4544 | +0.0000 | ok/ok/ok | none |
| 0.9 | 2.000 | 0.6120 (−0.0064) | 0.7209 | 0.6512 | 0.4639 | 0.5607 (−0.0024) | 0.6486 | 0.5838 | 0.4498 | −0.0044 | ok/ok/ok | BEIR all ndcg_at_k, BEIR all precision_at_k, MIRACL en ndcg_at_k, MIRACL all mrr_at_k |
| 1.125 | 2.500 | 0.6104 (−0.0080) | 0.7165 | 0.6529 | 0.4618 | 0.5572 (−0.0059) | 0.6466 | 0.5756 | 0.4495 | −0.0069 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL en ndcg_at_k, MIRACL en mrr_at_k, MIRACL all ndcg_at_k, MIRACL all mrr_at_k |
| 1.55 | 3.444 | 0.6046 (−0.0138) | 0.7063 | 0.6533 | 0.4541 | 0.5549 (−0.0082) | 0.6458 | 0.5750 | 0.4441 | −0.0110 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL en ndcg_at_k, MIRACL en mrr_at_k, MIRACL fr ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all ndcg_at_k, MIRACL all mrr_at_k |
| 2.25 | 5.000 | 0.6003 (−0.0181) | 0.7070 | 0.6549 | 0.4391 | 0.5515 (−0.0116) | 0.6405 | 0.5748 | 0.4392 | −0.0149 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR fiqa mrr_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL en ndcg_at_k, MIRACL en mrr_at_k, MIRACL fr ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all ndcg_at_k, MIRACL all mrr_at_k |
| 4.5 | 10.000 | 0.5984 (−0.0200) | 0.7072 | 0.6576 | 0.4303 | 0.5486 (−0.0145) | 0.6387 | 0.5725 | 0.4347 | −0.0173 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR nfcorpus mrr_at_k, BEIR fiqa ndcg_at_k, BEIR fiqa mrr_at_k, BEIR fiqa precision_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL ar ndcg_at_k, MIRACL en ndcg_at_k, MIRACL en mrr_at_k, MIRACL fr ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all ndcg_at_k, MIRACL all mrr_at_k |

### Cap grid (k=60, a=0.45, b=0.70; lexical factor min(1, L/tau))

| tau | BEIR all | SciFact | NFCorpus | FiQA | MIRACL all | ar | en | fr | J | P1/P2/P3 | regressions vs current |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.1 | 0.6545 (+0.0361) | 0.7589 | 0.6676 | 0.5371 | 0.5643 (+0.0012) | 0.6423 | 0.5827 | 0.4680 | +0.0187 | ok/ok/ok | MIRACL ar precision_at_k, MIRACL all precision_at_k |
| 0.15 | 0.6547 (+0.0363) | 0.7589 | 0.6676 | 0.5375 | 0.5644 (+0.0013) | 0.6425 | 0.5827 | 0.4680 | +0.0188 | ok/ok/ok | MIRACL ar precision_at_k, MIRACL all precision_at_k |
| 0.2 | 0.6532 (+0.0348) | 0.7544 | 0.6685 | 0.5367 | 0.5707 (+0.0076) | 0.6664 | 0.5827 | 0.4630 | +0.0212 | ok/ok/ok | MIRACL all precision_at_k |
| 0.25 | 0.6494 (+0.0310) | 0.7543 | 0.6617 | 0.5322 | 0.5759 (+0.0128) | 0.6724 | 0.5828 | 0.4727 | +0.0219 | ok/ok/ok | none |
| 0.3 | 0.6494 (+0.0310) | 0.7441 | 0.6604 | 0.5437 | 0.5834 (+0.0203) | 0.6697 | 0.5922 | 0.4884 | +0.0256 **chosen** | ok/ok/ok | none |
| 0.35 | 0.6302 (+0.0118) | 0.7305 | 0.6575 | 0.5026 | 0.5826 (+0.0195) | 0.6678 | 0.5920 | 0.4880 | +0.0157 | ok/ok/ok | none |
| 0.4 | 0.6220 (+0.0036) | 0.7144 | 0.6559 | 0.4958 | 0.5787 (+0.0155) | 0.6530 | 0.5981 | 0.4849 | +0.0096 | ok/ok/ok | BEIR scifact ndcg_at_k |
| 0.5 | 0.6112 (−0.0072) | 0.7157 | 0.6525 | 0.4656 | 0.5737 (+0.0105) | 0.6454 | 0.6052 | 0.4703 | +0.0017 | ok/ok/ok | BEIR scifact ndcg_at_k |
| 0.6 | 0.6125 (−0.0060) | 0.7232 | 0.6514 | 0.4628 | 0.5706 (+0.0075) | 0.6489 | 0.5989 | 0.4641 | +0.0008 | ok/ok/ok | BEIR fiqa ndcg_at_k |
| 0.7 | 0.6106 (−0.0078) | 0.7199 | 0.6491 | 0.4628 | 0.5640 (+0.0009) | 0.6481 | 0.5877 | 0.4562 | −0.0035 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR all ndcg_at_k, BEIR all precision_at_k |
| 0.8 | 0.6118 (−0.0066) | 0.7209 | 0.6507 | 0.4639 | 0.5606 (−0.0025) | 0.6489 | 0.5837 | 0.4492 | −0.0046 | ok/ok/ok | BEIR all ndcg_at_k, BEIR all precision_at_k, MIRACL en ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all mrr_at_k |
| 0.9 | 0.6153 (−0.0031) | 0.7218 | 0.6548 | 0.4693 | 0.5608 (−0.0023) | 0.6503 | 0.5841 | 0.4479 | −0.0027 | ok/ok/ok | BEIR all ndcg_at_k, MIRACL en ndcg_at_k, MIRACL fr ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all mrr_at_k |

### Prior grid (internal ordering constant k, a=0.45; reported rank_score stays RRF k=60)

| k | b | BEIR all | SciFact | NFCorpus | FiQA | MIRACL all | ar | en | fr | J | P1/P2/P3 | regressions vs current |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.225 | 0.6548 (+0.0364) | 0.7649 | 0.6624 | 0.5371 | 0.5685 (+0.0053) | 0.6429 | 0.5908 | 0.4717 | +0.0209 | FAIL/ok/FAIL | MIRACL ar precision_at_k |
| 0 | 0.45 | 0.6559 (+0.0375) | 0.7649 | 0.6644 | 0.5383 | 0.5704 (+0.0073) | 0.6458 | 0.5912 | 0.4742 | +0.0224 | FAIL/ok/FAIL | none |
| 0 | 0.7 | 0.6569 (+0.0385) | 0.7650 | 0.6684 | 0.5374 | 0.5694 (+0.0063) | 0.6457 | 0.5897 | 0.4728 | +0.0224 | FAIL/ok/FAIL | none |
| 0 | 0.9 | 0.6580 (+0.0396) | 0.7687 | 0.6684 | 0.5370 | 0.5733 (+0.0102) | 0.6547 | 0.5920 | 0.4733 | +0.0249 | FAIL/ok/FAIL | none |
| 0 | 1.125 | 0.6599 (+0.0415) | 0.7688 | 0.6719 | 0.5390 | 0.5741 (+0.0110) | 0.6547 | 0.5938 | 0.4739 | +0.0262 | FAIL/ok/FAIL | none |
| 0 | 1.55 | 0.6574 (+0.0390) | 0.7682 | 0.6724 | 0.5315 | 0.5751 (+0.0119) | 0.6576 | 0.5938 | 0.4738 | +0.0254 | FAIL/ok/FAIL | none |
| 0 | 2.25 | 0.6572 (+0.0387) | 0.7677 | 0.6722 | 0.5316 | 0.5739 (+0.0108) | 0.6568 | 0.5905 | 0.4743 | +0.0248 | FAIL/ok/FAIL | none |
| 2 | 0.225 | 0.6548 (+0.0364) | 0.7649 | 0.6624 | 0.5371 | 0.5685 (+0.0053) | 0.6426 | 0.5909 | 0.4719 | +0.0209 | FAIL/ok/ok | MIRACL ar precision_at_k, MIRACL all precision_at_k |
| 2 | 0.45 | 0.6569 (+0.0385) | 0.7652 | 0.6680 | 0.5375 | 0.5695 (+0.0064) | 0.6452 | 0.5897 | 0.4736 | +0.0224 | FAIL/ok/ok | none |
| 2 | 0.7 | 0.6591 (+0.0407) | 0.7688 | 0.6721 | 0.5364 | 0.5742 (+0.0110) | 0.6558 | 0.5928 | 0.4739 | +0.0259 | FAIL/ok/ok | none |
| 2 | 0.9 | 0.6568 (+0.0384) | 0.7682 | 0.6678 | 0.5344 | 0.5765 (+0.0134) | 0.6594 | 0.5956 | 0.4745 | +0.0259 | FAIL/ok/ok | none |
| 2 | 1.125 | 0.6566 (+0.0382) | 0.7715 | 0.6680 | 0.5304 | 0.5761 (+0.0130) | 0.6596 | 0.5963 | 0.4725 | +0.0256 | FAIL/ok/ok | none |
| 2 | 1.55 | 0.6581 (+0.0397) | 0.7790 | 0.6666 | 0.5287 | 0.5753 (+0.0122) | 0.6607 | 0.5930 | 0.4721 | +0.0259 | ok/ok/ok | none |
| 2 | 2.25 | 0.6562 (+0.0378) | 0.7788 | 0.6660 | 0.5238 | 0.5815 (+0.0184) | 0.6711 | 0.6019 | 0.4715 | +0.0281 | ok/ok/ok | none |
| 5 | 0.225 | 0.6557 (+0.0373) | 0.7649 | 0.6648 | 0.5376 | 0.5702 (+0.0070) | 0.6457 | 0.5907 | 0.4741 | +0.0222 | FAIL/ok/ok | none |
| 5 | 0.45 | 0.6616 (+0.0432) | 0.7813 | 0.6677 | 0.5357 | 0.5746 (+0.0115) | 0.6559 | 0.5942 | 0.4738 | +0.0273 | FAIL/ok/ok | none |
| 5 | 0.7 | 0.6602 (+0.0418) | 0.7797 | 0.6666 | 0.5342 | 0.5829 (+0.0198) | 0.6647 | 0.6055 | 0.4786 | +0.0308 | FAIL/ok/ok | none |
| 5 | 0.9 | 0.6578 (+0.0394) | 0.7744 | 0.6659 | 0.5331 | 0.5793 (+0.0161) | 0.6634 | 0.6002 | 0.4742 | +0.0278 | ok/ok/ok | none |
| 5 | 1.125 | 0.6566 (+0.0382) | 0.7744 | 0.6638 | 0.5315 | 0.5821 (+0.0190) | 0.6682 | 0.6040 | 0.4741 | +0.0286 | ok/ok/ok | none |
| 5 | 1.55 | 0.6581 (+0.0397) | 0.7788 | 0.6642 | 0.5314 | 0.5812 (+0.0181) | 0.6687 | 0.6068 | 0.4681 | +0.0289 | ok/ok/ok | none |
| 5 | 2.25 | 0.6520 (+0.0336) | 0.7704 | 0.6667 | 0.5189 | 0.5836 (+0.0205) | 0.6709 | 0.6120 | 0.4680 | +0.0270 | ok/ok/ok | none |
| 10 | 0.225 | 0.6576 (+0.0392) | 0.7759 | 0.6641 | 0.5328 | 0.5731 (+0.0100) | 0.6533 | 0.5920 | 0.4740 | +0.0246 | FAIL/ok/ok | none |
| 10 | 0.45 | 0.6571 (+0.0387) | 0.7705 | 0.6643 | 0.5366 | 0.5798 (+0.0166) | 0.6619 | 0.6030 | 0.4744 | +0.0277 | FAIL/ok/ok | none |
| 10 | 0.7 | 0.6564 (+0.0380) | 0.7828 | 0.6661 | 0.5201 | 0.5814 (+0.0183) | 0.6697 | 0.6057 | 0.4688 | +0.0281 | ok/ok/ok | none |
| 10 | 0.9 | 0.6530 (+0.0346) | 0.7738 | 0.6621 | 0.5231 | 0.5831 (+0.0199) | 0.6698 | 0.6141 | 0.4653 | +0.0273 | ok/ok/ok | none |
| 10 | 1.125 | 0.6527 (+0.0343) | 0.7732 | 0.6632 | 0.5219 | 0.5838 (+0.0207) | 0.6676 | 0.6168 | 0.4670 | +0.0275 | ok/ok/ok | none |
| 10 | 1.55 | 0.6493 (+0.0309) | 0.7695 | 0.6630 | 0.5153 | 0.5811 (+0.0180) | 0.6657 | 0.6158 | 0.4619 | +0.0244 | ok/ok/ok | none |
| 10 | 2.25 | 0.6403 (+0.0219) | 0.7592 | 0.6578 | 0.5040 | 0.5820 (+0.0189) | 0.6630 | 0.6163 | 0.4668 | +0.0204 | ok/ok/ok | none |
| 20 | 0.225 | 0.6581 (+0.0397) | 0.7751 | 0.6649 | 0.5342 | 0.5803 (+0.0171) | 0.6607 | 0.6053 | 0.4748 | +0.0284 | FAIL/ok/ok | none |
| 20 | 0.45 | 0.6491 (+0.0307) | 0.7729 | 0.6586 | 0.5160 | 0.5783 (+0.0152) | 0.6638 | 0.6087 | 0.4625 | +0.0230 | FAIL/ok/ok | none |
| 20 | 0.7 | 0.6394 (+0.0210) | 0.7598 | 0.6572 | 0.5014 | 0.5796 (+0.0165) | 0.6595 | 0.6185 | 0.4608 | +0.0188 | ok/ok/ok | none |
| 20 | 0.9 | 0.6387 (+0.0203) | 0.7580 | 0.6578 | 0.5003 | 0.5762 (+0.0131) | 0.6488 | 0.6197 | 0.4601 | +0.0167 | ok/ok/ok | none |
| 20 | 1.125 | 0.6357 (+0.0173) | 0.7522 | 0.6560 | 0.4988 | 0.5728 (+0.0096) | 0.6457 | 0.6193 | 0.4533 | +0.0135 | ok/ok/ok | none |
| 20 | 1.55 | 0.6342 (+0.0158) | 0.7467 | 0.6562 | 0.4996 | 0.5694 (+0.0063) | 0.6430 | 0.6153 | 0.4500 | +0.0110 | ok/ok/ok | none |
| 20 | 2.25 | 0.6276 (+0.0092) | 0.7413 | 0.6552 | 0.4864 | 0.5708 (+0.0077) | 0.6520 | 0.6075 | 0.4531 | +0.0085 | ok/ok/ok | none |
| 30 | 0.225 | 0.6526 (+0.0342) | 0.7732 | 0.6623 | 0.5223 | 0.5806 (+0.0175) | 0.6648 | 0.6098 | 0.4673 | +0.0259 | FAIL/ok/ok | none |
| 30 | 0.45 | 0.6383 (+0.0198) | 0.7579 | 0.6564 | 0.5005 | 0.5719 (+0.0088) | 0.6453 | 0.6177 | 0.4526 | +0.0143 | FAIL/ok/ok | none |
| 30 | 0.7 | 0.6353 (+0.0169) | 0.7530 | 0.6545 | 0.4984 | 0.5718 (+0.0087) | 0.6463 | 0.6152 | 0.4538 | +0.0128 | ok/ok/ok | none |
| 30 | 0.9 | 0.6328 (+0.0144) | 0.7469 | 0.6567 | 0.4948 | 0.5651 (+0.0020) | 0.6426 | 0.6050 | 0.4477 | +0.0082 | ok/ok/ok | none |
| 30 | 1.125 | 0.6274 (+0.0090) | 0.7411 | 0.6565 | 0.4846 | 0.5670 (+0.0039) | 0.6500 | 0.5976 | 0.4535 | +0.0064 | ok/ok/ok | none |
| 30 | 1.55 | 0.6244 (+0.0060) | 0.7373 | 0.6554 | 0.4806 | 0.5682 (+0.0051) | 0.6498 | 0.5949 | 0.4600 | +0.0056 | ok/ok/ok | none |
| 30 | 2.25 | 0.6193 (+0.0009) | 0.7314 | 0.6550 | 0.4715 | 0.5648 (+0.0017) | 0.6498 | 0.5874 | 0.4573 | +0.0013 | ok/ok/ok | none |
| 45 | 0.225 | 0.6440 (+0.0256) | 0.7686 | 0.6580 | 0.5054 | 0.5788 (+0.0157) | 0.6619 | 0.6141 | 0.4605 | +0.0206 | FAIL/ok/ok | none |
| 45 | 0.45 | 0.6365 (+0.0181) | 0.7562 | 0.6567 | 0.4965 | 0.5649 (+0.0018) | 0.6418 | 0.6025 | 0.4505 | +0.0099 | FAIL/ok/ok | none |
| 45 | 0.7 | 0.6262 (+0.0078) | 0.7389 | 0.6556 | 0.4842 | 0.5653 (+0.0022) | 0.6516 | 0.5880 | 0.4562 | +0.0050 | ok/ok/ok | none |
| 45 | 0.9 | 0.6198 (+0.0014) | 0.7311 | 0.6541 | 0.4743 | 0.5676 (+0.0045) | 0.6543 | 0.5876 | 0.4610 | +0.0030 | ok/ok/ok | none |
| 45 | 1.125 | 0.6181 (−0.0003) | 0.7269 | 0.6550 | 0.4724 | 0.5636 (+0.0005) | 0.6493 | 0.5867 | 0.4549 | +0.0001 | ok/ok/ok | none |
| 45 | 1.55 | 0.6120 (−0.0064) | 0.7201 | 0.6534 | 0.4623 | 0.5604 (−0.0027) | 0.6480 | 0.5839 | 0.4493 | −0.0046 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL en ndcg_at_k, MIRACL fr mrr_at_k, MIRACL all mrr_at_k |
| 45 | 2.25 | 0.6078 (−0.0106) | 0.7100 | 0.6536 | 0.4598 | 0.5585 (−0.0046) | 0.6482 | 0.5771 | 0.4501 | −0.0076 | ok/ok/ok | BEIR scifact ndcg_at_k, BEIR scifact mrr_at_k, BEIR fiqa ndcg_at_k, BEIR fiqa precision_at_k, BEIR all ndcg_at_k, BEIR all mrr_at_k, MIRACL en ndcg_at_k, MIRACL en mrr_at_k, MIRACL all mrr_at_k |

### lexicalScore components (in the current blend; nDCG@10 change vs current with 95% interval)

| Component | Description | SciFact | NFCorpus | FiQA | BEIR all | Arabic | English | French | MIRACL all |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| drop-title | title field off (a term in the title counts in content or URL instead) | −0.0358 (−0.0698..−0.0020) | +0.0017 (−0.0218..+0.0261) | +0.0000 (+0.0000..+0.0000) | −0.0114 (−0.0259..+0.0020) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| drop-content | content field off | −0.0326 (−0.0959..+0.0249) | −0.0290 (−0.0687..+0.0078) | +0.0641 (+0.0185..+0.1095) | +0.0008 (−0.0271..+0.0304) | −0.0109 (−0.0719..+0.0482) | −0.0030 (−0.0527..+0.0501) | +0.0130 (−0.0423..+0.0649) | −0.0003 (−0.0325..+0.0349) |
| drop-url | URL field off | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| drop-coverage-term | field-weighted term only (0.3 coverage share removed) | +0.0187 (+0.0025..+0.0393) | −0.0019 (−0.0121..+0.0058) | +0.0009 (−0.0035..+0.0069) | +0.0059 (−0.0008..+0.0131) | +0.0005 (−0.0118..+0.0119) | +0.0014 (−0.0005..+0.0036) | +0.0059 (+0.0001..+0.0152) | +0.0026 (−0.0022..+0.0080) |
| drop-weight-term | coverage term only (field weights removed) | −0.0057 (−0.0298..+0.0194) | +0.0000 (−0.0194..+0.0218) | −0.0103 (−0.0234..−0.0003) | −0.0054 (−0.0165..+0.0070) | −0.0013 (−0.0044..+0.0017) | −0.0020 (−0.0042..−0.0003) | −0.0046 (−0.0174..+0.0038) | −0.0026 (−0.0075..+0.0006) |
| drop-short-query-neutral | one-term queries scored normally instead of 0.5 | +0.0000 (+0.0000..+0.0000) | −0.0016 (−0.0040..+0.0000) | +0.0000 (+0.0000..+0.0000) | −0.0005 (−0.0013..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| drop-plural | no +s/-s folding | −0.0119 (−0.0330..+0.0092) | −0.0046 (−0.0150..+0.0037) | +0.0029 (−0.0047..+0.0109) | −0.0045 (−0.0130..+0.0031) | +0.0000 (+0.0000..+0.0000) | +0.0304 (+0.0105..+0.0527) | +0.0109 (−0.0122..+0.0361) | +0.0138 (+0.0031..+0.0254) |
| drop-separator | no ._- separator alternative | −0.0036 (−0.0108..+0.0000) | +0.0000 (+0.0000..+0.0000) | −0.0031 (−0.0092..+0.0000) | −0.0022 (−0.0058..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0014 (+0.0000..+0.0042) | +0.0000 (+0.0000..+0.0000) | +0.0005 (+0.0000..+0.0014) |
| drop-substring | no substring match for non-ASCII terms | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0202 (−0.0061..+0.0473) | +0.0000 (+0.0000..+0.0000) | +0.0049 (−0.0025..+0.0163) | +0.0084 (−0.0008..+0.0177) |
| drop-docs-synonym | no docs/documentation synonym | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| drop-arabic-fold | no Arabic diacritic and alef folding | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | −0.0093 (−0.0382..+0.0184) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | −0.0031 (−0.0122..+0.0060) |
| drop-stop-words | stop words kept as query terms | +0.0025 (−0.0142..+0.0191) | −0.0088 (−0.0271..+0.0101) | −0.0135 (−0.0473..+0.0216) | −0.0066 (−0.0205..+0.0065) | −0.0107 (−0.0283..+0.0062) | +0.0022 (−0.0218..+0.0261) | +0.0202 (+0.0065..+0.0377) | +0.0039 (−0.0073..+0.0157) |
| title-only | title field only | −0.0326 (−0.0929..+0.0270) | −0.0290 (−0.0709..+0.0074) | +0.0641 (+0.0203..+0.1091) | +0.0008 (−0.0293..+0.0288) | −0.0109 (−0.0706..+0.0506) | −0.0030 (−0.0520..+0.0501) | +0.0130 (−0.0378..+0.0680) | −0.0003 (−0.0334..+0.0316) |
| content-only | content field only | −0.0358 (−0.0693..−0.0036) | +0.0017 (−0.0209..+0.0239) | +0.0000 (+0.0000..+0.0000) | −0.0114 (−0.0251..+0.0023) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| url-only | URL field only | +0.0379 (−0.0065..+0.0860) | +0.0080 (−0.0223..+0.0414) | +0.0641 (+0.0196..+0.1086) | +0.0367 (+0.0115..+0.0610) | −0.0109 (−0.0708..+0.0496) | −0.0030 (−0.0514..+0.0500) | +0.0130 (−0.0403..+0.0696) | −0.0003 (−0.0332..+0.0332) |

### URL canonicalisation, deduplication and source priority

| Benchmark | candidates | URLs changed by canonicalSource | trailing-slash URLs | duplicate URLs in a query | queries with content families | rows merged | families hiding a better-graded member | nDCG@10 without dedupe | with dedupe | change | rankForVerification: queries reordered |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BEIR dev | 3840 | 0 | 0 | 0 | 9 | 9 | 0 | 0.6184 | 0.6181 | −0.0004 (−0.0015..+0.0004) | 0 |
| MIRACL dev | 3360 | 0 | 0 | 0 | 3 | 3 | 0 | 0.5631 | 0.5631 | +0.0000 (+0.0000..+0.0000) | 0 |

### Query length (query terms after stop words; nDCG@10)

BEIR development:

| Bucket | queries | input | current | cap:tau=0.3 | current vs input | chosen vs current |
| --- | --- | --- | --- | --- | --- | --- |
| 0-1 | 7 | 0.8403 | 0.8403 | 0.8403 | +0.0000 (+0.0000..+0.0000) | +0.0000 (+0.0000..+0.0000) |
| 2-3 | 45 | 0.6226 | 0.6305 | 0.6330 | +0.0079 (−0.0303..+0.0487) | +0.0025 (−0.0354..+0.0386) |
| 4-6 | 78 | 0.6749 | 0.6346 | 0.6688 | −0.0404 (−0.0844..+0.0007) | +0.0343 (−0.0005..+0.0702) |
| 7+ | 110 | 0.6425 | 0.5879 | 0.6302 | −0.0546 (−0.0963..−0.0141) | +0.0423 (+0.0101..+0.0777) |

MIRACL development:

| Bucket | queries | input | current | cap:tau=0.3 | current vs input | chosen vs current |
| --- | --- | --- | --- | --- | --- | --- |
| 2-3 | 25 | 0.5285 | 0.5421 | 0.5523 | +0.0136 (−0.0856..+0.1031) | +0.0102 (−0.0655..+0.0883) |
| 4-6 | 126 | 0.5677 | 0.5559 | 0.5861 | −0.0118 (−0.0538..+0.0341) | +0.0302 (−0.0061..+0.0696) |
| 7+ | 59 | 0.5669 | 0.5875 | 0.5910 | +0.0207 (−0.0308..+0.0712) | +0.0035 (−0.0427..+0.0482) |

### Input rank of the first relevant candidate (nDCG@10)

BEIR development:

| Bucket | queries | input | current | cap:tau=0.3 | current vs input | chosen vs current |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 118 | 0.9337 | 0.8542 | 0.9192 | −0.0794 (−0.1127..−0.0482) | +0.0649 (+0.0380..+0.0949) |
| 2-3 | 50 | 0.5781 | 0.5789 | 0.5634 | +0.0008 (−0.0601..+0.0637) | −0.0154 (−0.0648..+0.0297) |
| 4-10 | 55 | 0.3298 | 0.2972 | 0.3275 | −0.0326 (−0.0753..+0.0100) | +0.0303 (−0.0063..+0.0689) |
| 11-16 | 17 | 0.0000 | 0.1370 | 0.0713 | +0.1370 (+0.0581..+0.2192) | −0.0657 (−0.1492..+0.0136) |

MIRACL development:

| Bucket | queries | input | current | cap:tau=0.3 | current vs input | chosen vs current |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 84 | 0.9105 | 0.8021 | 0.9053 | −0.1084 (−0.1550..−0.0609) | +0.1031 (+0.0626..+0.1478) |
| 2-3 | 47 | 0.5603 | 0.5669 | 0.5682 | +0.0066 (−0.0595..+0.0697) | +0.0013 (−0.0587..+0.0546) |
| 4-10 | 44 | 0.3493 | 0.3726 | 0.3617 | +0.0233 (−0.0316..+0.0849) | −0.0110 (−0.0711..+0.0427) |
| 11-16 | 35 | 0.0000 | 0.2239 | 0.1102 | +0.2239 (+0.1669..+0.2810) | −0.1137 (−0.1694..−0.0625) |

### Signal diagnostics (mean within-query AUC: relevant vs non-relevant candidates, 0.5 = uninformative)

BEIR development:

| Group | queries | mean query terms | relevant per query | mean relevant input position | Kendall tau (input order, L) | queries with constant L | AUC input position | AUC lexical score L | AUC weight term only | AUC coverage term only | AUC title field only | AUC content field only | AUC url field only | AUC content length |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SciFact | 80 | 9.25 | 1.09 | 2.82 | 0.3856 | 0% | 0.8801 | 0.7926 | 0.8108 | 0.7719 | 0.7501 | 0.7558 | 0.5000 | 0.3881 |
| NFCorpus | 80 | 3.24 | 4.34 | 6.10 | 0.3965 | 9% | 0.7055 | 0.7048 | 0.6975 | 0.6544 | 0.6344 | 0.6593 | 0.5000 | 0.4664 |
| FiQA | 80 | 7.85 | 1.34 | 5.46 | 0.1955 | 0% | 0.7062 | 0.5515 | 0.5515 | 0.5515 | 0.5000 | 0.5515 | 0.5000 | 0.4033 |
| all | 240 | 6.78 | 2.25 | 4.80 | 0.3237 | 3% | 0.7644 | 0.6828 | 0.6865 | 0.6593 | 0.6281 | 0.6555 | 0.5000 | 0.4188 |

MIRACL development:

| Group | queries | mean query terms | relevant per query | mean relevant input position | Kendall tau (input order, L) | queries with constant L | AUC input position | AUC lexical score L | AUC weight term only | AUC coverage term only | AUC title field only | AUC content field only | AUC url field only | AUC content length |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Arabic | 70 | 5.23 | 1.43 | 4.50 | 0.1938 | 0% | 0.7745 | 0.7380 | 0.7380 | 0.7380 | 0.5000 | 0.7380 | 0.5000 | 0.5794 |
| English | 70 | 5.43 | 2.03 | 5.49 | 0.2081 | 4% | 0.7188 | 0.6411 | 0.6411 | 0.6411 | 0.5000 | 0.6411 | 0.5000 | 0.5693 |
| French | 70 | 5.70 | 1.47 | 6.76 | 0.1432 | 1% | 0.6220 | 0.5619 | 0.5619 | 0.5619 | 0.5000 | 0.5619 | 0.5000 | 0.5284 |
| all | 210 | 5.45 | 1.64 | 5.58 | 0.1815 | 2% | 0.7051 | 0.6470 | 0.6470 | 0.6470 | 0.5000 | 0.6470 | 0.5000 | 0.5590 |

### Jina reranker v3.5 (recorded MIRACL development rankings)

With 16 candidates the whole list is the rerank pool, so runSearch returns the recorded Jina order whatever mergeEvidence did: identical on input 210/210, current 210/210, base 210/210, cap:tau=0.3 210/210. Pool-8 rows assume Jina orders a subset as it orders the full list (not verifiable without new calls).

| Variant | Group | nDCG@10 | vs input | vs current | MRR@10 vs current | P@10 vs current |
| --- | --- | --- | --- | --- | --- | --- |
| jina | Arabic | 0.8970 | +0.2587 (+0.1924..+0.3227) | +0.2478 (+0.1887..+0.3134) | +0.2818 | +0.0143 |
| jina | English | 0.9001 | +0.3174 (+0.2347..+0.4008) | +0.3144 (+0.2443..+0.3866) | +0.3561 | +0.0286 |
| jina | French | 0.8317 | +0.3643 (+0.2716..+0.4526) | +0.3773 (+0.2901..+0.4619) | +0.4108 | +0.0300 |
| jina | all | 0.8763 | +0.3135 (+0.2682..+0.3635) | +0.3132 (+0.2718..+0.3585) | +0.3496 | +0.0243 |
| jina-pool8:runSearch | Arabic | 0.8164 | +0.1780 (+0.1071..+0.2503) | +0.1671 (+0.1173..+0.2186) | +0.2194 | +0.0000 |
| jina-pool8:runSearch | English | 0.7759 | +0.1932 (+0.1203..+0.2716) | +0.1902 (+0.1310..+0.2546) | +0.2667 | +0.0014 |
| jina-pool8:runSearch | French | 0.6395 | +0.1720 (+0.0942..+0.2546) | +0.1850 (+0.1216..+0.2491) | +0.2494 | +0.0014 |
| jina-pool8:runSearch | all | 0.7439 | +0.1811 (+0.1387..+0.2240) | +0.1808 (+0.1485..+0.2151) | +0.2452 | +0.0010 |
| jina-pool8:merge | Arabic | 0.8199 | +0.1816 (+0.1184..+0.2502) | +0.1707 (+0.1203..+0.2222) | +0.2194 | +0.0000 |
| jina-pool8:merge | English | 0.7667 | +0.1840 (+0.1149..+0.2605) | +0.1810 (+0.1208..+0.2415) | +0.2635 | +0.0000 |
| jina-pool8:merge | French | 0.6309 | +0.1635 (+0.0886..+0.2442) | +0.1764 (+0.1129..+0.2389) | +0.2369 | +0.0000 |
| jina-pool8:merge | all | 0.7392 | +0.1764 (+0.1342..+0.2181) | +0.1760 (+0.1425..+0.2101) | +0.2399 | +0.0000 |
| jina-pool8:input | Arabic | 0.7807 | +0.1424 (+0.0952..+0.1911) | +0.1315 (+0.0648..+0.2040) | +0.1872 | −0.0043 |
| jina-pool8:input | English | 0.7201 | +0.1375 (+0.0843..+0.1906) | +0.1344 (+0.0761..+0.1953) | +0.1938 | +0.0029 |
| jina-pool8:input | French | 0.6317 | +0.1643 (+0.1090..+0.2233) | +0.1773 (+0.0972..+0.2577) | +0.2612 | −0.0043 |
| jina-pool8:input | all | 0.7109 | +0.1481 (+0.1191..+0.1791) | +0.1477 (+0.1089..+0.1873) | +0.2141 | −0.0019 |
| jina-pool8:runSearch@cap:tau=0.3 | Arabic | 0.8185 | +0.1802 (+0.1152..+0.2473) | +0.1693 (+0.1156..+0.2228) | +0.2195 | +0.0014 |
| jina-pool8:runSearch@cap:tau=0.3 | English | 0.7815 | +0.1988 (+0.1266..+0.2767) | +0.1958 (+0.1370..+0.2573) | +0.2667 | +0.0057 |
| jina-pool8:runSearch@cap:tau=0.3 | French | 0.6321 | +0.1647 (+0.0843..+0.2491) | +0.1777 (+0.1118..+0.2464) | +0.2480 | −0.0014 |
| jina-pool8:runSearch@cap:tau=0.3 | all | 0.7440 | +0.1812 (+0.1371..+0.2262) | +0.1809 (+0.1456..+0.2154) | +0.2447 | +0.0019 |

### Pre-registered selection

Candidates: the blend, cap and prior grids (lexicalScore components are diagnostics only). Admissible: no regression against the current code under the regression rule of docs/benchmarks.md for any group and metric of BEIR dev and MIRACL dev (24 checks), and probes P1 (relevant evidence beats unrelated consensus), P2 (the BEIR evaluator test case improves on input order) and P3 (the synthetic suite stays at nDCG=1, MRR=1) pass. Objective J = mean of the BEIR all and MIRACL all nDCG@10 changes against the current code. Eligible: admissible, J >= 0.01 and the 95% interval of at least one benchmark's all nDCG@10 change lies above 0. No eligible candidate: no change is justified. Otherwise, among eligible candidates with J >= best J - 0.005, prefer family blend, then cap, then prior; within a family the parameter closest to the current code (blend: smallest |b - 0.70|; cap: largest tau; prior: largest k, then smallest |b - 0.70|).

Result: **cap:tau=0.3** is justified. 18 of 29 admissible candidates are eligible; best J 0.0289; 11 within 0.005 of it; preference order picks cap:tau=0.3 (J 0.0256).

| Plateau candidate (preference order) | J | BEIR all change | MIRACL all change |
| --- | --- | --- | --- |
| cap:tau=0.3 | +0.0256 | +0.0310 | +0.0203 |
| prior:k=10,b=0.7 | +0.0281 | +0.0380 | +0.0183 |
| prior:k=10,b=0.9 | +0.0273 | +0.0346 | +0.0199 |
| prior:k=10,b=1.125 | +0.0275 | +0.0343 | +0.0207 |
| prior:k=10,b=1.55 | +0.0244 | +0.0309 | +0.0180 |
| prior:k=5,b=0.9 | +0.0278 | +0.0394 | +0.0161 |
| prior:k=5,b=1.125 | +0.0286 | +0.0382 | +0.0190 |
| prior:k=5,b=1.55 | +0.0289 | +0.0397 | +0.0181 |
| prior:k=5,b=2.25 | +0.0270 | +0.0336 | +0.0205 |
| prior:k=2,b=1.55 | +0.0259 | +0.0397 | +0.0122 |
| prior:k=2,b=2.25 | +0.0281 | +0.0378 | +0.0184 |

Highest J overall: prior:k=5,b=0.7 (J +0.0308, inadmissible: probe P1 fails); prior:k=5,b=1.55 (J +0.0289); prior:k=5,b=1.125 (J +0.0286); prior:k=20,b=0.225 (J +0.0284, inadmissible: probe P1 fails); prior:k=10,b=0.7 (J +0.0281).

### Full results: nDCG@10 for every variant

BEIR development:

| Variant | SciFact nDCG@10 (vs input; vs current) | NFCorpus nDCG@10 (vs input; vs current) | FiQA nDCG@10 (vs input; vs current) | all nDCG@10 (vs input; vs current) |
| --- | --- | --- | --- | --- |
| input | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0099..+0.0854)) | 0.6632 (+0.0000 (+0.0000..+0.0000); +0.0080 (−0.0246..+0.0422)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0205..+0.1093)) | 0.6551 (+0.0000 (+0.0000..+0.0000); +0.0367 (+0.0125..+0.0623)) |
| current | 0.7269 (−0.0379 (−0.0840..+0.0096); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0425..+0.0225); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1062..−0.0204); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0615..−0.0100); +0.0000 (+0.0000..+0.0000)) |
| base | 0.7269 (−0.0379 (−0.0851..+0.0091); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0431..+0.0208); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1103..−0.0209); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0605..−0.0125); +0.0000 (+0.0000..+0.0000)) |
| rrf-only | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0095..+0.0863)) | 0.6632 (+0.0000 (+0.0000..+0.0000); +0.0080 (−0.0251..+0.0439)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0179..+0.1103)) | 0.6551 (+0.0000 (+0.0000..+0.0000); +0.0367 (+0.0119..+0.0613)) |
| lexical-only | 0.6857 (−0.0792 (−0.1414..−0.0182); −0.0412 (−0.0667..−0.0175)) | 0.6576 (−0.0056 (−0.0481..+0.0330); +0.0023 (−0.0146..+0.0227)) | 0.4223 (−0.1148 (−0.1755..−0.0574); −0.0508 (−0.0790..−0.0252)) | 0.5885 (−0.0665 (−0.0997..−0.0356); −0.0299 (−0.0446..−0.0162)) |
| blend:b=0 | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0071..+0.0871)) | 0.6632 (+0.0000 (+0.0000..+0.0000); +0.0080 (−0.0220..+0.0419)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0177..+0.1106)) | 0.6551 (+0.0000 (+0.0000..+0.0000); +0.0367 (+0.0116..+0.0598)) |
| blend:b=0.045 | 0.7767 (+0.0119 (−0.0058..+0.0315); +0.0498 (+0.0083..+0.0961)) | 0.6588 (−0.0044 (−0.0161..+0.0045); +0.0036 (−0.0220..+0.0342)) | 0.5387 (+0.0016 (−0.0138..+0.0174); +0.0657 (+0.0277..+0.1059)) | 0.6581 (+0.0030 (−0.0055..+0.0121); +0.0397 (+0.0186..+0.0632)) |
| blend:b=0.1125 | 0.7732 (+0.0083 (−0.0254..+0.0410); +0.0463 (+0.0171..+0.0795)) | 0.6595 (−0.0037 (−0.0231..+0.0150); +0.0043 (−0.0139..+0.0239)) | 0.5294 (−0.0077 (−0.0301..+0.0142); +0.0563 (+0.0223..+0.0929)) | 0.6540 (−0.0010 (−0.0149..+0.0131); +0.0356 (+0.0197..+0.0533)) |
| blend:b=0.225 | 0.7630 (−0.0018 (−0.0388..+0.0385); +0.0361 (+0.0145..+0.0613)) | 0.6537 (−0.0096 (−0.0351..+0.0143); −0.0016 (−0.0158..+0.0108)) | 0.4980 (−0.0391 (−0.0747..−0.0063); +0.0250 (+0.0019..+0.0487)) | 0.6382 (−0.0168 (−0.0352..+0.0030); +0.0198 (+0.0086..+0.0326)) |
| blend:b=0.3375 | 0.7562 (−0.0087 (−0.0484..+0.0322); +0.0293 (+0.0103..+0.0520)) | 0.6560 (−0.0072 (−0.0360..+0.0201); +0.0008 (−0.0064..+0.0075)) | 0.4941 (−0.0430 (−0.0828..−0.0055); +0.0211 (+0.0056..+0.0384)) | 0.6354 (−0.0196 (−0.0404..+0.0012); +0.0170 (+0.0083..+0.0272)) |
| blend:b=0.45 | 0.7431 (−0.0218 (−0.0653..+0.0226); +0.0162 (+0.0042..+0.0320)) | 0.6554 (−0.0078 (−0.0417..+0.0212); +0.0002 (−0.0033..+0.0038)) | 0.4876 (−0.0495 (−0.0916..−0.0087); +0.0146 (+0.0015..+0.0309)) | 0.6287 (−0.0264 (−0.0489..−0.0046); +0.0103 (+0.0041..+0.0182)) |
| blend:b=0.5625 | 0.7363 (−0.0285 (−0.0764..+0.0181); +0.0094 (+0.0006..+0.0208)) | 0.6541 (−0.0091 (−0.0417..+0.0204); −0.0012 (−0.0032..+0.0004)) | 0.4759 (−0.0612 (−0.1048..−0.0172); +0.0029 (−0.0024..+0.0095)) | 0.6221 (−0.0329 (−0.0574..−0.0094); +0.0037 (+0.0001..+0.0085)) |
| blend:b=0.7 | 0.7269 (−0.0379 (−0.0842..+0.0107); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0418..+0.0231); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1101..−0.0193); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0617..−0.0126); +0.0000 (+0.0000..+0.0000)) |
| blend:b=0.9 | 0.7209 (−0.0440 (−0.0937..+0.0065); −0.0060 (−0.0161..+0.0000)) | 0.6512 (−0.0120 (−0.0482..+0.0197); −0.0041 (−0.0105..+0.0009)) | 0.4639 (−0.0732 (−0.1223..−0.0266); −0.0092 (−0.0221..+0.0004)) | 0.6120 (−0.0431 (−0.0694..−0.0188); −0.0064 (−0.0121..−0.0015)) |
| blend:b=1.125 | 0.7165 (−0.0484 (−0.0985..+0.0012); −0.0105 (−0.0223..−0.0022)) | 0.6529 (−0.0103 (−0.0456..+0.0230); −0.0023 (−0.0095..+0.0042)) | 0.4618 (−0.0753 (−0.1229..−0.0304); −0.0112 (−0.0252..−0.0016)) | 0.6104 (−0.0447 (−0.0693..−0.0181); −0.0080 (−0.0142..−0.0027)) |
| blend:b=1.55 | 0.7063 (−0.0586 (−0.1124..−0.0068); −0.0206 (−0.0355..−0.0077)) | 0.6533 (−0.0100 (−0.0461..+0.0227); −0.0020 (−0.0092..+0.0050)) | 0.4541 (−0.0830 (−0.1336..−0.0339); −0.0189 (−0.0360..−0.0020)) | 0.6046 (−0.0505 (−0.0786..−0.0235); −0.0138 (−0.0217..−0.0061)) |
| blend:b=2.25 | 0.7070 (−0.0579 (−0.1135..−0.0030); −0.0199 (−0.0352..−0.0074)) | 0.6549 (−0.0084 (−0.0457..+0.0263); −0.0004 (−0.0103..+0.0096)) | 0.4391 (−0.0980 (−0.1485..−0.0446); −0.0339 (−0.0552..−0.0130)) | 0.6003 (−0.0547 (−0.0844..−0.0253); −0.0181 (−0.0272..−0.0089)) |
| blend:b=4.5 | 0.7072 (−0.0576 (−0.1134..−0.0014); −0.0197 (−0.0367..−0.0033)) | 0.6576 (−0.0057 (−0.0449..+0.0300); +0.0023 (−0.0101..+0.0163)) | 0.4303 (−0.1068 (−0.1617..−0.0494); −0.0428 (−0.0694..−0.0180)) | 0.5984 (−0.0567 (−0.0876..−0.0266); −0.0200 (−0.0314..−0.0091)) |
| cap:tau=0.1 | 0.7589 (−0.0060 (−0.0187..+0.0009); +0.0320 (−0.0136..+0.0786)) | 0.6676 (+0.0043 (−0.0013..+0.0133); +0.0123 (−0.0165..+0.0461)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0173..+0.1090)) | 0.6545 (−0.0006 (−0.0061..+0.0039); +0.0361 (+0.0130..+0.0605)) |
| cap:tau=0.15 | 0.7589 (−0.0060 (−0.0187..+0.0009); +0.0320 (−0.0139..+0.0786)) | 0.6676 (+0.0044 (−0.0013..+0.0145); +0.0124 (−0.0178..+0.0437)) | 0.5375 (+0.0004 (+0.0000..+0.0011); +0.0645 (+0.0189..+0.1106)) | 0.6547 (−0.0004 (−0.0058..+0.0038); +0.0363 (+0.0121..+0.0605)) |
| cap:tau=0.2 | 0.7544 (−0.0105 (−0.0347..+0.0078); +0.0275 (−0.0181..+0.0722)) | 0.6685 (+0.0052 (−0.0027..+0.0148); +0.0132 (−0.0157..+0.0462)) | 0.5367 (−0.0004 (−0.0114..+0.0101); +0.0637 (+0.0207..+0.1082)) | 0.6532 (−0.0019 (−0.0108..+0.0056); +0.0348 (+0.0095..+0.0590)) |
| cap:tau=0.25 | 0.7543 (−0.0106 (−0.0408..+0.0168); +0.0274 (−0.0152..+0.0707)) | 0.6617 (−0.0016 (−0.0209..+0.0136); +0.0064 (−0.0179..+0.0340)) | 0.5322 (−0.0049 (−0.0214..+0.0093); +0.0592 (+0.0171..+0.1031)) | 0.6494 (−0.0057 (−0.0185..+0.0068); +0.0310 (+0.0092..+0.0530)) |
| cap:tau=0.3 | 0.7441 (−0.0207 (−0.0557..+0.0118); +0.0172 (−0.0250..+0.0601)) | 0.6604 (−0.0029 (−0.0312..+0.0193); +0.0051 (−0.0180..+0.0274)) | 0.5437 (+0.0066 (−0.0149..+0.0261); +0.0707 (+0.0306..+0.1116)) | 0.6494 (−0.0057 (−0.0220..+0.0083); +0.0310 (+0.0106..+0.0530)) |
| cap:tau=0.35 | 0.7305 (−0.0343 (−0.0758..+0.0095); +0.0036 (−0.0271..+0.0396)) | 0.6575 (−0.0057 (−0.0347..+0.0182); +0.0022 (−0.0184..+0.0241)) | 0.5026 (−0.0345 (−0.0690..−0.0032); +0.0296 (−0.0057..+0.0649)) | 0.6302 (−0.0249 (−0.0453..−0.0047); +0.0118 (−0.0054..+0.0286)) |
| cap:tau=0.4 | 0.7144 (−0.0505 (−0.0986..−0.0053); −0.0125 (−0.0385..+0.0133)) | 0.6559 (−0.0073 (−0.0373..+0.0187); +0.0007 (−0.0178..+0.0196)) | 0.4958 (−0.0413 (−0.0818..−0.0016); +0.0228 (−0.0041..+0.0518)) | 0.6220 (−0.0330 (−0.0555..−0.0113); +0.0036 (−0.0103..+0.0177)) |
| cap:tau=0.5 | 0.7157 (−0.0492 (−0.0987..−0.0009); −0.0112 (−0.0318..+0.0097)) | 0.6525 (−0.0108 (−0.0398..+0.0171); −0.0028 (−0.0195..+0.0151)) | 0.4656 (−0.0715 (−0.1184..−0.0239); −0.0074 (−0.0273..+0.0132)) | 0.6112 (−0.0438 (−0.0692..−0.0194); −0.0072 (−0.0187..+0.0042)) |
| cap:tau=0.6 | 0.7232 (−0.0417 (−0.0939..+0.0059); −0.0038 (−0.0201..+0.0157)) | 0.6514 (−0.0118 (−0.0430..+0.0180); −0.0038 (−0.0178..+0.0068)) | 0.4628 (−0.0743 (−0.1233..−0.0282); −0.0103 (−0.0235..+0.0001)) | 0.6125 (−0.0426 (−0.0682..−0.0171); −0.0060 (−0.0139..+0.0020)) |
| cap:tau=0.7 | 0.7199 (−0.0450 (−0.0940..+0.0037); −0.0070 (−0.0178..−0.0008)) | 0.6491 (−0.0141 (−0.0491..+0.0163); −0.0061 (−0.0189..+0.0039)) | 0.4628 (−0.0743 (−0.1225..−0.0266); −0.0102 (−0.0232..−0.0005)) | 0.6106 (−0.0445 (−0.0700..−0.0180); −0.0078 (−0.0142..−0.0019)) |
| cap:tau=0.8 | 0.7209 (−0.0440 (−0.0949..+0.0046); −0.0060 (−0.0164..+0.0000)) | 0.6507 (−0.0126 (−0.0455..+0.0169); −0.0046 (−0.0117..+0.0021)) | 0.4639 (−0.0732 (−0.1205..−0.0285); −0.0092 (−0.0222..+0.0006)) | 0.6118 (−0.0432 (−0.0689..−0.0178); −0.0066 (−0.0125..−0.0015)) |
| cap:tau=0.9 | 0.7218 (−0.0431 (−0.0931..+0.0043); −0.0052 (−0.0149..+0.0000)) | 0.6548 (−0.0085 (−0.0426..+0.0225); −0.0005 (−0.0016..+0.0005)) | 0.4693 (−0.0678 (−0.1131..−0.0243); −0.0038 (−0.0113..+0.0003)) | 0.6153 (−0.0398 (−0.0647..−0.0152); −0.0031 (−0.0075..−0.0002)) |
| prior:k=0,b=0.225 | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0079..+0.0872)) | 0.6624 (−0.0008 (−0.0049..+0.0023); +0.0071 (−0.0227..+0.0419)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0215..+0.1105)) | 0.6548 (−0.0003 (−0.0016..+0.0008); +0.0364 (+0.0117..+0.0614)) |
| prior:k=0,b=0.45 | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0070..+0.0841)) | 0.6644 (+0.0012 (−0.0035..+0.0061); +0.0092 (−0.0216..+0.0437)) | 0.5383 (+0.0012 (−0.0064..+0.0108); +0.0653 (+0.0235..+0.1101)) | 0.6559 (+0.0008 (−0.0022..+0.0042); +0.0375 (+0.0133..+0.0613)) |
| prior:k=0,b=0.7 | 0.7650 (+0.0001 (−0.0008..+0.0009); +0.0380 (−0.0085..+0.0861)) | 0.6684 (+0.0051 (−0.0026..+0.0147); +0.0131 (−0.0163..+0.0459)) | 0.5374 (+0.0003 (−0.0076..+0.0107); +0.0644 (+0.0228..+0.1088)) | 0.6569 (+0.0018 (−0.0019..+0.0060); +0.0385 (+0.0144..+0.0620)) |
| prior:k=0,b=0.9 | 0.7687 (+0.0038 (−0.0004..+0.0115); +0.0417 (−0.0062..+0.0909)) | 0.6684 (+0.0052 (−0.0024..+0.0153); +0.0132 (−0.0154..+0.0460)) | 0.5370 (−0.0001 (−0.0084..+0.0099); +0.0639 (+0.0199..+0.1064)) | 0.6580 (+0.0030 (−0.0011..+0.0080); +0.0396 (+0.0151..+0.0626)) |
| prior:k=0,b=1.125 | 0.7688 (+0.0039 (−0.0003..+0.0116); +0.0419 (−0.0053..+0.0883)) | 0.6719 (+0.0087 (−0.0010..+0.0216); +0.0166 (−0.0102..+0.0481)) | 0.5390 (+0.0019 (−0.0070..+0.0127); +0.0660 (+0.0257..+0.1082)) | 0.6599 (+0.0048 (−0.0006..+0.0108); +0.0415 (+0.0188..+0.0650)) |
| prior:k=0,b=1.55 | 0.7682 (+0.0033 (−0.0020..+0.0127); +0.0413 (−0.0034..+0.0883)) | 0.6724 (+0.0091 (−0.0003..+0.0221); +0.0171 (−0.0093..+0.0465)) | 0.5315 (−0.0056 (−0.0201..+0.0088); +0.0585 (+0.0189..+0.1010)) | 0.6574 (+0.0023 (−0.0039..+0.0092); +0.0390 (+0.0161..+0.0622)) |
| prior:k=0,b=2.25 | 0.7677 (+0.0028 (−0.0036..+0.0115); +0.0407 (−0.0033..+0.0883)) | 0.6722 (+0.0089 (−0.0009..+0.0214); +0.0169 (−0.0089..+0.0503)) | 0.5316 (−0.0055 (−0.0227..+0.0107); +0.0586 (+0.0196..+0.0988)) | 0.6572 (+0.0021 (−0.0050..+0.0098); +0.0387 (+0.0149..+0.0609)) |
| prior:k=2,b=0.225 | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0086..+0.0838)) | 0.6624 (−0.0008 (−0.0049..+0.0024); +0.0072 (−0.0248..+0.0403)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0214..+0.1086)) | 0.6548 (−0.0003 (−0.0016..+0.0008); +0.0364 (+0.0119..+0.0605)) |
| prior:k=2,b=0.45 | 0.7652 (+0.0004 (+0.0000..+0.0010); +0.0383 (−0.0067..+0.0849)) | 0.6680 (+0.0047 (−0.0028..+0.0146); +0.0127 (−0.0154..+0.0468)) | 0.5375 (+0.0004 (−0.0074..+0.0100); +0.0645 (+0.0237..+0.1105)) | 0.6569 (+0.0018 (−0.0020..+0.0064); +0.0385 (+0.0152..+0.0615)) |
| prior:k=2,b=0.7 | 0.7688 (+0.0039 (−0.0004..+0.0115); +0.0419 (−0.0043..+0.0909)) | 0.6721 (+0.0089 (−0.0003..+0.0223); +0.0169 (−0.0104..+0.0476)) | 0.5364 (−0.0007 (−0.0086..+0.0093); +0.0633 (+0.0200..+0.1072)) | 0.6591 (+0.0040 (−0.0008..+0.0096); +0.0407 (+0.0174..+0.0650)) |
| prior:k=2,b=0.9 | 0.7682 (+0.0033 (−0.0022..+0.0119); +0.0413 (−0.0037..+0.0909)) | 0.6678 (+0.0045 (−0.0112..+0.0192); +0.0125 (−0.0128..+0.0397)) | 0.5344 (−0.0027 (−0.0148..+0.0099); +0.0614 (+0.0210..+0.1024)) | 0.6568 (+0.0017 (−0.0046..+0.0085); +0.0384 (+0.0160..+0.0616)) |
| prior:k=2,b=1.125 | 0.7715 (+0.0066 (−0.0005..+0.0163); +0.0445 (−0.0016..+0.0922)) | 0.6680 (+0.0047 (−0.0097..+0.0193); +0.0127 (−0.0129..+0.0390)) | 0.5304 (−0.0067 (−0.0214..+0.0081); +0.0574 (+0.0181..+0.1006)) | 0.6566 (+0.0016 (−0.0063..+0.0089); +0.0382 (+0.0161..+0.0607)) |
| prior:k=2,b=1.55 | 0.7790 (+0.0141 (−0.0049..+0.0360); +0.0520 (+0.0147..+0.0929)) | 0.6666 (+0.0034 (−0.0122..+0.0187); +0.0113 (−0.0128..+0.0383)) | 0.5287 (−0.0084 (−0.0279..+0.0099); +0.0557 (+0.0181..+0.0950)) | 0.6581 (+0.0030 (−0.0071..+0.0137); +0.0397 (+0.0205..+0.0609)) |
| prior:k=2,b=2.25 | 0.7788 (+0.0140 (−0.0057..+0.0341); +0.0519 (+0.0131..+0.0946)) | 0.6660 (+0.0027 (−0.0116..+0.0182); +0.0107 (−0.0125..+0.0358)) | 0.5238 (−0.0133 (−0.0359..+0.0070); +0.0508 (+0.0144..+0.0863)) | 0.6562 (+0.0011 (−0.0097..+0.0119); +0.0378 (+0.0184..+0.0593)) |
| prior:k=5,b=0.225 | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0082..+0.0848)) | 0.6648 (+0.0015 (−0.0030..+0.0065); +0.0095 (−0.0215..+0.0422)) | 0.5376 (+0.0005 (−0.0070..+0.0101); +0.0646 (+0.0223..+0.1090)) | 0.6557 (+0.0007 (−0.0023..+0.0042); +0.0373 (+0.0133..+0.0612)) |
| prior:k=5,b=0.45 | 0.7813 (+0.0164 (+0.0037..+0.0331); +0.0544 (+0.0098..+0.0962)) | 0.6677 (+0.0045 (−0.0100..+0.0197); +0.0125 (−0.0110..+0.0392)) | 0.5357 (−0.0014 (−0.0092..+0.0083); +0.0627 (+0.0221..+0.1058)) | 0.6616 (+0.0065 (−0.0008..+0.0146); +0.0432 (+0.0213..+0.0657)) |
| prior:k=5,b=0.7 | 0.7797 (+0.0148 (−0.0042..+0.0367); +0.0528 (+0.0138..+0.0932)) | 0.6666 (+0.0034 (−0.0124..+0.0186); +0.0114 (−0.0123..+0.0374)) | 0.5342 (−0.0029 (−0.0214..+0.0153); +0.0612 (+0.0266..+0.0999)) | 0.6602 (+0.0051 (−0.0049..+0.0157); +0.0418 (+0.0219..+0.0639)) |
| prior:k=5,b=0.9 | 0.7744 (+0.0095 (−0.0133..+0.0318); +0.0474 (+0.0096..+0.0892)) | 0.6659 (+0.0026 (−0.0122..+0.0178); +0.0106 (−0.0108..+0.0357)) | 0.5331 (−0.0040 (−0.0241..+0.0186); +0.0601 (+0.0254..+0.0968)) | 0.6578 (+0.0027 (−0.0083..+0.0138); +0.0394 (+0.0207..+0.0592)) |
| prior:k=5,b=1.125 | 0.7744 (+0.0095 (−0.0169..+0.0383); +0.0474 (+0.0128..+0.0863)) | 0.6638 (+0.0006 (−0.0156..+0.0167); +0.0086 (−0.0129..+0.0330)) | 0.5315 (−0.0056 (−0.0299..+0.0191); +0.0585 (+0.0232..+0.0947)) | 0.6566 (+0.0015 (−0.0107..+0.0147); +0.0382 (+0.0195..+0.0569)) |
| prior:k=5,b=1.55 | 0.7788 (+0.0140 (−0.0128..+0.0443); +0.0519 (+0.0204..+0.0866)) | 0.6642 (+0.0009 (−0.0145..+0.0172); +0.0089 (−0.0143..+0.0338)) | 0.5314 (−0.0057 (−0.0312..+0.0195); +0.0584 (+0.0267..+0.0918)) | 0.6581 (+0.0031 (−0.0105..+0.0174); +0.0397 (+0.0228..+0.0567)) |
| prior:k=5,b=2.25 | 0.7704 (+0.0055 (−0.0242..+0.0373); +0.0435 (+0.0133..+0.0796)) | 0.6667 (+0.0034 (−0.0171..+0.0228); +0.0114 (−0.0084..+0.0346)) | 0.5189 (−0.0182 (−0.0450..+0.0094); +0.0459 (+0.0154..+0.0779)) | 0.6520 (−0.0031 (−0.0182..+0.0114); +0.0336 (+0.0176..+0.0506)) |
| prior:k=10,b=0.225 | 0.7759 (+0.0111 (+0.0005..+0.0250); +0.0490 (+0.0061..+0.0964)) | 0.6641 (+0.0008 (−0.0118..+0.0131); +0.0088 (−0.0172..+0.0383)) | 0.5328 (−0.0043 (−0.0176..+0.0072); +0.0597 (+0.0208..+0.1007)) | 0.6576 (+0.0025 (−0.0046..+0.0101); +0.0392 (+0.0170..+0.0617)) |
| prior:k=10,b=0.45 | 0.7705 (+0.0056 (−0.0177..+0.0284); +0.0435 (+0.0076..+0.0817)) | 0.6643 (+0.0011 (−0.0140..+0.0160); +0.0091 (−0.0138..+0.0345)) | 0.5366 (−0.0005 (−0.0204..+0.0190); +0.0635 (+0.0287..+0.1023)) | 0.6571 (+0.0021 (−0.0092..+0.0133); +0.0387 (+0.0192..+0.0589)) |
| prior:k=10,b=0.7 | 0.7828 (+0.0180 (−0.0109..+0.0493); +0.0559 (+0.0260..+0.0892)) | 0.6661 (+0.0029 (−0.0142..+0.0181); +0.0109 (−0.0114..+0.0351)) | 0.5201 (−0.0170 (−0.0428..+0.0093); +0.0471 (+0.0144..+0.0814)) | 0.6564 (+0.0013 (−0.0132..+0.0161); +0.0380 (+0.0209..+0.0562)) |
| prior:k=10,b=0.9 | 0.7738 (+0.0089 (−0.0231..+0.0437); +0.0468 (+0.0179..+0.0821)) | 0.6621 (−0.0011 (−0.0206..+0.0168); +0.0068 (−0.0145..+0.0308)) | 0.5231 (−0.0140 (−0.0426..+0.0135); +0.0501 (+0.0206..+0.0851)) | 0.6530 (−0.0021 (−0.0178..+0.0138); +0.0346 (+0.0184..+0.0517)) |
| prior:k=10,b=1.125 | 0.7732 (+0.0083 (−0.0250..+0.0430); +0.0463 (+0.0173..+0.0793)) | 0.6632 (−0.0001 (−0.0229..+0.0199); +0.0079 (−0.0094..+0.0264)) | 0.5219 (−0.0152 (−0.0434..+0.0115); +0.0489 (+0.0209..+0.0830)) | 0.6527 (−0.0023 (−0.0186..+0.0140); +0.0343 (+0.0194..+0.0508)) |
| prior:k=10,b=1.55 | 0.7695 (+0.0047 (−0.0280..+0.0388); +0.0426 (+0.0124..+0.0751)) | 0.6630 (−0.0003 (−0.0242..+0.0239); +0.0077 (−0.0038..+0.0199)) | 0.5153 (−0.0218 (−0.0535..+0.0083); +0.0423 (+0.0182..+0.0700)) | 0.6493 (−0.0058 (−0.0224..+0.0122); +0.0309 (+0.0171..+0.0456)) |
| prior:k=10,b=2.25 | 0.7592 (−0.0057 (−0.0406..+0.0313); +0.0323 (+0.0074..+0.0598)) | 0.6578 (−0.0054 (−0.0315..+0.0193); +0.0026 (−0.0074..+0.0128)) | 0.5040 (−0.0331 (−0.0689..+0.0014); +0.0309 (+0.0098..+0.0535)) | 0.6403 (−0.0147 (−0.0337..+0.0036); +0.0219 (+0.0103..+0.0343)) |
| prior:k=20,b=0.225 | 0.7751 (+0.0102 (−0.0155..+0.0380); +0.0482 (+0.0143..+0.0848)) | 0.6649 (+0.0017 (−0.0141..+0.0174); +0.0097 (−0.0134..+0.0349)) | 0.5342 (−0.0029 (−0.0229..+0.0158); +0.0612 (+0.0255..+0.0986)) | 0.6581 (+0.0030 (−0.0091..+0.0154); +0.0397 (+0.0214..+0.0592)) |
| prior:k=20,b=0.45 | 0.7729 (+0.0080 (−0.0248..+0.0406); +0.0460 (+0.0169..+0.0773)) | 0.6586 (−0.0047 (−0.0259..+0.0164); +0.0033 (−0.0119..+0.0191)) | 0.5160 (−0.0212 (−0.0491..+0.0058); +0.0429 (+0.0127..+0.0746)) | 0.6491 (−0.0059 (−0.0211..+0.0101); +0.0307 (+0.0151..+0.0462)) |
| prior:k=20,b=0.7 | 0.7598 (−0.0051 (−0.0405..+0.0308); +0.0329 (+0.0063..+0.0606)) | 0.6572 (−0.0061 (−0.0306..+0.0168); +0.0019 (−0.0125..+0.0159)) | 0.5014 (−0.0357 (−0.0722..−0.0036); +0.0284 (+0.0046..+0.0553)) | 0.6394 (−0.0156 (−0.0336..+0.0027); +0.0210 (+0.0086..+0.0339)) |
| prior:k=20,b=0.9 | 0.7580 (−0.0068 (−0.0443..+0.0307); +0.0311 (+0.0056..+0.0579)) | 0.6578 (−0.0054 (−0.0322..+0.0204); +0.0025 (−0.0074..+0.0130)) | 0.5003 (−0.0368 (−0.0717..−0.0002); +0.0272 (+0.0071..+0.0484)) | 0.6387 (−0.0164 (−0.0359..+0.0031); +0.0203 (+0.0087..+0.0320)) |
| prior:k=20,b=1.125 | 0.7522 (−0.0126 (−0.0540..+0.0281); +0.0253 (+0.0074..+0.0469)) | 0.6560 (−0.0073 (−0.0332..+0.0172); +0.0007 (−0.0080..+0.0099)) | 0.4988 (−0.0383 (−0.0764..−0.0026); +0.0258 (+0.0071..+0.0467)) | 0.6357 (−0.0194 (−0.0391..+0.0002); +0.0173 (+0.0080..+0.0276)) |
| prior:k=20,b=1.55 | 0.7467 (−0.0181 (−0.0622..+0.0274); +0.0198 (+0.0063..+0.0371)) | 0.6562 (−0.0071 (−0.0360..+0.0185); +0.0009 (−0.0070..+0.0088)) | 0.4996 (−0.0375 (−0.0765..−0.0009); +0.0266 (+0.0074..+0.0483)) | 0.6342 (−0.0209 (−0.0418..−0.0003); +0.0158 (+0.0068..+0.0250)) |
| prior:k=20,b=2.25 | 0.7413 (−0.0236 (−0.0674..+0.0193); +0.0143 (+0.0040..+0.0286)) | 0.6552 (−0.0080 (−0.0380..+0.0183); −0.0000 (−0.0046..+0.0048)) | 0.4864 (−0.0507 (−0.0910..−0.0099); +0.0134 (−0.0018..+0.0327)) | 0.6276 (−0.0274 (−0.0498..−0.0056); +0.0092 (+0.0030..+0.0170)) |
| prior:k=30,b=0.225 | 0.7732 (+0.0083 (−0.0248..+0.0411); +0.0463 (+0.0166..+0.0789)) | 0.6623 (−0.0009 (−0.0208..+0.0178); +0.0071 (−0.0125..+0.0288)) | 0.5223 (−0.0148 (−0.0405..+0.0088); +0.0493 (+0.0175..+0.0848)) | 0.6526 (−0.0025 (−0.0172..+0.0118); +0.0342 (+0.0182..+0.0519)) |
| prior:k=30,b=0.45 | 0.7579 (−0.0070 (−0.0429..+0.0300); +0.0309 (+0.0053..+0.0585)) | 0.6564 (−0.0069 (−0.0353..+0.0163); +0.0011 (−0.0133..+0.0132)) | 0.5005 (−0.0366 (−0.0727..−0.0033); +0.0275 (+0.0039..+0.0510)) | 0.6383 (−0.0168 (−0.0353..+0.0017); +0.0198 (+0.0072..+0.0326)) |
| prior:k=30,b=0.7 | 0.7530 (−0.0118 (−0.0521..+0.0306); +0.0261 (+0.0083..+0.0477)) | 0.6545 (−0.0087 (−0.0376..+0.0176); −0.0007 (−0.0092..+0.0083)) | 0.4984 (−0.0387 (−0.0754..−0.0026); +0.0254 (+0.0081..+0.0451)) | 0.6353 (−0.0198 (−0.0401..+0.0005); +0.0169 (+0.0074..+0.0271)) |
| prior:k=30,b=0.9 | 0.7469 (−0.0180 (−0.0621..+0.0231); +0.0200 (+0.0054..+0.0378)) | 0.6567 (−0.0065 (−0.0368..+0.0212); +0.0014 (−0.0029..+0.0065)) | 0.4948 (−0.0423 (−0.0799..−0.0050); +0.0218 (+0.0046..+0.0405)) | 0.6328 (−0.0223 (−0.0446..−0.0006); +0.0144 (+0.0066..+0.0232)) |
| prior:k=30,b=1.125 | 0.7411 (−0.0237 (−0.0675..+0.0191); +0.0142 (−0.0007..+0.0302)) | 0.6565 (−0.0067 (−0.0393..+0.0213); +0.0013 (−0.0026..+0.0056)) | 0.4846 (−0.0525 (−0.0943..−0.0097); +0.0116 (−0.0002..+0.0267)) | 0.6274 (−0.0277 (−0.0504..−0.0057); +0.0090 (+0.0021..+0.0164)) |
| prior:k=30,b=1.55 | 0.7373 (−0.0275 (−0.0754..+0.0205); +0.0104 (+0.0005..+0.0242)) | 0.6554 (−0.0079 (−0.0411..+0.0213); +0.0001 (−0.0030..+0.0036)) | 0.4806 (−0.0565 (−0.0999..−0.0122); +0.0075 (−0.0018..+0.0198)) | 0.6244 (−0.0306 (−0.0537..−0.0081); +0.0060 (+0.0013..+0.0123)) |
| prior:k=30,b=2.25 | 0.7314 (−0.0335 (−0.0800..+0.0116); +0.0045 (−0.0003..+0.0138)) | 0.6550 (−0.0082 (−0.0449..+0.0215); −0.0002 (−0.0010..+0.0004)) | 0.4715 (−0.0656 (−0.1099..−0.0241); −0.0015 (−0.0044..+0.0006)) | 0.6193 (−0.0358 (−0.0601..−0.0119); +0.0009 (−0.0014..+0.0045)) |
| prior:k=45,b=0.225 | 0.7686 (+0.0037 (−0.0314..+0.0383); +0.0417 (+0.0132..+0.0746)) | 0.6580 (−0.0053 (−0.0303..+0.0185); +0.0027 (−0.0127..+0.0159)) | 0.5054 (−0.0317 (−0.0644..−0.0007); +0.0324 (+0.0053..+0.0596)) | 0.6440 (−0.0111 (−0.0288..+0.0060); +0.0256 (+0.0111..+0.0401)) |
| prior:k=45,b=0.45 | 0.7562 (−0.0087 (−0.0496..+0.0315); +0.0293 (+0.0099..+0.0511)) | 0.6567 (−0.0065 (−0.0343..+0.0221); +0.0015 (−0.0059..+0.0091)) | 0.4965 (−0.0406 (−0.0762..−0.0035); +0.0235 (+0.0056..+0.0449)) | 0.6365 (−0.0186 (−0.0404..+0.0013); +0.0181 (+0.0086..+0.0285)) |
| prior:k=45,b=0.7 | 0.7389 (−0.0259 (−0.0700..+0.0169); +0.0120 (−0.0033..+0.0281)) | 0.6556 (−0.0077 (−0.0413..+0.0218); +0.0003 (−0.0028..+0.0040)) | 0.4842 (−0.0529 (−0.0964..−0.0119); +0.0111 (−0.0001..+0.0259)) | 0.6262 (−0.0288 (−0.0512..−0.0064); +0.0078 (+0.0014..+0.0146)) |
| prior:k=45,b=0.9 | 0.7311 (−0.0338 (−0.0795..+0.0127); +0.0042 (−0.0001..+0.0119)) | 0.6541 (−0.0091 (−0.0409..+0.0218); −0.0011 (−0.0030..+0.0004)) | 0.4743 (−0.0628 (−0.1092..−0.0215); +0.0013 (−0.0030..+0.0073)) | 0.6198 (−0.0352 (−0.0595..−0.0104); +0.0014 (−0.0011..+0.0049)) |
| prior:k=45,b=1.125 | 0.7269 (−0.0379 (−0.0864..+0.0086); +0.0000 (+0.0000..+0.0000)) | 0.6550 (−0.0082 (−0.0402..+0.0232); −0.0002 (−0.0011..+0.0004)) | 0.4724 (−0.0647 (−0.1104..−0.0217); −0.0006 (−0.0026..+0.0007)) | 0.6181 (−0.0369 (−0.0624..−0.0124); −0.0003 (−0.0010..+0.0002)) |
| prior:k=45,b=1.55 | 0.7201 (−0.0447 (−0.0961..+0.0055); −0.0068 (−0.0172..−0.0005)) | 0.6534 (−0.0098 (−0.0439..+0.0219); −0.0018 (−0.0069..+0.0030)) | 0.4623 (−0.0748 (−0.1227..−0.0234); −0.0107 (−0.0235..−0.0006)) | 0.6120 (−0.0431 (−0.0678..−0.0179); −0.0064 (−0.0124..−0.0020)) |
| prior:k=45,b=2.25 | 0.7100 (−0.0548 (−0.1090..−0.0053); −0.0169 (−0.0318..−0.0049)) | 0.6536 (−0.0097 (−0.0440..+0.0222); −0.0017 (−0.0085..+0.0049)) | 0.4598 (−0.0773 (−0.1227..−0.0294); −0.0133 (−0.0267..−0.0024)) | 0.6078 (−0.0473 (−0.0741..−0.0212); −0.0106 (−0.0174..−0.0044)) |
| component:drop-title | 0.6912 (−0.0737 (−0.1236..−0.0246); −0.0358 (−0.0698..−0.0020)) | 0.6570 (−0.0063 (−0.0395..+0.0251); +0.0017 (−0.0218..+0.0261)) | 0.4730 (−0.0641 (−0.1087..−0.0194); +0.0000 (+0.0000..+0.0000)) | 0.6071 (−0.0480 (−0.0734..−0.0232); −0.0114 (−0.0259..+0.0020)) |
| component:drop-content | 0.6943 (−0.0705 (−0.1365..−0.0006); −0.0326 (−0.0959..+0.0249)) | 0.6262 (−0.0370 (−0.0798..+0.0030); −0.0290 (−0.0687..+0.0078)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0185..+0.1095)) | 0.6192 (−0.0358 (−0.0625..−0.0096); +0.0008 (−0.0271..+0.0304)) |
| component:drop-url | 0.7269 (−0.0379 (−0.0891..+0.0088); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0398..+0.0238); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1082..−0.0186); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0617..−0.0119); +0.0000 (+0.0000..+0.0000)) |
| component:drop-coverage-term | 0.7456 (−0.0192 (−0.0656..+0.0257); +0.0187 (+0.0025..+0.0393)) | 0.6533 (−0.0099 (−0.0443..+0.0231); −0.0019 (−0.0121..+0.0058)) | 0.4740 (−0.0631 (−0.1076..−0.0203); +0.0009 (−0.0035..+0.0069)) | 0.6243 (−0.0308 (−0.0537..−0.0075); +0.0059 (−0.0008..+0.0131)) |
| component:drop-weight-term | 0.7212 (−0.0437 (−0.0909..+0.0036); −0.0057 (−0.0298..+0.0194)) | 0.6553 (−0.0080 (−0.0405..+0.0220); +0.0000 (−0.0194..+0.0218)) | 0.4627 (−0.0744 (−0.1242..−0.0273); −0.0103 (−0.0234..−0.0003)) | 0.6131 (−0.0420 (−0.0677..−0.0177); −0.0054 (−0.0165..+0.0070)) |
| component:drop-short-query-neutral | 0.7269 (−0.0379 (−0.0851..+0.0091); +0.0000 (+0.0000..+0.0000)) | 0.6537 (−0.0096 (−0.0427..+0.0204); −0.0016 (−0.0040..+0.0000)) | 0.4730 (−0.0641 (−0.1077..−0.0196); +0.0000 (+0.0000..+0.0000)) | 0.6179 (−0.0372 (−0.0623..−0.0123); −0.0005 (−0.0013..+0.0000)) |
| component:drop-plural | 0.7150 (−0.0498 (−0.0950..−0.0034); −0.0119 (−0.0330..+0.0092)) | 0.6506 (−0.0126 (−0.0465..+0.0194); −0.0046 (−0.0150..+0.0037)) | 0.4760 (−0.0611 (−0.1054..−0.0189); +0.0029 (−0.0047..+0.0109)) | 0.6139 (−0.0412 (−0.0671..−0.0180); −0.0045 (−0.0130..+0.0031)) |
| component:drop-separator | 0.7233 (−0.0415 (−0.0917..+0.0085); −0.0036 (−0.0108..+0.0000)) | 0.6553 (−0.0080 (−0.0435..+0.0233); +0.0000 (+0.0000..+0.0000)) | 0.4700 (−0.0671 (−0.1107..−0.0242); −0.0031 (−0.0092..+0.0000)) | 0.6162 (−0.0389 (−0.0641..−0.0139); −0.0022 (−0.0058..+0.0000)) |
| component:drop-substring | 0.7269 (−0.0379 (−0.0869..+0.0112); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0420..+0.0226); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1078..−0.0195); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0621..−0.0114); +0.0000 (+0.0000..+0.0000)) |
| component:drop-docs-synonym | 0.7269 (−0.0379 (−0.0872..+0.0114); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0419..+0.0224); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1099..−0.0198); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0620..−0.0114); +0.0000 (+0.0000..+0.0000)) |
| component:drop-arabic-fold | 0.7269 (−0.0379 (−0.0862..+0.0103); +0.0000 (+0.0000..+0.0000)) | 0.6553 (−0.0080 (−0.0416..+0.0209); +0.0000 (+0.0000..+0.0000)) | 0.4730 (−0.0641 (−0.1109..−0.0194); +0.0000 (+0.0000..+0.0000)) | 0.6184 (−0.0367 (−0.0614..−0.0124); +0.0000 (+0.0000..+0.0000)) |
| component:drop-stop-words | 0.7294 (−0.0354 (−0.0828..+0.0121); +0.0025 (−0.0142..+0.0191)) | 0.6464 (−0.0168 (−0.0554..+0.0196); −0.0088 (−0.0271..+0.0101)) | 0.4595 (−0.0776 (−0.1247..−0.0321); −0.0135 (−0.0473..+0.0216)) | 0.6118 (−0.0433 (−0.0682..−0.0179); −0.0066 (−0.0205..+0.0065)) |
| component:title-only | 0.6943 (−0.0705 (−0.1369..+0.0006); −0.0326 (−0.0929..+0.0270)) | 0.6262 (−0.0370 (−0.0813..+0.0042); −0.0290 (−0.0709..+0.0074)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0203..+0.1091)) | 0.6192 (−0.0358 (−0.0629..−0.0099); +0.0008 (−0.0293..+0.0288)) |
| component:content-only | 0.6912 (−0.0737 (−0.1209..−0.0226); −0.0358 (−0.0693..−0.0036)) | 0.6570 (−0.0063 (−0.0387..+0.0255); +0.0017 (−0.0209..+0.0239)) | 0.4730 (−0.0641 (−0.1103..−0.0201); +0.0000 (+0.0000..+0.0000)) | 0.6071 (−0.0480 (−0.0743..−0.0229); −0.0114 (−0.0251..+0.0023)) |
| component:url-only | 0.7649 (+0.0000 (+0.0000..+0.0000); +0.0379 (−0.0065..+0.0860)) | 0.6632 (+0.0000 (+0.0000..+0.0000); +0.0080 (−0.0223..+0.0414)) | 0.5371 (+0.0000 (+0.0000..+0.0000); +0.0641 (+0.0196..+0.1086)) | 0.6551 (+0.0000 (+0.0000..+0.0000); +0.0367 (+0.0115..+0.0610)) |

MIRACL development:

| Variant | Arabic nDCG@10 (vs input; vs current) | English nDCG@10 (vs input; vs current) | French nDCG@10 (vs input; vs current) | all nDCG@10 (vs input; vs current) |
| --- | --- | --- | --- | --- |
| input | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0664..+0.0525)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0510..+0.0511)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0427..+0.0691)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0328..+0.0310)) |
| current | 0.6493 (+0.0109 (−0.0514..+0.0696); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0466..+0.0530); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0689..+0.0394); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0332..+0.0334); +0.0000 (+0.0000..+0.0000)) |
| base | 0.6493 (+0.0109 (−0.0514..+0.0736); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0480..+0.0557); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0673..+0.0380); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0326..+0.0318); +0.0000 (+0.0000..+0.0000)) |
| rrf-only | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0713..+0.0534)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0508..+0.0471)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0420..+0.0689)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0337..+0.0307)) |
| lexical-only | 0.6379 (−0.0004 (−0.0696..+0.0683); −0.0114 (−0.0262..+0.0028)) | 0.5689 (−0.0138 (−0.0692..+0.0432); −0.0168 (−0.0357..−0.0008)) | 0.4350 (−0.0324 (−0.0915..+0.0278); −0.0194 (−0.0371..−0.0047)) | 0.5472 (−0.0156 (−0.0513..+0.0206); −0.0159 (−0.0255..−0.0066)) |
| blend:b=0 | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0716..+0.0497)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0534..+0.0491)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0426..+0.0698)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0314..+0.0322)) |
| blend:b=0.045 | 0.6498 (+0.0115 (−0.0107..+0.0381); +0.0006 (−0.0476..+0.0521)) | 0.6017 (+0.0191 (+0.0028..+0.0386); +0.0160 (−0.0331..+0.0618)) | 0.4794 (+0.0119 (+0.0003..+0.0275); +0.0249 (−0.0259..+0.0770)) | 0.5770 (+0.0142 (+0.0035..+0.0258); +0.0138 (−0.0140..+0.0432)) |
| blend:b=0.1125 | 0.6594 (+0.0211 (−0.0111..+0.0561); +0.0102 (−0.0307..+0.0544)) | 0.6038 (+0.0211 (−0.0049..+0.0485); +0.0181 (−0.0219..+0.0625)) | 0.4674 (+0.0000 (−0.0199..+0.0218); +0.0130 (−0.0330..+0.0611)) | 0.5769 (+0.0141 (−0.0013..+0.0300); +0.0138 (−0.0114..+0.0374)) |
| blend:b=0.225 | 0.6457 (+0.0074 (−0.0353..+0.0527); −0.0036 (−0.0315..+0.0243)) | 0.6153 (+0.0326 (+0.0035..+0.0651); +0.0296 (−0.0032..+0.0640)) | 0.4422 (−0.0252 (−0.0683..+0.0162); −0.0123 (−0.0422..+0.0154)) | 0.5677 (+0.0049 (−0.0181..+0.0274); +0.0046 (−0.0123..+0.0228)) |
| blend:b=0.3375 | 0.6426 (+0.0043 (−0.0456..+0.0535); −0.0066 (−0.0303..+0.0160)) | 0.5958 (+0.0131 (−0.0231..+0.0525); +0.0101 (−0.0124..+0.0356)) | 0.4478 (−0.0197 (−0.0646..+0.0278); −0.0067 (−0.0293..+0.0152)) | 0.5620 (−0.0008 (−0.0260..+0.0258); −0.0011 (−0.0147..+0.0123)) |
| blend:b=0.45 | 0.6429 (+0.0046 (−0.0457..+0.0567); −0.0063 (−0.0259..+0.0133)) | 0.5894 (+0.0068 (−0.0384..+0.0508); +0.0038 (−0.0080..+0.0142)) | 0.4484 (−0.0190 (−0.0706..+0.0298); −0.0060 (−0.0259..+0.0121)) | 0.5603 (−0.0025 (−0.0305..+0.0257); −0.0029 (−0.0132..+0.0068)) |
| blend:b=0.5625 | 0.6502 (+0.0119 (−0.0507..+0.0691); +0.0009 (−0.0114..+0.0132)) | 0.5876 (+0.0049 (−0.0427..+0.0523); +0.0019 (−0.0004..+0.0046)) | 0.4527 (−0.0147 (−0.0658..+0.0361); −0.0017 (−0.0158..+0.0128)) | 0.5635 (+0.0007 (−0.0300..+0.0315); +0.0004 (−0.0055..+0.0065)) |
| blend:b=0.7 | 0.6493 (+0.0109 (−0.0501..+0.0729); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0473..+0.0547); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0666..+0.0455); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0315..+0.0323); +0.0000 (+0.0000..+0.0000)) |
| blend:b=0.9 | 0.6486 (+0.0103 (−0.0538..+0.0699); −0.0007 (−0.0036..+0.0020)) | 0.5838 (+0.0011 (−0.0498..+0.0517); −0.0019 (−0.0040..−0.0002)) | 0.4498 (−0.0176 (−0.0693..+0.0351); −0.0046 (−0.0172..+0.0036)) | 0.5607 (−0.0021 (−0.0341..+0.0301); −0.0024 (−0.0064..+0.0007)) |
| blend:b=1.125 | 0.6466 (+0.0082 (−0.0571..+0.0698); −0.0027 (−0.0091..+0.0029)) | 0.5756 (−0.0070 (−0.0613..+0.0464); −0.0100 (−0.0200..−0.0019)) | 0.4495 (−0.0179 (−0.0738..+0.0365); −0.0049 (−0.0181..+0.0044)) | 0.5572 (−0.0056 (−0.0376..+0.0267); −0.0059 (−0.0117..−0.0013)) |
| blend:b=1.55 | 0.6458 (+0.0074 (−0.0572..+0.0721); −0.0035 (−0.0125..+0.0064)) | 0.5750 (−0.0077 (−0.0603..+0.0462); −0.0107 (−0.0226..−0.0009)) | 0.4441 (−0.0234 (−0.0864..+0.0340); −0.0104 (−0.0255..+0.0013)) | 0.5549 (−0.0079 (−0.0409..+0.0249); −0.0082 (−0.0152..−0.0021)) |
| blend:b=2.25 | 0.6405 (+0.0022 (−0.0697..+0.0733); −0.0088 (−0.0227..+0.0037)) | 0.5748 (−0.0079 (−0.0615..+0.0469); −0.0109 (−0.0258..+0.0035)) | 0.4392 (−0.0283 (−0.0903..+0.0320); −0.0153 (−0.0331..−0.0014)) | 0.5515 (−0.0113 (−0.0468..+0.0253); −0.0116 (−0.0200..−0.0037)) |
| blend:b=4.5 | 0.6387 (+0.0004 (−0.0709..+0.0656); −0.0105 (−0.0247..+0.0020)) | 0.5725 (−0.0102 (−0.0633..+0.0468); −0.0132 (−0.0293..+0.0021)) | 0.4347 (−0.0328 (−0.0946..+0.0249); −0.0198 (−0.0382..−0.0042)) | 0.5486 (−0.0142 (−0.0496..+0.0205); −0.0145 (−0.0238..−0.0057)) |
| cap:tau=0.1 | 0.6423 (+0.0039 (+0.0000..+0.0101); −0.0070 (−0.0678..+0.0604)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0520..+0.0463)) | 0.4680 (+0.0006 (+0.0000..+0.0019); +0.0136 (−0.0435..+0.0687)) | 0.5643 (+0.0015 (+0.0001..+0.0037); +0.0012 (−0.0305..+0.0322)) |
| cap:tau=0.15 | 0.6425 (+0.0042 (+0.0002..+0.0105); −0.0067 (−0.0689..+0.0562)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0540..+0.0468)) | 0.4680 (+0.0006 (+0.0000..+0.0019); +0.0136 (−0.0410..+0.0688)) | 0.5644 (+0.0016 (+0.0001..+0.0037); +0.0013 (−0.0295..+0.0338)) |
| cap:tau=0.2 | 0.6664 (+0.0281 (+0.0112..+0.0477); +0.0172 (−0.0372..+0.0757)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0504..+0.0476)) | 0.4630 (−0.0044 (−0.0257..+0.0124); +0.0086 (−0.0421..+0.0570)) | 0.5707 (+0.0079 (−0.0012..+0.0172); +0.0076 (−0.0240..+0.0375)) |
| cap:tau=0.25 | 0.6724 (+0.0341 (+0.0141..+0.0555); +0.0231 (−0.0320..+0.0856)) | 0.5828 (+0.0001 (+0.0000..+0.0003); −0.0029 (−0.0521..+0.0473)) | 0.4727 (+0.0053 (−0.0175..+0.0269); +0.0183 (−0.0307..+0.0679)) | 0.5759 (+0.0131 (+0.0028..+0.0238); +0.0128 (−0.0161..+0.0436)) |
| cap:tau=0.3 | 0.6697 (+0.0314 (+0.0042..+0.0606); +0.0204 (−0.0318..+0.0742)) | 0.5922 (+0.0095 (+0.0001..+0.0228); +0.0065 (−0.0396..+0.0527)) | 0.4884 (+0.0210 (−0.0067..+0.0474); +0.0340 (−0.0154..+0.0816)) | 0.5834 (+0.0206 (+0.0067..+0.0340); +0.0203 (−0.0078..+0.0471)) |
| cap:tau=0.35 | 0.6678 (+0.0295 (−0.0044..+0.0631); +0.0185 (−0.0285..+0.0657)) | 0.5920 (+0.0094 (−0.0094..+0.0293); +0.0064 (−0.0384..+0.0486)) | 0.4880 (+0.0206 (−0.0169..+0.0579); +0.0336 (−0.0031..+0.0722)) | 0.5826 (+0.0198 (+0.0011..+0.0371); +0.0195 (−0.0054..+0.0445)) |
| cap:tau=0.4 | 0.6530 (+0.0147 (−0.0356..+0.0600); +0.0037 (−0.0281..+0.0382)) | 0.5981 (+0.0154 (−0.0147..+0.0439); +0.0124 (−0.0288..+0.0531)) | 0.4849 (+0.0175 (−0.0237..+0.0580); +0.0305 (−0.0026..+0.0613)) | 0.5787 (+0.0159 (−0.0082..+0.0379); +0.0155 (−0.0037..+0.0357)) |
| cap:tau=0.5 | 0.6454 (+0.0071 (−0.0526..+0.0666); −0.0038 (−0.0224..+0.0129)) | 0.6052 (+0.0226 (−0.0167..+0.0601); +0.0196 (−0.0138..+0.0544)) | 0.4703 (+0.0029 (−0.0500..+0.0560); +0.0159 (−0.0001..+0.0329)) | 0.5737 (+0.0109 (−0.0188..+0.0389); +0.0105 (−0.0036..+0.0243)) |
| cap:tau=0.6 | 0.6489 (+0.0106 (−0.0550..+0.0711); −0.0003 (−0.0084..+0.0097)) | 0.5989 (+0.0163 (−0.0333..+0.0655); +0.0133 (−0.0059..+0.0386)) | 0.4641 (−0.0034 (−0.0573..+0.0522); +0.0096 (−0.0007..+0.0240)) | 0.5706 (+0.0078 (−0.0221..+0.0378); +0.0075 (−0.0007..+0.0169)) |
| cap:tau=0.7 | 0.6481 (+0.0098 (−0.0541..+0.0733); −0.0012 (−0.0056..+0.0036)) | 0.5877 (+0.0050 (−0.0473..+0.0588); +0.0020 (−0.0086..+0.0158)) | 0.4562 (−0.0113 (−0.0664..+0.0462); +0.0017 (−0.0023..+0.0068)) | 0.5640 (+0.0012 (−0.0310..+0.0341); +0.0009 (−0.0032..+0.0058)) |
| cap:tau=0.8 | 0.6489 (+0.0106 (−0.0527..+0.0712); −0.0004 (−0.0033..+0.0022)) | 0.5837 (+0.0011 (−0.0485..+0.0520); −0.0020 (−0.0041..−0.0003)) | 0.4492 (−0.0183 (−0.0768..+0.0351); −0.0053 (−0.0174..+0.0033)) | 0.5606 (−0.0022 (−0.0343..+0.0304); −0.0025 (−0.0071..+0.0006)) |
| cap:tau=0.9 | 0.6503 (+0.0120 (−0.0511..+0.0746); +0.0010 (+0.0000..+0.0026)) | 0.5841 (+0.0015 (−0.0488..+0.0507); −0.0015 (−0.0035..−0.0001)) | 0.4479 (−0.0195 (−0.0747..+0.0332); −0.0065 (−0.0176..−0.0005)) | 0.5608 (−0.0020 (−0.0345..+0.0296); −0.0023 (−0.0067..+0.0000)) |
| prior:k=0,b=0.225 | 0.6429 (+0.0046 (−0.0003..+0.0136); −0.0064 (−0.0635..+0.0538)) | 0.5908 (+0.0082 (−0.0002..+0.0206); +0.0052 (−0.0406..+0.0553)) | 0.4717 (+0.0043 (+0.0000..+0.0126); +0.0172 (−0.0381..+0.0701)) | 0.5685 (+0.0057 (+0.0013..+0.0113); +0.0053 (−0.0251..+0.0386)) |
| prior:k=0,b=0.45 | 0.6458 (+0.0075 (−0.0002..+0.0184); −0.0034 (−0.0596..+0.0568)) | 0.5912 (+0.0085 (+0.0001..+0.0210); +0.0055 (−0.0398..+0.0531)) | 0.4742 (+0.0068 (−0.0002..+0.0177); +0.0198 (−0.0328..+0.0767)) | 0.5704 (+0.0076 (+0.0025..+0.0140); +0.0073 (−0.0221..+0.0397)) |
| prior:k=0,b=0.7 | 0.6457 (+0.0073 (−0.0004..+0.0183); −0.0036 (−0.0611..+0.0566)) | 0.5897 (+0.0070 (−0.0029..+0.0207); +0.0040 (−0.0437..+0.0520)) | 0.4728 (+0.0054 (−0.0023..+0.0168); +0.0184 (−0.0340..+0.0726)) | 0.5694 (+0.0066 (+0.0011..+0.0131); +0.0063 (−0.0224..+0.0390)) |
| prior:k=0,b=0.9 | 0.6547 (+0.0163 (+0.0017..+0.0341); +0.0054 (−0.0484..+0.0635)) | 0.5920 (+0.0093 (−0.0016..+0.0236); +0.0063 (−0.0383..+0.0526)) | 0.4733 (+0.0059 (−0.0021..+0.0173); +0.0189 (−0.0343..+0.0696)) | 0.5733 (+0.0105 (+0.0034..+0.0182); +0.0102 (−0.0194..+0.0400)) |
| prior:k=0,b=1.125 | 0.6547 (+0.0163 (+0.0013..+0.0344); +0.0054 (−0.0504..+0.0651)) | 0.5938 (+0.0111 (−0.0003..+0.0249); +0.0081 (−0.0386..+0.0549)) | 0.4739 (+0.0064 (−0.0016..+0.0170); +0.0194 (−0.0341..+0.0699)) | 0.5741 (+0.0113 (+0.0039..+0.0194); +0.0110 (−0.0177..+0.0405)) |
| prior:k=0,b=1.55 | 0.6576 (+0.0193 (+0.0040..+0.0377); +0.0083 (−0.0464..+0.0644)) | 0.5938 (+0.0111 (−0.0001..+0.0261); +0.0081 (−0.0370..+0.0561)) | 0.4738 (+0.0064 (−0.0023..+0.0181); +0.0194 (−0.0305..+0.0724)) | 0.5751 (+0.0123 (+0.0049..+0.0211); +0.0119 (−0.0158..+0.0434)) |
| prior:k=0,b=2.25 | 0.6568 (+0.0185 (+0.0023..+0.0374); +0.0076 (−0.0442..+0.0655)) | 0.5905 (+0.0079 (−0.0077..+0.0248); +0.0049 (−0.0392..+0.0502)) | 0.4743 (+0.0069 (−0.0016..+0.0186); +0.0199 (−0.0303..+0.0725)) | 0.5739 (+0.0111 (+0.0029..+0.0198); +0.0108 (−0.0184..+0.0403)) |
| prior:k=2,b=0.225 | 0.6426 (+0.0043 (−0.0007..+0.0132); −0.0067 (−0.0642..+0.0570)) | 0.5909 (+0.0082 (−0.0001..+0.0207); +0.0052 (−0.0406..+0.0533)) | 0.4719 (+0.0045 (+0.0000..+0.0132); +0.0175 (−0.0365..+0.0724)) | 0.5685 (+0.0057 (+0.0012..+0.0114); +0.0053 (−0.0255..+0.0369)) |
| prior:k=2,b=0.45 | 0.6452 (+0.0069 (−0.0011..+0.0187); −0.0041 (−0.0616..+0.0551)) | 0.5897 (+0.0070 (−0.0030..+0.0198); +0.0040 (−0.0431..+0.0522)) | 0.4736 (+0.0062 (−0.0017..+0.0175); +0.0192 (−0.0345..+0.0726)) | 0.5695 (+0.0067 (+0.0010..+0.0131); +0.0064 (−0.0238..+0.0369)) |
| prior:k=2,b=0.7 | 0.6558 (+0.0175 (+0.0013..+0.0357); +0.0066 (−0.0467..+0.0605)) | 0.5928 (+0.0102 (−0.0009..+0.0246); +0.0072 (−0.0399..+0.0552)) | 0.4739 (+0.0064 (−0.0020..+0.0178); +0.0194 (−0.0338..+0.0719)) | 0.5742 (+0.0114 (+0.0041..+0.0202); +0.0110 (−0.0191..+0.0405)) |
| prior:k=2,b=0.9 | 0.6594 (+0.0211 (+0.0043..+0.0414); +0.0102 (−0.0416..+0.0676)) | 0.5956 (+0.0129 (+0.0007..+0.0284); +0.0099 (−0.0353..+0.0569)) | 0.4745 (+0.0070 (−0.0013..+0.0180); +0.0200 (−0.0329..+0.0725)) | 0.5765 (+0.0137 (+0.0060..+0.0225); +0.0134 (−0.0147..+0.0413)) |
| prior:k=2,b=1.125 | 0.6596 (+0.0213 (+0.0034..+0.0417); +0.0103 (−0.0411..+0.0678)) | 0.5963 (+0.0136 (+0.0012..+0.0287); +0.0106 (−0.0346..+0.0589)) | 0.4725 (+0.0050 (−0.0051..+0.0173); +0.0180 (−0.0322..+0.0711)) | 0.5761 (+0.0133 (+0.0053..+0.0225); +0.0130 (−0.0141..+0.0433)) |
| prior:k=2,b=1.55 | 0.6607 (+0.0224 (+0.0028..+0.0432); +0.0114 (−0.0401..+0.0655)) | 0.5930 (+0.0104 (−0.0058..+0.0288); +0.0074 (−0.0384..+0.0548)) | 0.4721 (+0.0047 (−0.0057..+0.0173); +0.0177 (−0.0316..+0.0676)) | 0.5753 (+0.0125 (+0.0031..+0.0221); +0.0122 (−0.0163..+0.0402)) |
| prior:k=2,b=2.25 | 0.6711 (+0.0328 (+0.0104..+0.0565); +0.0218 (−0.0243..+0.0782)) | 0.6019 (+0.0193 (−0.0012..+0.0418); +0.0162 (−0.0274..+0.0622)) | 0.4715 (+0.0041 (−0.0123..+0.0204); +0.0171 (−0.0316..+0.0676)) | 0.5815 (+0.0187 (+0.0068..+0.0310); +0.0184 (−0.0092..+0.0466)) |
| prior:k=5,b=0.225 | 0.6457 (+0.0073 (−0.0003..+0.0178); −0.0036 (−0.0581..+0.0540)) | 0.5907 (+0.0081 (−0.0009..+0.0211); +0.0050 (−0.0432..+0.0516)) | 0.4741 (+0.0067 (−0.0012..+0.0183); +0.0197 (−0.0323..+0.0722)) | 0.5702 (+0.0074 (+0.0019..+0.0140); +0.0070 (−0.0233..+0.0368)) |
| prior:k=5,b=0.45 | 0.6559 (+0.0176 (+0.0001..+0.0378); +0.0066 (−0.0429..+0.0633)) | 0.5942 (+0.0115 (−0.0003..+0.0268); +0.0085 (−0.0354..+0.0560)) | 0.4738 (+0.0063 (−0.0018..+0.0178); +0.0193 (−0.0335..+0.0693)) | 0.5746 (+0.0118 (+0.0043..+0.0206); +0.0115 (−0.0187..+0.0407)) |
| prior:k=5,b=0.7 | 0.6647 (+0.0264 (−0.0020..+0.0551); +0.0154 (−0.0310..+0.0659)) | 0.6055 (+0.0228 (+0.0051..+0.0447); +0.0198 (−0.0260..+0.0665)) | 0.4786 (+0.0112 (−0.0023..+0.0274); +0.0242 (−0.0272..+0.0733)) | 0.5829 (+0.0201 (+0.0075..+0.0334); +0.0198 (−0.0078..+0.0481)) |
| prior:k=5,b=0.9 | 0.6634 (+0.0251 (−0.0050..+0.0571); +0.0141 (−0.0316..+0.0574)) | 0.6002 (+0.0176 (−0.0031..+0.0409); +0.0145 (−0.0294..+0.0607)) | 0.4742 (+0.0067 (−0.0090..+0.0246); +0.0197 (−0.0254..+0.0659)) | 0.5793 (+0.0165 (+0.0028..+0.0318); +0.0161 (−0.0105..+0.0408)) |
| prior:k=5,b=1.125 | 0.6682 (+0.0299 (−0.0028..+0.0632); +0.0190 (−0.0221..+0.0654)) | 0.6040 (+0.0213 (−0.0003..+0.0461); +0.0183 (−0.0263..+0.0624)) | 0.4741 (+0.0067 (−0.0099..+0.0260); +0.0197 (−0.0261..+0.0654)) | 0.5821 (+0.0193 (+0.0054..+0.0340); +0.0190 (−0.0057..+0.0448)) |
| prior:k=5,b=1.55 | 0.6687 (+0.0304 (+0.0002..+0.0634); +0.0195 (−0.0207..+0.0642)) | 0.6068 (+0.0242 (−0.0012..+0.0513); +0.0212 (−0.0161..+0.0629)) | 0.4681 (+0.0007 (−0.0244..+0.0230); +0.0137 (−0.0312..+0.0598)) | 0.5812 (+0.0184 (+0.0028..+0.0343); +0.0181 (−0.0054..+0.0417)) |
| prior:k=5,b=2.25 | 0.6709 (+0.0326 (−0.0011..+0.0654); +0.0216 (−0.0179..+0.0669)) | 0.6120 (+0.0293 (+0.0041..+0.0587); +0.0263 (−0.0109..+0.0647)) | 0.4680 (+0.0005 (−0.0252..+0.0263); +0.0135 (−0.0304..+0.0572)) | 0.5836 (+0.0208 (+0.0038..+0.0382); +0.0205 (−0.0021..+0.0442)) |
| prior:k=10,b=0.225 | 0.6533 (+0.0150 (+0.0011..+0.0327); +0.0041 (−0.0502..+0.0592)) | 0.5920 (+0.0094 (−0.0012..+0.0231); +0.0063 (−0.0395..+0.0554)) | 0.4740 (+0.0066 (−0.0012..+0.0176); +0.0196 (−0.0323..+0.0715)) | 0.5731 (+0.0103 (+0.0036..+0.0179); +0.0100 (−0.0182..+0.0415)) |
| prior:k=10,b=0.45 | 0.6619 (+0.0236 (−0.0066..+0.0562); +0.0126 (−0.0313..+0.0618)) | 0.6030 (+0.0204 (+0.0006..+0.0442); +0.0173 (−0.0258..+0.0587)) | 0.4744 (+0.0069 (−0.0094..+0.0245); +0.0199 (−0.0254..+0.0675)) | 0.5798 (+0.0170 (+0.0030..+0.0321); +0.0166 (−0.0093..+0.0425)) |
| prior:k=10,b=0.7 | 0.6697 (+0.0314 (+0.0006..+0.0665); +0.0204 (−0.0200..+0.0681)) | 0.6057 (+0.0230 (−0.0030..+0.0520); +0.0200 (−0.0196..+0.0622)) | 0.4688 (+0.0013 (−0.0189..+0.0208); +0.0143 (−0.0338..+0.0614)) | 0.5814 (+0.0186 (+0.0028..+0.0347); +0.0183 (−0.0084..+0.0445)) |
| prior:k=10,b=0.9 | 0.6698 (+0.0314 (−0.0014..+0.0661); +0.0205 (−0.0202..+0.0648)) | 0.6141 (+0.0314 (+0.0036..+0.0617); +0.0284 (−0.0065..+0.0667)) | 0.4653 (−0.0021 (−0.0280..+0.0215); +0.0109 (−0.0332..+0.0544)) | 0.5831 (+0.0203 (+0.0037..+0.0363); +0.0199 (−0.0034..+0.0442)) |
| prior:k=10,b=1.125 | 0.6676 (+0.0293 (−0.0037..+0.0634); +0.0183 (−0.0215..+0.0613)) | 0.6168 (+0.0341 (+0.0064..+0.0657); +0.0311 (−0.0050..+0.0701)) | 0.4670 (−0.0004 (−0.0262..+0.0237); +0.0126 (−0.0311..+0.0562)) | 0.5838 (+0.0210 (+0.0040..+0.0382); +0.0207 (−0.0016..+0.0436)) |
| prior:k=10,b=1.55 | 0.6657 (+0.0274 (−0.0093..+0.0641); +0.0164 (−0.0184..+0.0553)) | 0.6158 (+0.0331 (+0.0044..+0.0624); +0.0301 (−0.0050..+0.0699)) | 0.4619 (−0.0055 (−0.0370..+0.0261); +0.0075 (−0.0327..+0.0479)) | 0.5811 (+0.0183 (+0.0003..+0.0379); +0.0180 (−0.0036..+0.0390)) |
| prior:k=10,b=2.25 | 0.6630 (+0.0247 (−0.0117..+0.0629); +0.0137 (−0.0209..+0.0510)) | 0.6163 (+0.0337 (+0.0052..+0.0655); +0.0307 (−0.0040..+0.0682)) | 0.4668 (−0.0006 (−0.0386..+0.0318); +0.0124 (−0.0231..+0.0479)) | 0.5820 (+0.0192 (−0.0005..+0.0398); +0.0189 (−0.0013..+0.0404)) |
| prior:k=20,b=0.225 | 0.6607 (+0.0224 (−0.0089..+0.0518); +0.0114 (−0.0318..+0.0604)) | 0.6053 (+0.0226 (+0.0020..+0.0472); +0.0196 (−0.0217..+0.0632)) | 0.4748 (+0.0074 (−0.0098..+0.0257); +0.0204 (−0.0275..+0.0681)) | 0.5803 (+0.0175 (+0.0031..+0.0319); +0.0171 (−0.0087..+0.0434)) |
| prior:k=20,b=0.45 | 0.6638 (+0.0255 (−0.0093..+0.0624); +0.0145 (−0.0242..+0.0543)) | 0.6087 (+0.0260 (−0.0011..+0.0572); +0.0230 (−0.0150..+0.0627)) | 0.4625 (−0.0049 (−0.0304..+0.0201); +0.0080 (−0.0383..+0.0504)) | 0.5783 (+0.0155 (−0.0011..+0.0325); +0.0152 (−0.0073..+0.0383)) |
| prior:k=20,b=0.7 | 0.6595 (+0.0212 (−0.0148..+0.0602); +0.0103 (−0.0250..+0.0477)) | 0.6185 (+0.0359 (+0.0076..+0.0681); +0.0329 (+0.0010..+0.0713)) | 0.4608 (−0.0066 (−0.0398..+0.0232); +0.0064 (−0.0344..+0.0450)) | 0.5796 (+0.0168 (−0.0022..+0.0362); +0.0165 (−0.0037..+0.0372)) |
| prior:k=20,b=0.9 | 0.6488 (+0.0104 (−0.0345..+0.0536); −0.0005 (−0.0290..+0.0266)) | 0.6197 (+0.0370 (+0.0058..+0.0699); +0.0340 (+0.0013..+0.0698)) | 0.4601 (−0.0073 (−0.0494..+0.0331); +0.0057 (−0.0235..+0.0351)) | 0.5762 (+0.0134 (−0.0093..+0.0350); +0.0131 (−0.0043..+0.0303)) |
| prior:k=20,b=1.125 | 0.6457 (+0.0074 (−0.0393..+0.0530); −0.0035 (−0.0283..+0.0224)) | 0.6193 (+0.0366 (+0.0078..+0.0684); +0.0336 (+0.0001..+0.0688)) | 0.4533 (−0.0141 (−0.0598..+0.0298); −0.0011 (−0.0266..+0.0236)) | 0.5728 (+0.0100 (−0.0152..+0.0352); +0.0096 (−0.0060..+0.0267)) |
| prior:k=20,b=1.55 | 0.6430 (+0.0047 (−0.0462..+0.0539); −0.0063 (−0.0299..+0.0162)) | 0.6153 (+0.0326 (−0.0021..+0.0728); +0.0296 (+0.0039..+0.0617)) | 0.4500 (−0.0174 (−0.0662..+0.0294); −0.0044 (−0.0270..+0.0173)) | 0.5694 (+0.0066 (−0.0188..+0.0322); +0.0063 (−0.0071..+0.0209)) |
| prior:k=20,b=2.25 | 0.6520 (+0.0137 (−0.0357..+0.0635); +0.0028 (−0.0173..+0.0214)) | 0.6075 (+0.0248 (−0.0163..+0.0665); +0.0218 (−0.0010..+0.0489)) | 0.4531 (−0.0143 (−0.0655..+0.0345); −0.0014 (−0.0206..+0.0165)) | 0.5708 (+0.0080 (−0.0200..+0.0355); +0.0077 (−0.0040..+0.0204)) |
| prior:k=30,b=0.225 | 0.6648 (+0.0265 (−0.0052..+0.0608); +0.0155 (−0.0289..+0.0640)) | 0.6098 (+0.0271 (−0.0007..+0.0565); +0.0241 (−0.0141..+0.0639)) | 0.4673 (−0.0001 (−0.0201..+0.0197); +0.0129 (−0.0321..+0.0618)) | 0.5806 (+0.0178 (+0.0024..+0.0341); +0.0175 (−0.0074..+0.0427)) |
| prior:k=30,b=0.45 | 0.6453 (+0.0070 (−0.0366..+0.0473); −0.0040 (−0.0346..+0.0266)) | 0.6177 (+0.0351 (+0.0065..+0.0674); +0.0321 (−0.0027..+0.0662)) | 0.4526 (−0.0148 (−0.0548..+0.0233); −0.0018 (−0.0334..+0.0289)) | 0.5719 (+0.0091 (−0.0123..+0.0312); +0.0088 (−0.0093..+0.0272)) |
| prior:k=30,b=0.7 | 0.6463 (+0.0080 (−0.0420..+0.0541); −0.0029 (−0.0286..+0.0223)) | 0.6152 (+0.0326 (+0.0002..+0.0697); +0.0295 (−0.0024..+0.0639)) | 0.4538 (−0.0136 (−0.0575..+0.0292); −0.0006 (−0.0248..+0.0220)) | 0.5718 (+0.0090 (−0.0150..+0.0343); +0.0087 (−0.0067..+0.0257)) |
| prior:k=30,b=0.9 | 0.6426 (+0.0043 (−0.0475..+0.0534); −0.0067 (−0.0301..+0.0170)) | 0.6050 (+0.0223 (−0.0126..+0.0588); +0.0193 (−0.0028..+0.0435)) | 0.4477 (−0.0198 (−0.0663..+0.0258); −0.0068 (−0.0290..+0.0143)) | 0.5651 (+0.0023 (−0.0240..+0.0287); +0.0020 (−0.0111..+0.0157)) |
| prior:k=30,b=1.125 | 0.6500 (+0.0117 (−0.0428..+0.0628); +0.0007 (−0.0176..+0.0195)) | 0.5976 (+0.0149 (−0.0280..+0.0582); +0.0119 (−0.0060..+0.0338)) | 0.4535 (−0.0140 (−0.0669..+0.0348); −0.0010 (−0.0174..+0.0152)) | 0.5670 (+0.0042 (−0.0230..+0.0306); +0.0039 (−0.0062..+0.0147)) |
| prior:k=30,b=1.55 | 0.6498 (+0.0115 (−0.0456..+0.0678); +0.0005 (−0.0114..+0.0134)) | 0.5949 (+0.0122 (−0.0337..+0.0581); +0.0092 (+0.0013..+0.0200)) | 0.4600 (−0.0075 (−0.0604..+0.0461); +0.0055 (−0.0069..+0.0176)) | 0.5682 (+0.0054 (−0.0260..+0.0370); +0.0051 (−0.0017..+0.0119)) |
| prior:k=30,b=2.25 | 0.6498 (+0.0115 (−0.0517..+0.0697); +0.0005 (−0.0017..+0.0034)) | 0.5874 (+0.0047 (−0.0418..+0.0547); +0.0017 (−0.0004..+0.0042)) | 0.4573 (−0.0101 (−0.0640..+0.0426); +0.0029 (+0.0003..+0.0061)) | 0.5648 (+0.0020 (−0.0312..+0.0338); +0.0017 (+0.0003..+0.0034)) |
| prior:k=45,b=0.225 | 0.6619 (+0.0236 (−0.0138..+0.0602); +0.0126 (−0.0262..+0.0510)) | 0.6141 (+0.0315 (+0.0033..+0.0639); +0.0285 (−0.0071..+0.0676)) | 0.4605 (−0.0070 (−0.0344..+0.0220); +0.0060 (−0.0337..+0.0463)) | 0.5788 (+0.0160 (−0.0036..+0.0348); +0.0157 (−0.0063..+0.0362)) |
| prior:k=45,b=0.45 | 0.6418 (+0.0035 (−0.0455..+0.0484); −0.0074 (−0.0309..+0.0170)) | 0.6025 (+0.0198 (−0.0151..+0.0576); +0.0168 (−0.0076..+0.0453)) | 0.4505 (−0.0169 (−0.0623..+0.0280); −0.0039 (−0.0265..+0.0180)) | 0.5649 (+0.0021 (−0.0237..+0.0269); +0.0018 (−0.0125..+0.0154)) |
| prior:k=45,b=0.7 | 0.6516 (+0.0133 (−0.0417..+0.0665); +0.0024 (−0.0126..+0.0186)) | 0.5880 (+0.0054 (−0.0393..+0.0527); +0.0023 (−0.0094..+0.0127)) | 0.4562 (−0.0112 (−0.0624..+0.0382); +0.0018 (−0.0148..+0.0163)) | 0.5653 (+0.0025 (−0.0277..+0.0304); +0.0022 (−0.0054..+0.0102)) |
| prior:k=45,b=0.9 | 0.6543 (+0.0160 (−0.0428..+0.0763); +0.0050 (−0.0015..+0.0151)) | 0.5876 (+0.0049 (−0.0450..+0.0530); +0.0019 (−0.0004..+0.0043)) | 0.4610 (−0.0064 (−0.0626..+0.0470); +0.0066 (+0.0005..+0.0163)) | 0.5676 (+0.0048 (−0.0260..+0.0371); +0.0045 (+0.0009..+0.0091)) |
| prior:k=45,b=1.125 | 0.6493 (+0.0109 (−0.0529..+0.0724); +0.0000 (+0.0000..+0.0000)) | 0.5867 (+0.0040 (−0.0471..+0.0538); +0.0010 (−0.0003..+0.0027)) | 0.4549 (−0.0126 (−0.0708..+0.0432); +0.0004 (−0.0005..+0.0018)) | 0.5636 (+0.0008 (−0.0293..+0.0322); +0.0005 (−0.0001..+0.0012)) |
| prior:k=45,b=1.55 | 0.6480 (+0.0097 (−0.0546..+0.0699); −0.0013 (−0.0044..+0.0015)) | 0.5839 (+0.0013 (−0.0485..+0.0521); −0.0018 (−0.0039..−0.0002)) | 0.4493 (−0.0181 (−0.0757..+0.0356); −0.0051 (−0.0181..+0.0033)) | 0.5604 (−0.0024 (−0.0356..+0.0293); −0.0027 (−0.0071..+0.0005)) |
| prior:k=45,b=2.25 | 0.6482 (+0.0099 (−0.0526..+0.0723); −0.0010 (−0.0085..+0.0081)) | 0.5771 (−0.0056 (−0.0587..+0.0489); −0.0086 (−0.0181..−0.0017)) | 0.4501 (−0.0173 (−0.0725..+0.0384); −0.0043 (−0.0168..+0.0046)) | 0.5585 (−0.0043 (−0.0360..+0.0290); −0.0046 (−0.0105..+0.0005)) |
| component:drop-title | 0.6493 (+0.0109 (−0.0503..+0.0666); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0474..+0.0536); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0672..+0.0396); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0317..+0.0334); +0.0000 (+0.0000..+0.0000)) |
| component:drop-content | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0719..+0.0482)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0527..+0.0501)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0423..+0.0649)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0325..+0.0349)) |
| component:drop-url | 0.6493 (+0.0109 (−0.0497..+0.0703); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0456..+0.0544); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0649..+0.0411); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0328..+0.0332); +0.0000 (+0.0000..+0.0000)) |
| component:drop-coverage-term | 0.6497 (+0.0114 (−0.0510..+0.0669); +0.0005 (−0.0118..+0.0119)) | 0.5871 (+0.0045 (−0.0419..+0.0516); +0.0014 (−0.0005..+0.0036)) | 0.4603 (−0.0071 (−0.0606..+0.0441); +0.0059 (+0.0001..+0.0152)) | 0.5657 (+0.0029 (−0.0289..+0.0348); +0.0026 (−0.0022..+0.0080)) |
| component:drop-weight-term | 0.6480 (+0.0097 (−0.0517..+0.0699); −0.0013 (−0.0044..+0.0017)) | 0.5837 (+0.0011 (−0.0492..+0.0495); −0.0020 (−0.0042..−0.0003)) | 0.4498 (−0.0176 (−0.0719..+0.0377); −0.0046 (−0.0174..+0.0038)) | 0.5605 (−0.0023 (−0.0334..+0.0299); −0.0026 (−0.0075..+0.0006)) |
| component:drop-short-query-neutral | 0.6493 (+0.0109 (−0.0530..+0.0720); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0466..+0.0565); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0683..+0.0431); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0315..+0.0310); +0.0000 (+0.0000..+0.0000)) |
| component:drop-plural | 0.6493 (+0.0109 (−0.0488..+0.0749); +0.0000 (+0.0000..+0.0000)) | 0.6161 (+0.0335 (−0.0211..+0.0854); +0.0304 (+0.0105..+0.0527)) | 0.4654 (−0.0021 (−0.0552..+0.0500); +0.0109 (−0.0122..+0.0361)) | 0.5769 (+0.0141 (−0.0156..+0.0475); +0.0138 (+0.0031..+0.0254)) |
| component:drop-separator | 0.6493 (+0.0109 (−0.0497..+0.0717); +0.0000 (+0.0000..+0.0000)) | 0.5871 (+0.0044 (−0.0447..+0.0548); +0.0014 (+0.0000..+0.0042)) | 0.4544 (−0.0130 (−0.0682..+0.0422); +0.0000 (+0.0000..+0.0000)) | 0.5636 (+0.0008 (−0.0318..+0.0339); +0.0005 (+0.0000..+0.0014)) |
| component:drop-substring | 0.6694 (+0.0311 (−0.0251..+0.0887); +0.0202 (−0.0061..+0.0473)) | 0.5857 (+0.0030 (−0.0464..+0.0539); +0.0000 (+0.0000..+0.0000)) | 0.4593 (−0.0081 (−0.0617..+0.0498); +0.0049 (−0.0025..+0.0163)) | 0.5715 (+0.0087 (−0.0210..+0.0396); +0.0084 (−0.0008..+0.0177)) |
| component:drop-docs-synonym | 0.6493 (+0.0109 (−0.0525..+0.0746); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0480..+0.0513); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0692..+0.0425); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0308..+0.0328); +0.0000 (+0.0000..+0.0000)) |
| component:drop-arabic-fold | 0.6400 (+0.0017 (−0.0714..+0.0683); −0.0093 (−0.0382..+0.0184)) | 0.5857 (+0.0030 (−0.0466..+0.0543); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0678..+0.0408); +0.0000 (+0.0000..+0.0000)) | 0.5600 (−0.0028 (−0.0391..+0.0301); −0.0031 (−0.0122..+0.0060)) |
| component:drop-stop-words | 0.6385 (+0.0002 (−0.0581..+0.0559); −0.0107 (−0.0283..+0.0062)) | 0.5879 (+0.0052 (−0.0435..+0.0534); +0.0022 (−0.0218..+0.0261)) | 0.4746 (+0.0072 (−0.0473..+0.0599); +0.0202 (+0.0065..+0.0377)) | 0.5670 (+0.0042 (−0.0268..+0.0339); +0.0039 (−0.0073..+0.0157)) |
| component:title-only | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0706..+0.0506)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0520..+0.0501)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0378..+0.0680)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0334..+0.0316)) |
| component:content-only | 0.6493 (+0.0109 (−0.0541..+0.0725); +0.0000 (+0.0000..+0.0000)) | 0.5857 (+0.0030 (−0.0482..+0.0519); +0.0000 (+0.0000..+0.0000)) | 0.4544 (−0.0130 (−0.0690..+0.0435); +0.0000 (+0.0000..+0.0000)) | 0.5631 (+0.0003 (−0.0314..+0.0332); +0.0000 (+0.0000..+0.0000)) |
| component:url-only | 0.6383 (+0.0000 (+0.0000..+0.0000); −0.0109 (−0.0708..+0.0496)) | 0.5827 (+0.0000 (+0.0000..+0.0000); −0.0030 (−0.0514..+0.0500)) | 0.4674 (+0.0000 (+0.0000..+0.0000); +0.0130 (−0.0403..+0.0696)) | 0.5628 (+0.0000 (+0.0000..+0.0000); −0.0003 (−0.0332..+0.0332)) |
