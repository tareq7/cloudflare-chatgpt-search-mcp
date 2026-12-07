# Passage selection in verify_passages: failure analysis and experiments

At 48926db, `selectPassages` (src/research/passages.js) scored fixed 900-character windows every 600 characters by the number of distinct query terms they contain, kept windows with at least `minimum_matching_terms = min(q, max(2, ceil(0.4 q)))` matches, and returned up to 3 non-overlapping windows. This document records why it missed evidence on the SciFact development split, the candidate changes and the rule for choosing among them (both fixed before any candidate was evaluated), and the results.

Benchmark method, hit definition and regression rule: [benchmarks.md](benchmarks.md). A hit means the passages contain a whole annotated evidence sentence. SciFact text is not reproduced here; cases are cited by pair ID (`claim:document`).

## 1. Failure categories on dev

Development split: 209 claim/abstract pairs, 188 claims, sample sha256 `d54b563d…`. "single" is the abstract alone; "long" is the gold abstract among five BM25-similar abstracts.

Every pair with no passage, or whose top passage lacks a whole evidence sentence, gets exactly one category; the first rule that matches wins. Notation: q = `queryTerms(claim)`, min = `minimum_matching_terms`, grid windows `[600k, 600k+900)`, terms(x) = how many of q occur in `evidenceTokens(x)`. The evidence window is the grid window with the most terms that holds a whole evidence sentence.

No passage returned:
- NP1 `split_across_windows`: terms(page) ≥ min, but no grid window reaches min.
- NP2 `morphological_variant`: terms(page) < min, but with the K2 plural fold on both sides the page reaches the min recomputed from the folded q.
- NP3 `function_words_inflate_threshold`: with the K1 function words removed from q, the page reaches the min recomputed for the shorter q.
- NP4 `threshold_one_short`: the best grid window has min − 1 terms and min − 1 ≥ 2.
- NP5 `too_few_shared_terms`: everything else.

Top passage lacks a whole evidence sentence (passages present):
- M1 `evidence_cut_at_boundary`: the top passage overlaps an evidence sentence without containing it whole.
- M2 `no_window_holds_evidence`: no grid window contains a whole evidence sentence.
- M3 `evidence_window_below_minimum`: the evidence window has fewer than min terms.
- M4 `outscored_by_distractor` (long only): the top passage starts outside the gold abstract and has more terms than the evidence window.
- M5 `outscored_within_abstract`: the top passage starts inside the gold abstract and has more terms.
- M6 `tie_lost_by_position`: same term count as the evidence window; the earlier window won.

| Variant | Pairs | Hit@1 | No passage | Top-1 misses (recovered in top 3) |
| --- | --- | --- | --- | --- |
| single | 209 | 106 (50.7%) | 30 (14.4%) | 73 (53) |
| long | 209 | 66 (31.6%) | 1 (0.5%) | 142 (47) |

The diagnostics script checks that its no-passage and hit@1 pairs are exactly the ones the benchmark report scores.

### No passage (single: 30 pairs; long: 1 pair)

| Category | single | long | Pair IDs (single) |
| --- | --- | --- | --- |
| NP1 split across windows | 5 | 1 | 133:16280642 728:36444198 431:28937856 1029:13940200 3:14717500 |
| NP2 morphological variant | 4 | 0 | 1241:4427392 275:14241418 1088:37549932 756:2831620 |
| NP3 function words inflate threshold | 6 | 0 | 982:2988714 1303:12631697 873:29025270 873:3315558 115:33872649 1225:9650982 |
| NP4 threshold one short | 10 | 0 | 1382:17755060 1049:12486491 873:27393799 636:24294572 179:27123743 452:464511 873:19307912 859:1982286 1221:19736671 718:17587795 |
| NP5 too few shared terms | 5 | 0 | 1110:13770184 261:10697096 452:12804937 967:8997410 239:14079881 |

The long no-passage pair is 967:8997410 (NP1).

Query length of the single no-passage pairs (q terms, min): q=6 min=3: 1; q=7 min=3: 5; q=8 min=4: 10; q=9 min=4: 2; q=10 min=4: 3; q=11 min=5: 2; q=12 min=5: 3; q=15 min=6: 2; q=17 min=7: 2. No claim with 5 or fewer terms fails: the misses come from longer claims, where the threshold rises to 3 or more terms.

On a long page the same claims rarely get no passage: some window of a distractor abstract reaches the threshold instead. On the long page, the 30 single no-passage pairs become 19 M3, 5 M4, 3 M2, 1 M1, 1 NP1 and 1 hit.

### Top passage without evidence (single: 73 pairs; long: 142 pairs)

| Category | single (top 3 recovers) | long (top 3 recovers) |
| --- | --- | --- |
| M1 evidence cut at boundary | 32 (24) | 12 (10) |
| M2 no window holds evidence | 2 (2) | 3 (0) |
| M3 evidence window below minimum | 11 (1) | 28 (0) |
| M4 outscored by distractor | n/a | 69 (14) |
| M5 outscored within abstract | 11 (9) | 5 (4) |
| M6 tie lost by position | 17 (17): all within the abstract | 25 (19): 24 to a distractor, 1 within the abstract |

