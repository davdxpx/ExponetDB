## Outcome

The maturation status records how release 1 landed: four pull requests merged at their verified heads. It also records why no release has been cut yet: GitHub created no `ci` push run for `f8c5bcc5` during an Actions disruption, and the release train's CI gate needs one. Merging this documentation-only change gives `main` a new commit, and the green `ci` push run of that commit lets the train cut release 1, since #106's `release: now` is still pending.

## Changes

- `exponetdb-docs/14-roadmap/maturation/status.md`:
  - The landing row: #103 (`a3c0bb8c`), #104 (`6905e5de`), #105 (`ceae90ce`) and #106 (`f8c5bcc5`) merged; the next rows (MIG, WEB-1, FINAL).
  - The CI-ROOT row: merged.
  - A "Release 1" note: the missing `ci` push run, the CI gate left on, the expected versions, and a billing message first taken for the cause, then corrected.
  - The owner's delegation of 2026-12-07, quoted verbatim, with the decisions taken on it (OD-87, OD-94, OD-96, OD-97, OD-98, OD-100, OD-101; D-26 to D-32) and the two-release plan.
  - The gateway deadlock fix (#102) and the session cleanup (#101).

## Database / Control Store bundles

None.

## Contracts

None.

## Gates

- `bun run check`, `bun run boundaries`, `bun run secrets`: green
- `bun run golden:history origin/main`: green (453 vectors unchanged, 21 frozen bundles byte-identical, no MCP pin change)
- tooling: 297 passed
- Only one Markdown file changes; no code, test or workflow.

## Docs

`exponetdb-docs/14-roadmap/maturation/status.md`.

## Rollback

Revert the merge commit. Documentation only.

## Evidence

- The run list of `f8c5bcc5` shows a `release` push run, queued without jobs since 19:13 UTC on 2026-12-07, and no `ci` run.
- The drafts `exponetdb@0.10.7.0`, `cli@0.7.0`, `node-agent@0.8.0` and `sdk@1.0.0-alpha.2` are unpublished.
- The CI gate is described in `exponetdb-docs/12-operations/versioning.md` ("CI gate").

## Open

- The queued `release` run `47899698310` (and the `pr-quality` run `47899619441` of the merged #106) can be cancelled once Actions runs again.
