# Passage selection in verify_passages: failure analysis and experiments

`selectPassages` (src/research/passages.js) scores fixed 900-character windows every 600 characters by the number of distinct query terms they contain, keeps windows with at least `minimum_matching_terms = min(q, max(2, ceil(0.4 q)))` matches, and returns up to 3 non-overlapping windows. This document records why it misses evidence on the SciFact development split, the candidate changes and the rule for choosing among them (both fixed before any candidate was evaluated), and the results.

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
- K4 `windows:'sentence'` (legacy `'grid'`): split the text into segments at sentence ends: after `[.!?]+` plus optional closing `)]"'’”` when whitespace follows, after `[。！？]`, and at `\n`. Leading whitespace is excluded from a segment. A segment longer than 600 characters is cut at absolute offsets that are multiples of 600, so unpunctuated text keeps the grid starts. Each segment starts one window covering the most whole segments that fit in 900 characters. Each segment is tokenized once, and a window's term set is the union of its segments' sets. The rule for choosing non-overlapping windows is unchanged.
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
node scripts/benchmarks/passage-cpu.mjs $W/passages-dev.json $W/cpu.json --reference <copy of base>/src/research/passages.js [--current src/research/passages.js] [--runs 300]
```

## 6. Experiments

Pending.

## 7. Chosen change

Pending.

## 8. Holdout

Pending.
