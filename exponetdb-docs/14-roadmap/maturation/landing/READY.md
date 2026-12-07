# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Release 1 waits for a `ci` push run on `main` (2026-12-07, 20:50 UTC)

#106 (`f8c5bcc5`, `release: now`) was merged during a GitHub Actions disruption. GitHub created only a `release` push run for it, queued without jobs since 19:13 UTC, and no `ci` push run. `ci` has no manual trigger, and the train's CI gate needs a successful `ci` push run on the newest non-release commit (versioning.md, CI gate). So no cut has happened yet.

Correction: an earlier version of this note named account billing as the cause. That was wrong. The billing message stands on one workflow of another repository also at 15:39 UTC, while every other job ran, and ExponetDB's CI ran until 18:59 UTC. No billing action is needed for this.

What to do (the owner's request, through the local session):

1. Open row 4a (documentation only, no version effect, no label). Merge it at its verified head once its checks are green.
2. The `ci` push run of that merge is the gate. When it is green, the train cuts automatically, because #106's `release: now` is still pending: release 1 = rows 1 to 4 (plus 4a, which changes no version).
3. Do not set `RELEASE_REQUIRE_CI=false`. Do not deploy before the release exists.
4. Cancel the stale queued runs of 19:13 if they are still queued: release `47899698310` and pr-quality `47899619441`.
5. Release 2 stays rows 5 to 7.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 running |
| 5 | 2 | `feat/maturation-migration-authoring` | `a1fff1de8110b7732ae71506c7a4e1add9d939e5` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | ready |
| 6 | 2 | `feat/maturation-web-lifecycle` | — (after #5) | — | — | — | not ready |
| 7 | 2 | `feat/maturation-final-report` | — (last; PR numbers filled in) | — | — | `release: now` (set before merging) | not ready |

Expected release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0 (the SDK is cut only by hand, not now).
