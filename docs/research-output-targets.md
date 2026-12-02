# Research and output contract acceptance targets

| Metric | Original baseline | Current implementation | Acceptance target |
| --- | --- | --- | --- |
| Relevance benchmark | 6 synthetic queries | 210 fixed MIRACL dev queries (70 Arabic, 70 English, 70 French), 3,360 candidate passages | At least 200 real dataset queries |
| Deep-search execution | 55 seconds per call | Durable owner-scoped research sessions, explicit revision-fenced advance calls, 7-day retention | Resume research across calls without losing committed evidence |
| MCP output schema coverage | 0 of 32 declared | 38 of 38 tool-specific JSON object schemas | 100% of advertised tools |

The synthetic smoke benchmark remains a fast regression check. The independent MIRACL benchmark has a pinned dataset revision, checksums and per-language baseline metrics. Run the Independent multilingual ranking benchmark workflow for the real-dataset check. The dataset evaluation measures fixed candidate reranking, not live recall or human judgments of new search outputs. MTEB zeros may include unjudged candidates.

Research sessions use explicit calls rather than background execution. Each step retains the underlying bounded tool deadline and all existing concurrency limits. Start/status/advance/cancel/delete and stale revision behavior are covered by runtime tests. The planner is deterministic, with lexical coverage and semantic passage ranking, not proof of factual truth or exhaustive research.

Output schemas are advertised by the real MCP SDK and included in the generated catalog hash. CI requires a nonempty output schema for every advertised tool. Protocol tests validate positive and malformed fixtures through an actual in-memory MCP connection, and check that extra fields remain intact. Provider-owned Tavily metadata, optional upstream fields and explicit compaction variants remain flexible; success contracts describe stable fields and types, not exhaustive schemas of external APIs. MCP error envelopes are exempt from success-schema validation.
