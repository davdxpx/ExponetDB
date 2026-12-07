## Outcome

The migration flow of the round-2 walkthroughs (UXT-1 developer, UXT-4 break-glass, UXT-5 agent) works as the walkthroughs expected. Two bundles applied on staging that touch one table can be promoted together, in staging's order. Validation and plan refusals name the actual finding and the missing value. Each failed statement carries a failure kind that decides whether retry is offered. Rollback plans analyze `down.sql` like an apply plan analyzes `up.sql`.

## Changes

- **Promotion order (UXT-5 N4, D-MIG-6):** when every bundle of a plan is applied, unreverted and with the same checksum, on the evidence target, the plan runs them in that target's apply order, read from the evidence target's live ledger in the same read the evidence rule uses. The lint then accepts that order instead of asking for a `dependsOn` edge that an applied bundle's frozen checksum could not take (`parallel_object_overlap`). Any other plan keeps the graph order and the overlap finding.
- **Validation (UXT-5 N1):** `migration_validate` reports the plan's `execution_role` finding, with the known aliases, for an alias the target does not resolve.
- **Missing execution defaults (UXT-4 F1, UXT-1 N-05):** the manifest issue names `/execution/role` or `/execution/searchPath`; `MIGRATION_MANIFEST_INVALID` takes its remediation from the issue code.
- **Lock risk (UXT-5 N8, D-MIG-7):** every `ADD COLUMN` takes `ACCESS EXCLUSIVE`, so the severity and the production approval stay; the plan gains `facts.lockDetail`, the `migration.lock-risk` message names the statement, lock, relation and why the approval is needed, and the summary gains `strongestLock` with `onNewTable` (UXT-1 N-07).
- **Failure guidance (UXT-1 N-02, N-01; REV-MIG rounds 6 and 7):** `failureKindOf`, one kind per SQLSTATE class (transient, environment, definition, data, unknown); `retry` offered first, last or not at all by kind; a statement timeout is not transient (retry last), a lock timeout is; `MigrationProgress.failureKind` on the wire; each condition has its own name; `verification_failed` names the verify revision as well as the forward fix.
- **Refusal texts (UXT-5 N5, UXT-1 N-09):** `OPERATION_NOT_CANCELABLE` guided by `details.state`; `MIGRATION_ROLLBACK_BLOCKED` by reason (`no_down_sql` names the revision that adds a `down.sql`); new `ErrorGuidance.reasonFrom`.
- **`plan_explain` (UXT-5 N9, merged with AGT):** the top-level `findings` carry `file` and `statementIndex`.
- **Idempotency (UXT-5 N7, D-MIG-8):** a denied plan releases its idempotency key; `releaseIdempotent` expires the key instead of deleting it (the serving role has no DELETE grant; the inline-refusal path had the same latent fault).
- **Rollback plans (UXT-1 N-04; REV-MIG rounds 6 to 8):** the analysis of `down.sql` has its own contract, `RollbackPlanAnalysis` (statements, locks, dropped objects, `rewriteRisk` by relation size); the size read is on its own connection, and a failed read leaves the sizes unknown without blocking the rollback.
- **Re-verification step (UXT-1 N-11):** a re-verification's first step is named `prepare`.

## Database / Control Store bundles

None. No Control Store bundle and no target ledger change.

## Contracts

`c1`, `ls1`, `ac1`, `se1`, `pv1` and `fp1` untouched. Additive: `MigrationProgress.failureKind`, `facts.lockDetail`, the summary's `strongestLock`, `PlanExplanation.findings[].file` and `.statementIndex`, `RollbackMigrationAnalysis`, `RollbackPlanAnalysis`, `ErrorGuidance.reasonFrom`. MCP tools `operation_get`, `operation_list`, `operation_cancel`, `plan_apply`, `migration_verify`, `plan_explain` pinned one above main's pins; catalog digests and replay transcripts re-recorded; the whole served tool list stays under its 220,000-character bound (bound not raised).

## Gates

- check, typecheck (29/29), boundaries, golden:check, golden:history origin/main (144 unchanged, 6 newly pinned; 21 frozen bundles byte-identical), verify:generated, secrets: green
- Unit: application 116, contracts 239, operations 17, migrations-engine 91, migrations 464, policy 142, apps/server 239
- Integration (PostgreSQL 17): migrations-engine 303, operations 64, whole apps/server 561, auth 165, control-store 119
- Verified again by the orchestrating session on this head (`607284af`, main `f335113d` merged): check, typecheck, boundaries, golden:history, verify:generated, secrets; migrations-engine 303, operations 64, apps/server 561 (integration), contracts 239.

## Docs

`04-migrations/dependency-graph.md` §5, `analysis.md`, `failure-and-recovery.md` §1.1 and §3; `02-control-plane/error-model.md`, `operations-engine.md` §5, `policy-engine.md`; `05-mcp/tool-catalog.md`, `05-mcp/resources/migration-authoring.md` (generated); `14-roadmap/maturation/decisions.md` D-MIG-6 to D-MIG-8; `reports/MIG.md`; open-decisions OD-87 and OD-98.

## Rollback

Revert the merge. No Control Store bundle and no target ledger change; stored plans keep their extra fields, which older readers ignore; a plan made under D-MIG-6 binds its order by plan hash and expires within its lifetime.

## Evidence

Engine (`round2.int.test.ts`, PostgreSQL 17): N1 finding and denied plan; N4 production promotes two staging-applied bundles in staging's order (fails without the change), the order comes from the live ledger and not the mirror (fails with the mirror-based planner), the overlap stays when only one bundle is applied on staging; N8 `lockDetail`; PostgreSQL's real `42P01`, `22P02` and a real statement timeout classified definition, data and environment; `strongestLock` on a new versus an existing table; the rollback analysis parsed with `RollbackPlanAnalysisSchema` with and without a failing size read; re-verification steps `prepare`, `verify`. Operations (`locks-idempotency.int.test.ts`): as `exdb_serve`, a released key is reused, a completed key never released. Server (`mcp-lifecycle`, `mcp-agent-tools`): validate, cancel twice, denied plan then corrected plan with the same key and a replay, findings, the walkthrough's request. Independent review REV-MIG rounds 5 to 8: merge.

## Open

- OD-87 and OD-98 were decided on 2026-12-07 under the owner's delegation (OD-87 (b): the promotion stream filtered to the targets a caller reads, implementation follows; OD-98 (a): the approval for `ADD COLUMN` on production stays, as built). The entries are marked decided by the final report's pull request.
- Known limits (MIG.md): applied-but-unverified evidence also orders a plan and drops the overlap finding (such a plan is refused by the evidence rule unless break-glass or a forward fix); `plan_explain` lists per-migration findings, not graph-level ones.
- Web App labels for `failureKind`, `strongestLock`, the `prepare` step and a `down.sql` draft field come with the web lifecycle pull request.
