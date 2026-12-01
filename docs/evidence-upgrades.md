# Evidence and semantic research coverage

New `research_session` plans use schema 3 by default. They evaluate the original query plus up to three distinct caller-supplied angles with `jina-reranker-v3.5`. Existing schema 1 and 2 sessions retain their planning and completion rules. Starting with `semantic_gaps:false` explicitly retains schema 2.

Each semantic evaluation is a normal, revision-fenced advance step. It ranks at most fourteen non-quarantined passages plus two same-list relevance references, balanced across source URLs, and persists the numeric coverage result. Jina v3.5 uses cosine scores, which can be negative and are not calibrated probabilities ([official model card](https://huggingface.co/jinaai/jina-reranker-v3.5)). Each original/caller aspect is included as a positive relevance reference; a fixed no-evidence sentence is the negative reference. A source's relative position between those two scores must be at least 0.5, with reference separation at least 0.1, to become a **heuristic coverage candidate**. Indistinguishable or reversed references abstain. This contrastive normalization is a declared application heuristic rather than a validated probability, factuality or entailment test; no absolute score threshold is assumed. Completion requires a candidate for every original/caller aspect plus the requested number of distinct supported source hosts. Extraction hashes prevent identical content on different hosts from satisfying the host goal. Host count remains an independence heuristic.

Missing passages, missing ranks, invalid scores, unexpected model identity and upstream errors produce unknown coverage. Unknown coverage never completes a schema 3 session. Low relevance leaves an uncovered gap and the planner continues within its original source/search bounds; it eventually reports exhausted when those bounds are consumed. The report retains lexical gaps separately and marks semantic uncertainty as partial. Only original/caller aspect text and existing localized suffixes generate searches; source text never generates aspects or queries.

`verifyClaims` keeps its numeric quote/context checks and adds:

- `polarity_conflicts`: exact normalized sentence templates with opposite explicit polarity in English, French and Arabic. Different wording, scopes or qualifiers are not inferred equivalent. Conditional/qualified and ambiguous negation abstain. Each candidate includes both original quotes and source URLs, content families, and an explicit requirement for review.
- `sources`: domain-pattern category, truncation, suspicious-content and internally computed evidence-family signals. These observations do not establish expertise, authority, firsthand evidence, independence or truth. Titles such as “official” never establish authority.

No truth score is assigned. Semantic rank is relevance, quotation presence is attribution, and a polarity candidate is disagreement rather than proof that either account is false.

## Verification

New tests cover opposite polarity with exact scope, French/Arabic negation, differing scope/conditional abstention, title-based authority spoofing, synonym coverage with zero shared terms, same-keyword distractors, upstream failure abstention, original/caller angle separation, malicious source exclusion, and persisted public session advance/status behavior. Tests use injected model responses; a production provider smoke test remains separate evidence from deterministic behavior checks.
