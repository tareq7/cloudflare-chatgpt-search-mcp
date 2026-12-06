# Offline benchmarks: method and thresholds

These benchmarks score the MCP's own steps on labeled public data. They never call a search, reading or reranking provider, so they cost nothing to run and are safe in CI.

| Benchmark | Code under test | Data | Splits |
| --- | --- | --- | --- |
| Source choice (`scripts/benchmarks/source-choice.mjs`) | which three sources `searchAndVerify` reads first | 60 hand-labeled candidate lists (`source-choice-fixtures.json`) | one set (see limitations) |
| BEIR ranking (`beir-ranking.mjs`) | `mergeEvidence` reordering of 16 fixed candidates | BEIR SciFact, NFCorpus, FiQA test queries with BM25 candidates (`beir.py`) | development 80 per dataset; holdout the next 80 |
| SciFact passages (`passages.mjs`) | `verifyPassages` passage selection and quote matching | SciFact claims with annotated evidence sentences (`scifact_passages.py`) | development: validation claims (209 pairs, 188 claims); holdout: train claims (564 pairs) |
| MIRACL ranking (`miracl-ranking.mjs`) | `mergeEvidence` on dataset-provided candidates, Arabic, English, French | MTEB MIRACLReranking | development, holdout, fresh |
| Ranking ablation (`ranking-ablation.mjs`) | each signal of the `mergeEvidence` order, blend/cap/prior grids, deduplication and recorded Jina rankings | the BEIR and MIRACL samples above | development via `ablate`; holdout and fresh only via `confirm` |

The ranking ablation, its pre-registered decision rule and its results are in [ranking-ablation.md](ranking-ablation.md).

## No paid API use

- Evaluators run inside `withoutNetwork` (`scripts/lib/paired-stats.mjs`): any `fetch` during scoring throws, so an accidental provider call fails the run instead of spending credits. Search and reading are stubs or injected page text.
- The Python samplers only download dataset files from Hugging Face at a pinned revision. Each file is checked against a SHA-256 in the script, written to its own exclusively created temporary file, and renamed into the cache only after the check (`pinned_fetch.py`).
- The workflows that run them (`ci.yml`, `benchmarks.yml`, `miracl.yml`) use no secrets and no provider keys; `tests/benchmark-tier1.test.mjs` checks that `benchmarks.yml` references no secrets.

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

So in source choice a single case that gets worse fails the check. That is deliberate for a small hand-labeled set: each flip should be looked at. For BEIR per dataset, one query rarely fails alone unless it drops by more than about 0.8 nDCG; several queries dropping with none improving fail through the statistical clause, and losses spread across datasets fail through the combined group.

Many metrics are checked (for BEIR: 4 groups, 3 metrics, 2 splits), so a change that is harmless in general can still fail on one of them. A failure is a review trigger, not proof of harm.

## Updating a baseline

A change that is meant to move a metric writes a new baseline with `--write-baseline` in the same pull request, and the description states the before and after numbers. `--check` and `--write-baseline` cannot be combined. A changed sample (new dataset revision, different sampling) fails the comparison with "sample changed" until a baseline is written for it.

## Holdouts

Development splits are for analysing and improving the code. Holdout splits confirm a finished change once: do not tune against them. The BEIR and SciFact holdouts have their own baselines and run in `benchmarks.yml`; a holdout regression is reported like any other.

## Limitations

- Source-choice cases were written by the author of the selection heuristic. They are a regression test, not an accuracy estimate.
- BEIR candidates come from BM25 without stemming, a lexical ranker. Adding lexical overlap on top of it gains little, and real provider candidates differ, so BEIR results do not predict live search quality.
- SciFact pages are built from abstracts, not real HTML or PDF extraction, and distractor abstracts may contain relevant text that counts as a miss.
- A passage hit means the passages contain an annotated evidence sentence in full; a sentence cut at a passage boundary is a miss.