Pair IDs:
- single M1: 208:13519661 179:16322674 540:11886686 957:123859 525:13639330 1379:16322674 216:21366394 185:18340282 130:27768226 1379:23557241 1379:17450673 53:45638119 129:27768226 532:12991445 536:16056514 217:21366394 1202:3475317 51:45638119 1335:27910499 805:22180793 54:49556906 1274:4406819 533:12991445 921:1642727 385:9955779 1320:16284655 1024:5373138 569:23460562 613:9638032 903:10648422 1336:27910499 839:1469751
- single M2: 143:10582939 142:10582939
- single M3: 48:13734012 598:25742130 1140:12009265 146:10582939 343:5884524 1121:4456756 1271:13768432 759:1805641 1259:24341590 971:9764256 641:5912283
- single M5: 399:791050 904:7370282 1012:9745001 1359:11614737 823:15319019 971:28617573 593:19675911 1144:10071552 597:25742130 1298:11718220 1137:33370
- single M6: 179:23557241 1104:3898784 837:15928989 539:13282296 1029:11899391 163:18872233 692:24088502 922:17077004 261:1122279 693:24088502 1019:11603066 516:29564505 743:32159283 960:8780599 275:4961038 501:17930286 338:23349986
- long M1: 415:6309659 1379:17450673 873:29025270 936:5483793 129:27768226 146:10582939 42:18174210 1185:16737210 516:29564505 1024:5373138 569:23460562 1352:12885341
- long M2: 1110:13770184 756:2831620 1225:9650982
- long M3: 48:13734012 1241:4427392 133:16280642 728:36444198 982:2988714 1382:17755060 1303:12631697 261:10697096 275:14241418 873:3315558 873:27393799 343:5884524 636:24294572 115:33872649 1389:23895668 452:12804937 452:464511 1271:13768432 873:19307912 859:1982286 1259:24341590 533:12991445 239:14079881 971:9764256 1320:16284655 3:14717500 1221:19736671 839:1469751
- long M4: 208:13519661 179:16322674 179:23557241 540:11886686 1041:25254425 5:13734012 1140:12009265 957:123859 1132:33499189 399:791050 1368:2425364 971:46695481 837:15928989 431:28937856 1379:16322674 1049:12486491 185:18340282 1266:37480103 1379:23557241 163:18872233 578:8764879 692:24088502 53:45638119 171:12670680 513:13230773 597:36355784 1121:4456756 532:12991445 1029:13940200 1359:11614737 261:1122279 179:27123743 693:24088502 536:16056514 1202:3475317 1019:11603066 51:45638119 985:6828370 1088:37549932 781:24338780 729:26851674 1335:27910499 971:28617573 805:22180793 593:19675911 475:18678095 1319:16284655 1144:10071552 183:12827098 597:25742130 1274:4406819 218:21366394 921:1642727 385:9955779 236:4388470 1187:52873726 179:17450673 811:19799455 873:1180972 501:17930286 641:5912283 70:5956380 744:8460275 314:4347374 1290:4687948 613:9638032 1336:27910499 971:27873158 1029:13923140
- long M5: 904:7370282 130:27768226 1379:27123743 759:1805641 1298:11718220
- long M6: 143:10582939 598:25742130 1150:11369420 233:4388470 539:13282296 216:21366394 49:5953485 1029:11899391 1012:9745001 443:10165258 1086:39281140 793:8551160 217:21366394 142:10582939 823:15319019 784:2356950 743:32159283 212:22038539 1163:15305881 275:4961038 338:23349986 1137:33370 219:21366394 1180:31272411 298:39381118

### Flags (overlapping)

- `evidence_paraphrase`: every evidence sentence shares fewer than 2 query terms with the claim.
- `folding_adds_terms`: the K2 fold raises the evidence window's count.
- `function_words_decide` (misses only): the top window's lead over the evidence window disappears when the K1 function words are not counted.
- `evidence_terms_rarer` (misses only): the within-page IDF weight (as in K3) of the evidence window's matched terms exceeds the top window's.

| Flag | single no passage (30) | single misses (73) | long no passage (1) | long misses (142) |
| --- | --- | --- | --- | --- |
| evidence_paraphrase | 12 | 8 | 1 | 20 |
| folding_adds_terms | 5 | 22 | 0 | 30 |
| function_words_decide | n/a | 7 | n/a | 15 |
| evidence_terms_rarer | n/a | 0 | n/a | 13 |

Pair IDs:
- single no passage, evidence_paraphrase: 1382:17755060 1049:12486491 1110:13770184 873:29025270 275:14241418 873:3315558 873:27393799 1088:37549932 1225:9650982 873:19307912 967:8997410 239:14079881
- single no passage, folding_adds_terms: 1241:4427392 1088:37549932 756:2831620 452:12804937 3:14717500
- single misses, evidence_paraphrase: 48:13734012 540:11886686 343:5884524 1121:4456756 532:12991445 743:32159283 533:12991445 641:5912283
- single misses, function_words_decide: 208:13519661 1140:12009265 525:13639330 1379:23557241 53:45638119 593:19675911 1024:5373138
- long misses, function_words_decide: 208:13519661 179:16322674 5:13734012 982:2988714 1303:12631697 1266:37480103 163:18872233 1029:13940200 985:6828370 729:26851674 593:19675911 1319:16284655 218:21366394 811:19799455 1029:13923140
- long misses, evidence_terms_rarer: 143:10582939 598:25742130 233:4388470 216:21366394 1266:37480103 1029:11899391 217:21366394 985:6828370 142:10582939 516:29564505 743:32159283 275:4961038 811:19799455
- The `folding_adds_terms` miss lists are in the diagnostics output (22 and 30 IDs).

### What this says

- Single no passage (30): the threshold, not the windowing, decides most cases. 16 pairs are close to the threshold on claims of 6 to 17 terms: 6 (NP3) would pass if function words did not count towards the threshold, and in 10 (NP4) the best window is one term short; 4 (NP2) would pass with plural folding; 5 (NP1) have enough terms on the page but spread over windows further apart than 900 characters. 12 of the 30 have paraphrased evidence (fewer than 2 shared terms in every evidence sentence), so a lexical selector that returns them would mostly be returning other text from the abstract.
- Single misses (73): 32 are boundary cuts (M1) and 17 are ties lost to an earlier window inside the abstract (M6). Both are window-placement problems: in 41 of these 49 the top 3 still contains the evidence.
- Long misses (142): 69 are a distractor window with more matched terms (M4), and only 14 of them are recovered in the top 3. Another 28 (M3) have an evidence window below the threshold while a distractor window passes it. Ties lost to an earlier distractor window add 24. The flags bound what term weighting can do: rarer evidence terms (13) and function words deciding the lead (15) apply to a minority of long misses, so neither K1 nor K3 can plausibly move long hit@1 from 31.6% to 50% alone.

### Reproduce

```sh
W=/path/to/scratch
/path/to/python scripts/benchmarks/scifact_passages.py --cache <SciFact cache> --output $W/passages-dev.json
node scripts/benchmarks/passage-diagnostics.mjs $W/passages-dev.json $W/diagnostics-dev.json
```

The output JSON lists counts, flags, the query-length distribution and pair IDs per category, and one row per pair and variant (IDs and term counts only).

## 2. Plural folding

