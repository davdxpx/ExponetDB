# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Release 1: cut it by hand now (2026-12-07, 21:40 UTC)

`main` is `f678764f` (#107) with a green `ci` push run (47919421522). The automatic cut run 47923110704 that followed was green, but it cut nothing: "no cut: no pending merge asks for an immediate release (`release: now`, `security`)".

Cause: the train honors `release: now` only on a merge that changes a component's version (a fix, feature or breaking change; `tooling/release/train.ts`, `p.counted.some(isUrgent)`). #106 is `test(testkit)`, so it counts for no component, and its label releases nothing. Putting the label there was the orchestrating session's mistake. versioning.md §5 does not say this, so a follow-up adds one sentence to it.

What to do:

1. Run the workflow `release` by hand on `main` with `command` = `cut`, `components` = `exponetdb,cli,node-agent`, first with `dry_run` = true. Do not use `all`: it includes the SDK, which is cut only by hand and not now.
   - Expected from the dry run: exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0.
   - The CI gate holds: `f678764f` has a green `ci` push run.
   - A manual cut ignores the hold.
2. If the dry run shows those versions, run it again with `dry_run` = false. Then check:
   - the `chore(release): … [skip ci]` commit by exponet-bot on `main`;
   - the tags `exponetdb@0.10.7.0`, `cli@0.7.0`, `node-agent@0.8.0`;
   - the three published releases, with `sdk@1.0.0-alpha.2` still a draft.
3. Then the deploy (Part B of the local session prompt), from `exponetdb@0.10.7.0`.
4. The stale queued run of 19:13 (release `47899698310`) can be cancelled.

Release 2 (changed): `release: now` goes on **row 6** (WEB-1, a `feat`), not on row 7. Row 7 (FINAL) is `docs(...)`, and its label would release nothing. It merges after the cut, with the release 2 tags filled in.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 green; the automatic cut released nothing (see above) |
| 5 | 2 | `feat/maturation-migration-authoring` | `a1fff1de8110b7732ae71506c7a4e1add9d939e5` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | ready |
| 6 | 2 | `feat/maturation-web-lifecycle` | — (after #5) | — | — | `release: now` (set before merging) | not ready |
| 7 | 2 | `feat/maturation-final-report` | — (last, after the release 2 cut; PR numbers and tags filled in) | — | — | — (a `docs` merge; its label would release nothing) | not ready |

Expected release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0 (the SDK is cut only by hand, not now).
