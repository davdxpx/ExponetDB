<!--
The title is the changelog entry: `<type>(<scope>)!: <description>`
(types: feat, fix, perf, security, revert, refactor, docs, test, ci, build,
chore, style; `!` or the label `breaking` for an incompatible change).
A `feat` that opens its own functional area (a new product area or Web App
surface, not just a bigger feature) gets the label `major-feature`: the
ExponetDB version then counts MAJORFEATURE+1 (versioning.md §3a). The session
that opens the pull request may set it; the owner removes it on disagreement.
The PR checks fill the labels and keep one comment with their findings
(exponetdb-docs/12-operations/pull-requests.md). A draft needs only a valid
title and clean provenance; "Ready for review" needs the sections below.
Write "None." where a section does not apply.
-->

## Outcome

<!-- Required. What is true after the merge that was not before, in one or two sentences. -->

## Changes

<!-- Required. The changes by area; name the documents updated with the behavior. -->

## Database / Control Store bundles

<!-- New bundles (ULID_slug), additive only; frozen bundles never change. Target ledger effects. -->

## Contracts

<!-- packages/contracts: frozen versions (c1, ls1, ac1, se1, pv1, fp1) untouched? Additive change or a new version (ADR)? Regenerated artifacts committed? -->

## Gates

<!-- Required. The commands run and their results, e.g.
- bun run check: green
- bun run typecheck: green
- bun run test: 1234 passed
- bun run test:integration (PostgreSQL 16, 17, 18): green
- bun run boundaries, secrets, golden:history origin/main: green
Say what was not run and why. -->

## Docs

<!-- Documents changed with the behavior ([OBSERVED]/[DECIDED]/[PLANNED] marks); open decisions touched (OD-n). -->

## Rollback

<!-- Required. How to go back: revert the merge, a forward fix, a down.sql (never automatic), a node agent downgrade. -->

## Evidence

<!-- Tests that prove the claims (real PostgreSQL where PostgreSQL behavior matters), screenshots, lab runs. -->

## Open

<!-- Follow-ups as issues (#n, form "Follow-up"); waivers with expiry. -->

<!-- Only if a constitution article is deviated from (security articles have no exception path):
Constitution-Exception: C-<n>: <reason>; expires: <date or wave>; ADR: <link>
-->
