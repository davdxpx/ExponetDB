# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Release 2 is published (2026-12-08, 00:04 UTC); next: row 7 and the deploy

- **exponetdb 0.10.9.0** is published. Release commit `8cf7c751eda51f3daf9e7eb70122f12a4a820f5a` by exponet-bot, verified, parent `ac6fab9d` (#111). It changes only `Dockerfile`, `apps/server/CHANGELOG.md` and `apps/server/version.json` (0.10.9.0).
- Its CI gate was the green `ci` push run 47946660842 of `ac6fab9d`. The release commit is `[skip ci]`, so for the deploy's CI check, count that parent run (as for release 1).
- **cli 0.8.0 is still a draft.** #111's `release: now` counts only for exponetdb (per-component rule). Either let the daily cut at 04:17 UTC release it (`RELEASE_HOLD` must stay `false`), or cut it by hand now: workflow `release`, `command` = `cut`, `components` = `cli`, dry run first. The SDK stays a draft.
- **Deploy (Part C):** exponetdb 0.10.9.0 as for 0.10.7.0. Build the image from `git archive 8cf7c751`. The labels are `org.opencontainers.image.revision` = `8cf7c751eda51f3daf9e7eb70122f12a4a820f5a` and `org.opencontainers.image.version` = `0.10.9.0`.
  - Release 2 adds no Control Store bundle (#110 and #111 add none), so `control-store status` should show nothing pending. Still take the dump and run the migration step as the card says.
  - The node agent stays 0.8.0.
- **Row 7** (the final report) becomes ready once the tags are written into it and its head is verified here. It is documentation only and carries no label.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 green; the manual cut published release 1 (`f335113d`) |
| 5 | 2 | `feat/maturation-migration-authoring` | `607284afc54cf61e79108f1ec0f2c6da20492e2a` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | merged #110 (`11ec1afe`) |
| 6 | 2 | `feat/maturation-web-lifecycle` | `52d8627ddccadc13f80b1a28aef43eb292f662dc` | `feat(web): lifecycle actions, honest refusals and permission-aware navigation in the Web App` | `06-web-lifecycle.md` | `release: now` (set before merging) | merged #111 (`ac6fab9d`, 23:40 UTC); release 2 is cut after its main `ci` push run |
| 7 | 2 | `feat/maturation-final-report` | `5e492500915477f3f5f17ba6f4f27cc6929fa009` | `docs(maturation): final report of the maturation initiative and its records` | `07-final-report.md` (updated) | — (documentation only; no label) | **ready** at this new head (records the 0.10.9.0 rollout of #112). #113 updates itself with the push; merge #112 first, then #113 at this head once green. Then edit #113's body to the updated `07-final-report.md` |

Release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0, published 21:32 UTC (release commit `f335113d`). The SDK is cut only by hand, not now.
