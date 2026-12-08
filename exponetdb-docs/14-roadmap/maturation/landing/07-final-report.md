## Outcome

The engineering maturation initiative of 2026-12-05 to 2026-12-07 has a final report on `main`. Its decisions, open decisions, review files and status are complete there too, so every claim the report makes can be traced to a record in the repository. The report accepts no gate.

## Changes

- `exponetdb-docs/14-roadmap/maturation/FINAL-REPORT.md` (new):
  - a summary for the owner;
  - every workstream with four separate columns (implemented, tested, independently reviewed, merged), and all pull requests #79 to #111;
  - break-glass in depth, and the approval interruption counts;
  - the agent, UI, security and stability findings;
  - test evidence, process and incidents;
  - the two releases and their rollouts;
  - open owner decisions, follow-ups, and prioritized risks.
- `exponetdb-docs/14-roadmap/maturation/status.md`: brought to its final state (both releases and the landing rows; FINAL as the last row).
- `exponetdb-docs/14-roadmap/maturation/decisions.md`: D-26 to D-32, the open decisions decided by the orchestrating session under the owner's delegation of 2026-12-07 (recorded in `status.md`).
- `exponetdb-docs/00-product/open-decisions.md`: OD-87, OD-94, OD-96, OD-97, OD-98, OD-100 and OD-101 are marked DECIDED, each with its reason.
- `exponetdb-docs/12-operations/versioning.md` §4: one sentence under the trigger table. It states the shipped behavior: `release: now` and `security` count only on a merge that changes a version.
- `exponetdb-docs/14-roadmap/maturation/reviews/`: the latest rounds of REV-BGUI, REV-APR, REV-MIG and REV-WEB1, and REV-CIR. Each was taken over as a file from its review branch; no review branch is merged.

## Database / Control Store bundles

None.

## Contracts

None.

## Gates

- `bun run check`: green
- tooling (`cd tooling && bunx vitest run`): 303 passed
- `bun run golden:history origin/main`: intact against `8cf7c751` (453 vectors unchanged, 21 frozen bundles byte-identical, 150 MCP tool versions unchanged)
- Documentation only; no code, test, bundle or workflow changes.
- Verified again by the orchestrating session on this head (`5e492500`): check, secrets, golden:history, tooling 303 (and boundaries on `db35a892`, the head before this documentation-only commit).

## Docs

The files above. The report marks statements [OBSERVED], [DECIDED], [PLANNED] and [OPEN: OD-n], and attributes statements taken from the orchestrating session.

## Rollback

Revert the merge commit. Documentation only.

## Evidence

- Pull requests, check runs, workflow runs, tags and releases were read with `gh api` (read only).
- The release-1 rollout is quoted from `12-operations/deployments/2026-12-07-reos-01-exponetdb-0.10.7.0.md`.
- Release 2: `exponetdb@0.10.9.0` published 2026-12-08 00:04:21 UTC (release commit `8cf7c751`, exponet-bot, verified signature) after the green `ci` push run 47946660842 of `ac6fab9d`; deployed on `reos-01` on 2026-12-08 from 00:06 to 00:09 UTC, as recorded in `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112). `cli@0.8.0` and `sdk@1.0.0-alpha.2` are still drafts.

## Open

The report's §10 lists the remaining owner decisions and follow-ups. Among them:

- the cut of `cli@0.8.0` (daily schedule or by hand);
- the worker's stop grace period (30 s against 130 s);
- `--liftoff-only`;
- off-host audit export;
- OD-74 to OD-86, OD-90 to OD-93, OD-95 and OD-4-storage;
- the next work package from D-26, D-27, D-28 and D-32.