`queryTerms` and `evidenceTokens` do no suffix folding: they apply NFKC, lowercase, remove Arabic diacritics and unify alef forms, and split CJK runs into bigrams (and unigrams on the source side). So folding cannot cause passage misses. The plural-folding concern found in the ranking ablation lives in lexical ranking (`src/research/source-priority.js` and `src/providers/aggregate.js`), which this work does not touch.

The opposite question is where missing folding matters: NP2 counts 4 single no-passage pairs that folding would bring up to the threshold, and `folding_adds_terms` marks 5 single no-passage pairs, 22 single misses and 30 long misses where folding raises the evidence window's count. Folding also raises distractor windows, so these counts are upper bounds on its benefit.

## 3. Candidates

Each candidate is a setting of an internal `selection` option. The legacy value reproduces today's output exactly.
- K1 `terms:'content'` (legacy `'base'`): passage terms are `queryTerms(query)` minus this English function-word list. If nothing is left, use `queryTerms(query)`. `query_term_count` and `minimum_matching_terms` come from the resulting list. `queryTerms` itself is unchanged because `session.js` uses it. List: `about above after again against all also am among an any as at be because been before being below between both but by can could did do does doing during each either had has have having he her here hers him his if in is it its itself may might more most much must my neither no nor not of off on once only onto or other our ours out over own per same shall she should so some such than their theirs them then there these they those through to too toward towards under until up upon us very via we whether while who whom whose will within without would yet you your yours`.
- K2 `folding:'plural'` (legacy `'none'`): `foldPlural(t)` applies only when `t` matches `/^[a-z]{5,}$/`. A token ending in `ies` becomes `…y`. A token ending in `s`, but not in `ss`, `us` or `is`, loses the final `s`. The fold is applied to both query terms (deduplicated afterwards) and window tokens. Because both sides fold, an exact match is never lost ("kubernetes" still matches "kubernetes").
- K3 `weighting:'page_idf'` (legacy `'count'`): the candidate windows W are all windows generated, before thresholding. df(t) is the number of windows containing t, and weight(t) = ln(1 + |W|/df(t)). Windows are ranked by the sum of the weights of their matched terms. The threshold and `matched_terms` remain counts. Sort order: tier descending (the quote's own window 2, a window containing the quote 1, otherwise 0), then rank score, then count, then start ascending.
- K4 `windows:'sentence'` (legacy `'grid'`): split the text into segments at sentence ends: after `[.!?]+` plus optional closing `)]"'’”` when whitespace follows, after `[。！？]`, and at `\n`. Leading whitespace is excluded from a segment. A segment longer than 600 characters is cut at absolute offsets that are multiples of 600, so unpunctuated text keeps the grid starts. Each segment starts one window covering the most whole segments that fit in 900 characters. Each segment is tokenized once, and a window's term set is the union of its segments' sets. The rule for choosing non-overlapping windows is unchanged. (Amended after the review: windows on unpunctuated text now reach 900 characters, section 8.)
- K5 `fallback:'relaxed'` (legacy `'none'`): applies only when nothing was chosen (no quote window and no window reaching min). Then choose up to `max_passages` windows with count ≥ max(2, min − 1), using the same sort and non-overlap rules. Each gets the additive field `fallback_match: true`. The fallback never adds anything when that bar equals min, so it never returns a single-term window.

## 4. Decision rule

Data: dev split only. Comparisons are paired per pair: 95% percentile bootstrap, 2,000 resamples, clusters = claims (`pairedDifference(..., {clusterOf: claimOf})`).
Target metrics: T1 long hit@1, T2 single no-passage (lower is better), T3 single hit@1, T4 long hit@3, T5 single hit@3.
A configuration is eligible only if all of these hold:
- G1: no regression under the docs/benchmarks.md rule on any of the 13 dev metrics against the committed dev baseline.
- G2: quote metrics stay exactly found = 1 and false match = 0.
- G3: median CPU per `selectPassages` call is at most 1.20 × the base median in both CPU scenarios (passage-cpu.mjs, interleaved against `$W/base-48926db`).
- G4: `npm test` passes with no existing test edited.
- G5: with K5, fallback precision is at least 0.50. Precision is the share of fallback pairs whose fallback passages contain a whole evidence sentence, on dev single, and on dev long too if the fallback fires on 5 or more long pairs.

An idea is useful if, applied alone to legacy, it is eligible and improves some target by ≥ 0.01 with the 95% interval wholly on the better side of zero.

Procedure:
1. Evaluate K1, K2, K3 and K4 alone.
2. Let C be the combination of the useful ones among them. While C is not eligible, drop the member with the smallest T1 gain alone (ties: smallest T2 gain, then the later K number) and re-evaluate.
3. For each member m, in order K4, K3, K2, K1: if C without m is eligible and no target is worse than C's by 0.01 or more, drop m.
4. Evaluate K5 on top of C. Keep it only if eligible (including G5) and T2 improves by ≥ 0.01 with the interval below zero.
5. The result is F. If F is legacy, no behavior change is adopted.

The user's provisional targets (long hit@1 ≥ 0.50, single no-passage ≤ 0.07) are reported but never override a guardrail. Implementation fixes that do not change any per-pair score are allowed at any time. A specification may change after its dev numbers have been seen only to make an existing unchanged test pass, and the doc must say so.

## 5. CPU before

`scripts/benchmarks/passage-cpu.mjs` builds one 50,000-character page from the first 5 dev long pages and times `selectPassages` with `process.cpuUsage()` (user + system), 30 warm-up and 300 timed calls per module and scenario, alternating two module copies call by call. Scenarios: `query` (the 5 claims in turn) and `query_quote` (the same claims, each with its pair's first evidence sentence as `quote`).

Base against base (two copies of 48926db), the noise estimate:

| Run | query median (p90), reference / current | ratio | query_quote median (p90), reference / current | ratio |
| --- | --- | --- | --- | --- |
| 1 | 6.743 (7.149) / 6.773 (7.220) ms | 1.0044 | 37.413 (39.496) / 37.507 (39.632) ms | 1.0025 |
| 2 | 6.896 (7.503) / 6.933 (7.486) ms | 1.0054 | 38.401 (64.820) / 38.567 (68.963) ms | 1.0043 |
| 3 | 10.753 (11.529) / 10.676 (11.486) ms | 0.9928 | 38.127 (44.770) / 37.458 (42.043) ms | 0.9825 |

The ratio of interleaved medians stays within ±2%, while absolute medians move by up to 60% between runs with machine load (run 3). Only ratios from one interleaved run are compared.

Workers Free allows 10 ms CPU per request. On this machine the query-only call takes about 7 ms. The quote call takes about 37 ms in the base code already (the quote normalization map over the whole page, plus `quoteNorm` on every window); this is existing behavior, outside this work, and the G3 guardrail only bounds the relative change.

```sh
node scripts/benchmarks/passage-cpu.mjs $W/passages-dev.json $W/cpu.json --reference <copy of base>/src/research/passages.js [--current src/research/passages.js] [--runs 300] [--layouts abstracts,lines_80,...]
```

These two scenarios on the `abstracts` page are the ones G3 used at decision time. After the review the command measures every layout and a frequent quote by default, prints the largest ratio and exits 1 when it exceeds 1.20 (section 7).

## 6. Experiments

All experiments use dev only. `selectPassages` takes the internal `selection` option (`LEGACY_SELECTION` reproduces the 48926db output byte for byte; checked on 7,140 dev calls with and without quotes). `scripts/benchmarks/passage-experiments.mjs` scores each configuration with the passage benchmark and compares it per pair with legacy (claims as clusters, 2,000 resamples). It applies the benchmarks.md regression rule against the dev baseline of 48926db (G1), checks the quote metrics (G2), times both CPU scenarios interleaved against the 48926db copy (G3) and reports the fallback precision (G5). G4 (`npm test` with the configuration as the default, no existing test edited) was run by hand, temporarily editing `PASSAGE_SELECTION` and reverting without a commit.

```sh
node scripts/benchmarks/passage-experiments.mjs $W/passages-dev.json $W/experiments-dev.json --reference <copy of 48926db>/src/research/passages.js --baseline <dev baseline of 48926db>
```

Without `--configs` the runner evaluates every configuration below in order and adds the comparison with K4 used in step 4. A rerun reproduces every number except the CPU times; across two runs the CPU ratios moved by at most 0.05, and none came near 1.20.

Implementation details, fixed before evaluation and without effect on any per-pair score:
- K3: the window set W for df is the regular windows of the active scheme (grid or sentence). The quote's own window does not enter df; it ranks first by tier anyway. The selection metrics run without a quote, so this choice cannot change a score.
- K4: a piece cut at a multiple of 600 keeps its start, so unpunctuated text keeps the grid starts exactly.
- K5: the fallback also stays off when the quote is in the text but its window cannot be returned (longer than the excerpt limit), so that "a found quote" always disables it. Quote metrics read only `quote_status`, which the fallback does not touch.

### Step 1: each candidate alone

Means on dev, with the paired difference from legacy and its claim-clustered 95% interval. T2 is lower-is-better. CPU is the ratio of interleaved medians against 48926db, as measured at decision time.

| Config | T1 long hit@1 | T2 single no passage | T3 single hit@1 | T4 long hit@3 | T5 single hit@3 | G1 regressions | G2 | G3 CPU query / quote | G4 | Useful |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | 0.316 | 0.144 | 0.507 | 0.541 | 0.761 | none | yes | 1.028 / 1.011 | (default) | |
| K1 terms content | 0.297 (−0.019 [−0.054, +0.015]) | 0.201 (+0.057 [+0.009, +0.107]) | 0.478 (−0.029 [−0.078, +0.021]) | 0.517 (−0.024 [−0.066, +0.015]) | 0.713 (−0.048 [−0.096, +0.000]) | all 8 selection metrics | yes | 1.027 / 0.999 | not run | no: not eligible |
| K2 plural folding | 0.301 (−0.014 [−0.044, +0.014]) | 0.120 (−0.024 [−0.047, −0.005]) | 0.526 (+0.019 [−0.014, +0.052]) | 0.560 (+0.019 [−0.020, +0.060]) | 0.775 (+0.014 [−0.005, +0.035]) | long hit@1 (mean drop 0.014 > 0.01) | yes | 1.082 / 1.019 | not run | no: not eligible |
| K3 page IDF | 0.340 (+0.024 [−0.009, +0.058]) | 0.144 (+0.000 [+0.000, +0.000]) | 0.502 (−0.005 [−0.015, +0.000]) | 0.560 (+0.019 [−0.027, +0.069]) | 0.756 (−0.005 [−0.015, +0.000]) | none | yes | 1.020 / 1.009 | not run | no: no interval wholly above zero |
| K4 sentence windows | 0.359 (+0.043 [+0.005, +0.084]) | 0.139 (−0.005 [−0.015, +0.000]) | 0.569 (+0.062 [+0.015, +0.110]) | 0.560 (+0.019 [−0.032, +0.073]) | 0.770 (+0.010 [−0.009, +0.029]) | none | yes | 0.792 / 1.026 | pass, 970/970 | yes: T1, T3 |

Notes:
- K1 lowers the threshold less than it lowers the counts. 19 single pairs that had a passage lose it: in 9 the threshold stays the same while windows lose their function-word matches, and in 10 the threshold drops but the counts drop by more (for example, 5 of the 17 terms of 1259:24341590 are function words; its threshold falls from 7 to 5).
- K2 gains on single no passage (−0.024), but long hit@1 drops by 0.014, beyond the 0.01 tolerance, because folding also raises distractor windows (section 2).
- K3 helps long hit@1 by 0.024, but the interval includes zero, and it costs 1 single hit@1 pair.
- G4 for K4: the first `npm test` run with K4 as the default failed 2 tests, both in the new tests/passage-selection.test.mjs, which had assumed the default was legacy. No existing test failed. The new tests were changed to name their settings explicitly (commit 84fd3b0), then `npm test` passed 970/970. No specification changed.

### Steps 2 and 3: combination and pruning

- Step 2: the only useful idea is K4, so C = {K4}. C is eligible (step 1), so nothing is dropped.
- Step 3: without K4, C is legacy. Legacy is eligible, but T1 is 0.043 and T3 0.062 lower than C's (≥ 0.01), so K4 stays. C = K4.

### Step 4: K5 on top of C

| Config | T1 long hit@1 | T2 single no passage | T3 single hit@1 | T4 long hit@3 | T5 single hit@3 | G1 | G2 | G3 CPU query / quote | G4 | G5 fallback precision |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| K4+K5, vs legacy | 0.359 (+0.043 [+0.005, +0.085]) | 0.048 (−0.096 [−0.147, −0.053]) | 0.636 (+0.129 [+0.070, +0.188]) | 0.560 (+0.019 [−0.029, +0.074]) | 0.852 (+0.091 [+0.047, +0.143]) | none | yes | 0.794 / 1.007 | pass, 970/970 | single 17 of 19 = 0.895 [0.737, 1.000]; long: fires on 0 pairs |
| K4+K5, vs K4 | +0.000 | −0.091 [−0.144, −0.045] | +0.067 [+0.032, +0.108] | +0.000 | +0.081 [+0.038, +0.129] | | | | | |

K4+K5 is eligible: G5 needs single precision ≥ 0.50, and long is exempt because the fallback fires on fewer than 5 long pairs. T2 improves on C by 0.091 with the interval below zero, so K5 is kept.

### Step 5: result

F = K4 + K5 = `{terms:'base', folding:'none', weighting:'count', windows:'sentence', fallback:'relaxed'}`.

## 7. Chosen change

`PASSAGE_SELECTION` is now F. Windows start at sentence boundaries and hold as many whole sentences as fit in 900 characters. On text without sentence ends they are the grid windows (see "Changes after the review" in section 8). When no window reaches `minimum_matching_terms` and no quote is found, windows one term short (never fewer than 2 terms) are returned with `fallback_match: true`. The threshold, the term list, the term counts, the non-overlap rule and quote handling are unchanged. Additive output: `fallback_match` (optional boolean) in the passage schema, described there and in the `verify_passages` tool description as a weaker lead, not evidence. Fallback passages are never sent for semantic ranking, never displace threshold passages of another PDF page run, are not returned for a PDF when any page run contains the quote (see "Change after the holdout evaluation" in section 8), and are left out of the claim-verification text in `search_and_verify`. Research sessions and external evidence already require `matched_terms >= minimum_matching_terms`, so they ignore fallback passages.

### Dev before and after (48926db vs F)

Paired difference with claim-clustered 95% interval, from `passages.mjs --baseline` against the 48926db dev baseline, which passes on all 13 rows. Its intervals differ from section 6 in the third decimal because each comparison has its own bootstrap seed.

| Metric | single before | single after | change [95% CI] | long before | long after | change [95% CI] |
| --- | --- | --- | --- | --- | --- | --- |
| hit@1 | 0.507 | 0.636 | +0.129 [+0.074, +0.187] | 0.316 | 0.359 | +0.043 [+0.005, +0.084] |
| hit@3 | 0.761 | 0.852 | +0.091 [+0.045, +0.146] | 0.541 | 0.560 | +0.019 [−0.033, +0.069] |
| coverage@3 | 0.703 | 0.802 | +0.099 [+0.056, +0.148] | 0.474 | 0.491 | +0.017 [−0.028, +0.064] |
| no passage | 0.144 | 0.048 | −0.096 [−0.146, −0.051] | 0.005 | 0.000 | −0.005 [−0.015, 0.000] |

Reading from the top of the page (lead) scores single hit@1 0.450 and long hit@1 0.110. Quotes: exact, case/spacing and typographic quotes are found 209 of 209; other-document (209) and altered-number (145) quotes are never matched.

Where the gains come from (failure categories of section 1):
- Single hit@1 goes from 106 to 133 pairs. Sentence windows add 15 of the 32 boundary cuts (M1), 2 ties (M6), 1 M5 and 1 split pair (NP1) that now has a window reaching the threshold; the fallback adds 14 former no-passage pairs as top hits. 6 former hits are lost because a sentence window that starts earlier now wins.
- Long hit@1 goes from 66 to 75 pairs: 6 of 12 M1, 3 of 69 M4, 3 of 25 M6, 1 M3 and 1 M5, minus 5 lost hits. Distractor windows with more matched terms (M4) remain the main long-page failure.

### Relaxed fallback precision (dev)

| | single | long |
| --- | --- | --- |
| pairs with fallback passages | 19 of 209 | 0 |
| top 3 contains evidence (precision) | 17 of 19 = 0.895, 95% CI [0.737, 1.000] | n/a |
| top passage contains evidence | 14 of 19 = 0.737 | n/a |
| fallback passages that contain evidence | 20 of 27 = 0.741 | n/a |
| lead hit@1 on the same pairs | 0.737 | n/a |
| no threshold passage at all (strict no passage) | 29 of 209 = 0.139 | 0 |

Fallback pairs with evidence: 133:16280642, 728:36444198 (top 3 only), 982:2988714, 431:28937856 (top 3 only), 1382:17755060, 873:29025270, 873:3315558, 873:27393799 (top 3 only), 636:24294572, 179:27123743, 1088:37549932, 452:464511, 873:19307912, 859:1982286, 3:14717500, 1221:19736671, 718:17587795. Without evidence: 1049:12486491, 115:33872649. Still no passage (10): 1241:4427392, 275:14241418, 756:2831620 (NP2); 1303:12631697, 1225:9650982 (NP3); 1110:13770184, 261:10697096, 452:12804937, 967:8997410, 239:14079881 (NP5).

On these single abstracts the fallback's top passage is as good as reading from the top (both 0.737): the fallback is marked as weaker evidence for that reason, and is not counted as claim evidence.

### CPU before and after

`passage-cpu.mjs`, 50,000-character page, 300 interleaved calls per module and scenario, 48926db copy as reference. The table at decision time measured only the `abstracts` layout; the review showed that sentence windows as first implemented (4c2c979) cost more on pages with many short lines, so the harness now measures six layouts and a frequent quote, and the implementation was changed (section 8, "Changes after the review"). Every ratio comes from one interleaved run; the 4c2c979 and noise columns are separate runs of the same harness.

| Scenario | 48926db median | F median (after review) | ratio after review | ratio at 4c2c979 | ratio 48926db against itself |
| --- | --- | --- | --- | --- | --- |
| query | 6.693 ms | 4.123 ms | 0.616 | 0.795 | 1.000 |
| query_quote | 36.968 ms | 33.660 ms | 0.911 | 1.030 | 1.002 |
| query_frequent_quote | 36.977 ms | 34.184 ms | 0.925 | 1.026 | 0.995 |
| lines_80_query | 6.806 ms | 4.266 ms | 0.627 | 0.898 | 0.984 |
| lines_80_query_quote | 36.239 ms | 33.568 ms | 0.926 | 1.247 | 0.997 |
| lines_80_query_frequent_quote | 36.533 ms | 33.986 ms | 0.930 | 1.248 | 1.000 |
| pdf_pages_query | 6.661 ms | 4.172 ms | 0.626 | 0.908 | 0.993 |
| pdf_pages_query_quote | 36.355 ms | 32.863 ms | 0.904 | 1.258 | 0.997 |
| pdf_pages_query_frequent_quote | 36.840 ms | 33.410 ms | 0.907 | 1.253 | 0.997 |
| lines_40_query | 6.994 ms | 4.645 ms | 0.664 | 1.082 | 0.980 |
| lines_40_query_quote | 37.417 ms | 33.866 ms | 0.905 | 1.466 | 1.001 |
| lines_40_query_frequent_quote | 37.396 ms | 34.319 ms | 0.918 | 1.473 | 0.999 |
| lines_20_query | 7.121 ms | 5.173 ms | 0.726 | 1.331 | 0.999 |
| lines_20_query_quote | 37.256 ms | 34.768 ms | 0.933 | 2.046 | 0.996 |
| lines_20_query_frequent_quote | 37.050 ms | 34.587 ms | 0.934 | 2.020 | 1.001 |
| unpunctuated_query | 6.806 ms | 5.672 ms | 0.833 | 0.756 | 0.988 |
| unpunctuated_query_quote | 36.470 ms | 34.548 ms | 0.947 | 0.948 | 0.995 |
| unpunctuated_query_frequent_quote | 36.916 ms | 35.111 ms | 0.951 | 0.949 | 1.001 |

Layouts (same characters, cut or padded to 50,000): `abstracts` as built (about 330 segments); `lines_80` rewrapped into 80-character lines (646 line breaks), as a PDF text layer ends each visual line with one; `pdf_pages` the same in pages of 40 lines with a page-number line and a running-head line between pages; `lines_40` and `lines_20` (1,346 and 2,917 line breaks), as `fetchPage` ends every `p`, `li`, `tr` and `div` with one; `unpunctuated` with sentence ends replaced by commas and line breaks by spaces. Scenarios: `query` (5 claims in turn), `query_quote` (each with its pair's first evidence sentence, changed like the text; in `pdf_pages` one of the five crosses a page break and is not found) and `query_frequent_quote` (quote `the`, about 390 occurrences on the page).

After the review the largest ratio is 0.951, within the 1.20 guard in all 18 scenarios; at 4c2c979, 8 scenarios exceeded it (up to 2.046). Base against base stays within ±2%. The query-only call takes 4.1 to 5.7 ms, against 6.7 to 7.1 ms in 48926db and 9.9 ms at 4c2c979 on 20-character lines. The quote calls remain above the 10 ms Workers Free limit, as in 48926db; most of their cost is the whole-page quote normalization map, which this work does not change.

### Provisional targets

- Long-page top passage ≥ 0.50: not met (0.359, from 0.316). Most long misses are distractor windows that share more claim terms than the evidence window, which lexical counting cannot separate; K2 and K3 did not pass the rule either.
- Single no passage ≤ 0.07: met on dev (0.048, from 0.144), but only with marked fallback passages. Without them, 29 of 209 pairs (0.139) have no passage that reaches the threshold.
- Genuine quote detection 100% and false quote acceptance 0%: kept.

## 8. Holdout

Holdout split: SciFact train claims, 564 claim/abstract pairs, 505 claims, sample sha256 `aa01a34b…` (identical to the sample of the committed 48926db holdout baseline). It was evaluated once, after F had been adopted, with no tuning afterwards:

```sh
/path/to/python scripts/benchmarks/scifact_passages.py --cache <SciFact cache> --output $W/passages-holdout.json --split holdout
node scripts/benchmarks/passages.mjs $W/passages-holdout.json $W/report-holdout.json --baseline scripts/benchmarks/passages-holdout-baseline.json
```

The check exited 0: no row regresses under the benchmarks.md rule. Paired differences against the 48926db holdout baseline, claim-clustered 95% intervals, as printed by the check:

| Metric | single before | single after | change [95% CI] | long before | long after | change [95% CI] |
| --- | --- | --- | --- | --- | --- | --- |
| hit@1 | 0.5372 | 0.6791 | +0.1418 [+0.1095, +0.1727] | 0.2872 | 0.3493 | +0.0621 [+0.0339, +0.0928] |
| hit@3 | 0.7872 | 0.8706 | +0.0833 [+0.0577, +0.1099] | 0.5798 | 0.6223 | +0.0426 [+0.0105, +0.0757] |
| coverage@3 | 0.7173 | 0.7992 | +0.0819 [+0.0550, +0.1100] | 0.4852 | 0.5353 | +0.0501 [+0.0226, +0.0798] |
| no passage | 0.1223 | 0.0248 | −0.0975 [−0.1232, −0.0736] | 0.0071 | 0.0000 | −0.0071 [−0.0145, −0.0017] |

Reading from the top (lead), unchanged: single hit@1 0.4415, hit@3 0.9415; long hit@1 0.0780, hit@3 0.2092. Quotes: exact, case/spacing and typographic quotes are found 564 of 564; other-document (564) and altered-number (390) quotes are never matched, as before.

Relaxed fallback on the holdout (`report.diagnostics`):

| | single | long |
| --- | --- | --- |
| pairs with fallback passages | 50 of 564 | 1 of 564 |
| top 3 contains evidence (precision) | 38 of 50 = 0.76, 95% CI [0.64, 0.88] | 0 of 1 |
| top passage contains evidence | 35 of 50 = 0.70 | 0 of 1 |
| fallback passages that contain evidence | 0.643 | 0 |
| lead hit@1 on the same pairs | 0.48 | 0 |
| no threshold passage at all (strict no passage) | 64 of 564 = 0.113 | 1 of 564 |

Decision: keep F. The holdout baseline `scripts/benchmarks/passages-holdout-baseline.json` was rewritten with `--write-baseline` in a separate run after the check passed.

Provisional targets on the holdout: long-page top passage 0.349 (target 0.50, not met); single no passage 0.025 (target 0.07, met, through marked fallback passages; 0.113 without them); quote detection 100% and false quote acceptance 0%, kept.

### Change after the holdout evaluation

An integration check found that PDF selection did not follow the K5 rule of section 6 that a found quote always disables the fallback. `selectPdfPassages` runs `selectPassages` once per run of consecutive pages, and each run only saw its own quote. When one run contained the quote but could not return it (its span exceeds the 3,000-character excerpt limit) and another run had only windows one term short, the PDF result returned those marked fallback passages, while the same text outside a PDF returned none. `selectPdfPassages` now returns no fallback passages when any run contains the quote. The change touches only PDF text layers with a quote that is found but cannot be returned, and it has no tuning parameter. The passage benchmark never builds PDF page runs, so no per-pair score can change. The holdout check was rerun once against the committed holdout baseline to confirm this: exit 0, all 13 rows change 0. The dev check also gives all 13 rows change 0.

### Changes after the review (also after the holdout evaluation)

The review of 4c2c979 found two defects in the sentence windows as implemented. Neither fix changes the settings of F, the threshold, the term list, the non-overlap rule or quote presence.

1. CPU grew with the number of segments, not characters. Every window was normalized again for the quote (900 characters per segment), and each window re-collected the terms of all its segments. On 20-character lines the quote call took 2.05 times the 48926db median and the query-only call 1.33 times (section 7). Changes, none of which moves a per-pair score:
   - All segments are tokenized in one pass: they are joined with U+0000, which NFKC, whitespace folding and lowercasing (including the final-sigma rule) never combine with a neighbour, so each part gives exactly the tokens it gives alone. Text that already contains U+0000 is tokenized segment by segment.
   - Window term counts are kept with two pointers, adding the segment that enters and removing the one that leaves.
   - A sentence window is checked for the quote only if it contains the source span of an occurrence found in the whole-text quote map, and only when the selection reaches it without a conflict with a chosen passage. Windows are still taken in the same order, so lazy checking changes no choice. Without the map (texts over its size bound) every window is a candidate, as before. Grid windows (`LEGACY_SELECTION`) are all checked, as in 48926db.
   - `evidenceTokens` skips the CJK split for words without CJK characters. Its output is unchanged.
2. Text without sentence ends got 600-character windows that did not overlap: pieces were cut at multiples of 600, and a window starting on a full piece could not add the next one within 900 characters. A window that starts on a piece now runs into the next piece up to 900 characters when it would otherwise stop before it, and a piece window that crosses a cut is read as one slice. Unpunctuated text therefore gets exactly the grid windows and term counts, including words that cross a multiple of 600 (new test). Pieces are now read in the single pass only when some window uses them whole, so this costs no more than the grid did.

The pre-registered K4 text says pieces keep the grid starts; it did not say how far their windows reach. This is a defect fix found in review, made after the holdout evaluation, and it changes passages on text with sentences over 600 characters. Checks:
- Dev and holdout, against the committed baselines: exit 0, every one of the 13 rows change 0. Comparing the per-pair reports with those of 4c2c979, no metric of any pair changed (209 dev and 564 holdout pairs); the fallback diagnostics are identical. The committed baselines equal the new reports in every field, so they were not rewritten.
- Output of `selectPassages` on the 7,140 dev calls (each pair and variant, without a quote and with each quote probe, `max_passages` 1, 3 and 16): 11 differ from 4c2c979, all on the long pages of two pairs with a sentence over 600 characters; `LEGACY_SELECTION` still matches 48926db on all 7,140.
- 18,000 calls on random text with combining marks, final sigma, Arabic, CJK, fullwidth forms, U+FEFF and U+0000, with and without quotes and with the K1, K2 and K3 settings, give the same output as 4c2c979 when no segment exceeds 600 characters, and `evidenceTokens` gives the same tokens on 6,000 random strings. On 300 random unpunctuated texts, sentence windows without the fallback return the grid passages (`max_passages` 16).

Because no per-pair score moved, the holdout numbers above describe the current code. The holdout cannot confirm the changed behaviour on long unpunctuated text and short-line pages, which it barely contains (see Limitations).

### Changes after the PR review (also after the holdout evaluation)

PR #92 review (Greptile, Sourcery) found three more issues. None changes a per-pair score: against the committed baselines both checks exit 0 with every row at change 0, and the per-pair reports match the baselines on all 2,653 dev and 7,158 holdout values.

1. Sentence-end matching was quadratic on a long punctuation run without whitespace after it (`[.!?]+…(?=\s)` re-read the run from each start). 49,000 periods took several seconds. The lookahead is now a check after the match, so each run is read once; 200,000 random strings give the same sentence ends as before. Test: 49,000 periods finish within 250 ms (the old code fails it).
2. A window that starts on an ordinary sentence and holds both pieces of a cut long sentence read the pieces separately, so a query term split by the cut was missed although the window's text contains it. While both pieces are in a window, the word across the cut (read at most 64 characters each side) now counts as one more segment. Fragments of the split word are still counted as they were (and as grid windows count fragments at their edges). Test: a term split at offset 600 brings the window to the threshold (the old code returned a fallback passage).
3. The tool description and the `fallback_match` schema text now say that fallback passages are returned only when one term short is still at least two terms, so never when `minimum_matching_terms` is 2 or less.

CPU after these changes (`passage-cpu.mjs`, 18 scenarios against 48926db): maximum ratio 0.923 (unpunctuated, frequent quote); every query-only scenario 0.54 to 0.77. In absolute terms a query with a quote on a 50,000-character page still costs about 33 ms (37 ms before this PR): the quote map, not window selection, dominates, and this is above the 10 ms target. It is unchanged by this PR and listed as a follow-up.

## 9. CPU on pages of very short segments (D14)

Independent QA after the merge of PR #92 (f07556c) found that sentence windows cost far more than the grid windows of 2c07939 on pages whose segments are a few characters long: `'. '.repeat(25000)` went from 1.7 ms to 27 to 28 ms, `'a\n'.repeat(25000)` from 6.5 ms to 31 to 39 ms, and short mixed lines from 4.17 ms to 10.64 ms. The SciFact layouts of section 7 have at most about 2,900 segments per page, so `passage-cpu.mjs` did not show it.

Cause: work grew with the number of segments, at several allocations each, whatever the segments held. On the `'. '` page (25,000 segments, no token) every segment paid for a `matchAll` match object, a `/\s/u` test per character and a `{start,end}` object (`sentenceSegments`), a hits array, a substring for the U+0000 join, a separator match and a `sort` call (`segmentHitsOf`), then a window object, a 900-character `part` substring and a rank, although no window could reach the threshold. With a quote found at every segment, all 25,000 windows were also sorted.

Changes, none of which changes the output:
- `sentenceSegments` scans by UTF-16 code unit, as the regular expression matched it, and keeps segments as offsets in typed arrays. It also marks segments that may give a token: pure ASCII text gives one only for a run of two or more letters or digits, so the others are neither sliced nor tokenized.
- Segment hits are kept in one flat list with per-segment offsets, deduplicated with a stamp array, and the joined text is tokenized with `match` (strings, not match objects).
- Only windows holding a segment (or a cut word) with hits are visited. A window without hits cannot reach `floor` (the threshold, or the relaxed fallback level when that applies), so it is counted (for `page_idf`) but not kept. With the quote present, windows with hits that hold an occurrence are kept. Windows without hits rank after all others, so `ranked()` reads them in order of start only once it reaches them, and stops when enough passages are chosen.
- Candidates are taken from a binary heap in `order` (a total order, since starts are unique) instead of a full sort, and a window's text is sliced only when it is read.

Checks: all existing tests pass unchanged. A differential run against f07556c gave identical `selectPassages` output on 33,000 random calls (CJK, final sigma, combining marks, NFKC ligatures, Arabic, U+FEFF, U+0000, lone surrogates, pieces over 600 characters, quotes including very frequent ones, `max_passages` 1 to 16, every selection setting) and on a 336,000-character page beyond the quote-map bound. No benchmark or holdout data was used. New tests (`tests/passage-cpu-guard.test.mjs`) count work instead of timing it, so they cannot be flaky: substrings and regular-expression matches per call must not grow with a page of segments without tokens, and must grow at most linearly otherwise (f07556c fails all three). The scanner is compared with the old regular expression on every UTF-16 code unit and on 2,000 random strings.

CPU, `scripts/benchmarks/passage-cpu-segments.mjs` (generated 50,000-character pages, two queries alternating, 30 warm-up and 300 interleaved calls per module, `process.cpuUsage` medians), 2c07939 as reference. `npm run benchmark:passage-cpu` runs it and exits 1 when a scenario exceeds 1.20.

Two runs, each against its own 2c07939 copy:

| Scenario | 2c07939 | f07556c | ratio | 2c07939 | after | ratio |
| --- | --- | --- | --- | --- | --- | --- |
| punct_space | 2.055 ms | 41.580 ms | 20.234 (fail) | 1.999 ms | 1.262 ms | 0.631 |
| one_char_lines | 8.457 ms | 37.023 ms | 4.378 (fail) | 8.907 ms | 1.207 ms | 0.136 |
| mixed_short_lines | 6.074 ms | 6.912 ms | 1.138 | 6.144 ms | 4.728 ms | 0.770 |
| dense_hits | 4.770 ms | 5.051 ms | 1.059 | 4.948 ms | 3.393 ms | 0.686 |
| punct_space_frequent_quote | 37.291 ms | 69.355 ms | 1.860 (fail) | 35.897 ms | 34.801 ms | 0.970 |

After the change every scenario is within the 1.20 guard (largest 0.970). Pages: `punct_space` and `one_char_lines` as in the QA report; `mixed_short_lines` lines of 0 to 4 words from a fixed vocabulary from a fixed-seed generator, ending with a period, an exclamation mark or nothing; `dense_hits` a query hit in every 26-character line; `punct_space_frequent_quote` the `punct_space` page with the quote `. .`, found at every segment.

Review of PR #103. `sentenceSegments` allocated its three arrays at the page length, 9 bytes per character whatever the number of segments (9 MB for a 1,000,000-character page of 1,667 segments). They now start at 1,024 entries (at most the page length) and at least double when full, so they hold at most twice the segments or 1,024 entries. The scan returns to grow them and resumes at the segment that did not fit: replacing the arrays inside the loop made it about 20% slower on pages of 25,000 segments. The guard tests now also compare the results of the calls they count with f07556c, so a selector that skips work by returning nothing fails, and bound the work per segment and per added character from 12,500 to 200,000 characters, so n log n work, which the 2.1 times bound allows, fails. The output is unchanged: identical to 5d5a0add on 8,220 random calls (pages up to 1,100,194 characters) and to f07556c on 3,100. CPU against 2c07939: largest ratio 0.956; against 5d5a0add: `one_char_lines` 1.102, `punct_space` 1.061, the others at most 1.003.

## Limitations

- Pages are built from SciFact abstracts. Real web pages carry navigation, boilerplate and longer, less regular text; the long-page variant approximates distractors with similar abstracts only.
- SciFact abstracts are well punctuated, so sentence splitting is easy here, and only 16 dev and 31 holdout pairs have a sentence longer than 600 characters. On text without sentence ends, sentence windows are the grid windows (900 characters every 600, each read as one slice). A window that starts on an earlier sentence and holds pieces of such a run counts the word across each cut whole, and also its two fragments (section 8).
- A sentence window counts as containing the quote only if it contains the source span of an occurrence found in the whole text (section 8). Where a window edge cuts a combining sequence or changes a final sigma, the old per-window check could report a quote the whole text does not contain there; such a window no longer does.
- Paraphrased evidence (section 1, `evidence_paraphrase`) is out of reach for a lexical selector.
- The fallback fires on a similar share of single pairs on both splits (dev 9.1%, holdout 8.9%), but its precision is lower on the holdout (0.76 against 0.895). Fallback passages therefore stay marked and are not counted as claim evidence.
- The holdout has now been used to check every change after the decision. It still confirms the per-pair scores, which no later change moved, but it is no longer an untouched set: confirming the changes on text the benchmark lacks (long unpunctuated runs, short-line pages) needs a fresh, independently sourced set.
