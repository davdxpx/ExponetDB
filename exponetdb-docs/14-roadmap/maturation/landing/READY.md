# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Release 1 is published and deployed; next: release 2 (2026-12-07, 23:00 UTC)

- Release 1 (exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0; release commit `f335113d`) is deployed on reos-01. Record: #108 (`87c18206`). Node agent 0.8.0 on reos-db-01: #109 (`ddab23ea`).
- **Now (the owner asked to bring everything onto `main`):** open rows 5 and 6 together, so both PRs run CI in parallel.
  - Merge row 5 first, then row 6, each at its verified head, once its checks are green.
  - Both merge cleanly into `ddab23ea`. Row 6 contains row 5's head `607284af`, so it needs no new head after row 5 lands.
  - Add `release: now` to row 6 before merging it. It is a `feat` merge and is counted for exponetdb, so the label releases.
- When the `ci` push run of row 6's merge is green, the train cuts release 2 automatically. Verify it as in release 1: the exponet-bot commit, the tags, and the SDK still a draft.
  - If the cut does not happen, use a manual cut as for release 1, with the components the drafts show.
- Row 7 (the final report, documentation only, no label) becomes ready after the cut, once the release 2 tags are written into it. Then deploy release 2 (Part C), as for release 1.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 green; the manual cut published release 1 (`f335113d`) |
| 5 | 2 | `feat/maturation-migration-authoring` | `607284afc54cf61e79108f1ec0f2c6da20492e2a` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | merged #110 (`11ec1afe`) |
| 6 | 2 | `feat/maturation-web-lifecycle` | `52d8627ddccadc13f80b1a28aef43eb292f662dc` | `feat(web): lifecycle actions, honest refusals and permission-aware navigation in the Web App` | `06-web-lifecycle.md` | `release: now` (set before merging) | **ready now** at this head: it merges cleanly into `11ec1afe` (checked: the merge only adds the 0.10.7.0 deployment record); no further merge of main is needed. Add `release: now`, then merge once green |
| 7 | 2 | `feat/maturation-final-report` | — (last, after the release 2 cut; PR numbers and tags filled in) | — | — | — (a `docs` merge; its label would release nothing) | not ready |

Release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0, published 21:32 UTC (release commit `f335113d`). The SDK is cut only by hand, not now.
