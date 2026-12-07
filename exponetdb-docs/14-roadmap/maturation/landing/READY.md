# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Blocked (2026-12-07, 20:40 UTC): GitHub Actions starts no job

Since 19:13 UTC no Actions job starts in this repository. The release run of `f8c5bcc5` is queued without jobs, and no `ci` push run exists for `f8c5bcc5`. A job in another repository of the same account names the reason: "The job was not started because recent account payments have failed or your spending limit needs to be increased." Only the owner can fix this, under GitHub Settings, Billing and plans (payment method, or the Actions spending limit).

What follows from it:

1. Release 1 has not been cut. The cut needs a green `ci` push run on the newest commit of `main` (versioning.md, CI gate). `f8c5bcc5` has no such run, and none can be started for it afterwards: `ci` has no manual trigger.
2. Do not set `RELEASE_REQUIRE_CI=false` for this. Do not deploy before a release exists.
3. Once jobs start again: cancel the stale queued runs of 19:13 if they are still queued (release run `47899698310`, pr-quality run `47899619441`). Then open row 5 and merge it at its verified head once its checks are green. The `ci` push run of that merge is the CI gate. When it is green, the train cuts automatically, because #106's `release: now` is still pending. **Release 1 therefore contains rows 1 to 5.** Row 5 adds no Control Store bundle and no new setting, so the deploy (Part B) does not change.
4. Release 2 is then rows 6 and 7.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 5 | 1 | `feat/maturation-migration-authoring` | `a1fff1de8110b7732ae71506c7a4e1add9d939e5` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | ready |
| 6 | 2 | `feat/maturation-web-lifecycle` | — (after #5) | — | — | — | not ready |
| 7 | 2 | `feat/maturation-final-report` | — (last; PR numbers filled in) | — | — | `release: now` (set before merging) | not ready |

Expected release 1 (rows 1 to 5): the drafts read exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0 before row 5; row 5 may raise a draft, so check the drafts after it merges and before the cut. The SDK is cut only by hand, not now.
