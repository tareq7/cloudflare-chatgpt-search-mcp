# Production health and quality monitoring

The scheduled GitHub workflow runs every six hours (17 minutes past the hour UTC), and can also be dispatched manually on main. It uses the existing search-mcp-production environment and restricted readiness credential. The GitHub job itself performs no provider searches or inference; it reads numeric diagnostics. A separate Worker cron runs fixed read-only Jina, Tavily and keyless YOU.COM search canaries through existing admission/circuits, with fresh=true and rerank=false. No credit preflight, email or Slack operation is scheduled. The GitHub job also runs the deterministic judged relevance corpus and fails on ranking regressions.

The main Worker must attach the numeric coordinator report to authenticated /release/readiness only:

    const coordinator=env.SEARCH_COORDINATOR.getByName(env.OWNER_ID);
    // After existing readiness identity/schema checks:
    monitoring: await coordinator.monitoringReport()

The readiness credential remains invalid for OAuth, MCP schema, tools and owner authentication. No monitoring data should be added to anonymous /health.

The Worker scheduled handler must call the internal coordinator method, without exposing a new public HTTP endpoint or MCP tool:

    async scheduled(event,env,ctx) {
      ctx.waitUntil(env.SEARCH_COORDINATOR.getByName(env.OWNER_ID).runMonitorProbes());
    }

Configure a six-hourly cron on the existing production Worker while preserving its current bindings/settings. runMonitorProbes uses a persisted 90-second execution lease and a 30-minute minimum interval to fence duplicate cron deliveries. It checks configured keyed providers plus keyless YOU.COM; disabled/missing keyed providers are skipped, and the global kill switch prevents all upstream calls. It uses one fixed public official-documentation query and returns/stores only numeric outcomes and sanitized codes. Its ordinary provider observations/quality counters are recorded through the production coordinator. The persisted last run appears in authenticated diagnostics as scheduled_probes; this is distinct from the zero probes performed while reading the diagnostics.

The report distinguishes configured providers with fresh success, observed failure, stale traffic evidence (over 24 hours), no observations, and unconfigured providers. Stale and unobserved evidence is unknown, not healthy and not proof of an outage. Provider status describes the most recent ordinary or scheduled network operation; it does not establish answer quality.

Passive quality compares today plus yesterday against the preceding seven complete UTC days, separately for each provider, category and language. Both windows require at least ten outcomes; empty-rate and latency comparisons additionally require ten appropriate observations. These heuristic thresholds produce errors:

- Error share at least 25%, up by at least 20 percentage points.
- Empty-result share at least 50%, up by at least 30 percentage points.
- Mean latency at least two seconds, at least double its baseline, and up by at least one second.

A missing/low-volume baseline is insufficient_data. These metrics do not measure search relevance, factual truth, or coverage. Provider circuit failures and quality regressions fail the workflow and emit fixed-code GitHub annotations. Scheduled canary failures fail the GitHub monitor; missing or more-than-eight-hour-old canary evidence emits a warning. Every GitHub run retains a numeric JSON artifact for 14 days and writes the job summary. Credentials and raw queries, URLs, result bodies, and provider error messages are excluded.

Cache policy uses short TTLs for multilingual temporal intent and explicit date/time filters; existing stable technical searches retain the six-hour TTL. Jina reranks now share the same bounded cache and single-flight path, with the selected model, full documents and all arguments already included in the owner/configuration-bound cache digest. Fresh bypasses both cache and single-flight. Partial/error outputs and Brave-derived evidence are never persisted. Page and OCR arguments remain in the existing canonical digest, so page extractions cannot collide.

Verification commands:

    node --test tests/monitoring-upgrades.test.mjs tests/cache-policy.test.mjs
    node --test tests/runtime/coordinator.test.mjs
    node --test

Dispatch the monitor after deployment to verify the actual environment credential, restricted endpoint, generated report and workflow. A checked-in schedule alone is not evidence of a completed production monitoring run.
