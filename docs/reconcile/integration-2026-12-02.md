# v1.13 bundle reconciliation

Base: uploaded bundle head `b7395f8fa413a81728e0603e86240252adc0503c`, based on main `5194b50c2e82a3ac077765d1fd0cbc55f5a4794a`.

- PR #67 was merged into the integration branch. PRs #71–#76 are integrated as ordinary merges, preserving the specialist branch ancestry. They reconcile #64–#66 and #68–#69.
- Preserve native PDF safe-subset validation, existing tools, client-bound owner sessions, secret-isolated release builds, and the bundle's research orchestration and batch-read behavior.
- Expose page-date provenance and row truncation metadata in schema revision 9; reject challenge pages on cached page results and orchestrator target selection.
- Stabilize the PDF cancellation test: trigger the outer abort after the real native timeout is armed rather than racing a zero-delay timer against successful parsing.
- **Deferred:** provider-level cache remains inactive until entitlement/key separation, exact query identity, bounded writes and cache-hit behavior are independently proven. Existing tool-level cache remains active. Internal `max_steps` is not exposed as an MCP input until a shared request-level attempt/time budget is verified (a search can consume 32 attempts, two batch-read steps up to 32 more). No new AI/browser bindings, overlapping aliases, paid APIs, or live provider workflows. Robots enforcement is not implemented; no claim is made that it is.
- Release maintenance is intentionally fail-closed, not a deployment bypass. A kill switch of `1` blocks release and is reported distinctly from invalid configuration. No production mutation is performed by this integration.

See `PR69-disposition.md` and `PR69-coordination-interface.md` for the alternative implementation review. The latter is an agent handoff, not proof that deferred interfaces were activated.
