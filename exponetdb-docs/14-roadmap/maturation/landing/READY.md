# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Landing complete (2026-12-08, 00:31 UTC)

Every row is merged:
- Release 1: exponetdb 0.10.7.0, cli 0.7.0 and node-agent 0.8.0, deployed (#108, #109).
- Release 2: exponetdb 0.10.9.0, deployed (#112).
- The final report: #113.

What is left for the owner's local session:

- **cli 0.8.0** is still a draft. It is cut by the daily run at 04:17 UTC while `RELEASE_HOLD` is `false`, or by hand (`release`, `cut`, `components` = `cli`, dry run first).
- Optional: #113's PR description still shows the first body. The updated one is `07-final-report.md`; it changes the Evidence and Open lines. Editing it is cosmetic: the merged files are correct.
- Follow-ups are in the final report §10.

This branch stays unmerged and can be deleted once the owner has no more use for it.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 green; the manual cut published release 1 (`f335113d`) |
| 5 | 2 | `feat/maturation-migration-authoring` | `607284afc54cf61e79108f1ec0f2c6da20492e2a` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | merged #110 (`11ec1afe`) |
| 6 | 2 | `feat/maturation-web-lifecycle` | `52d8627ddccadc13f80b1a28aef43eb292f662dc` | `feat(web): lifecycle actions, honest refusals and permission-aware navigation in the Web App` | `06-web-lifecycle.md` | `release: now` (set before merging) | merged #111 (`ac6fab9d`, 23:40 UTC); release 2 is cut after its main `ci` push run |
| 7 | 2 | `feat/maturation-final-report` | `5e492500915477f3f5f17ba6f4f27cc6929fa009` | `docs(maturation): final report of the maturation initiative and its records` | `07-final-report.md` (updated) | — (documentation only; no label) | merged #113 (`f9e8c25d`, 00:30 UTC), after #112 (`80e1852c`) |

Release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0, published 21:32 UTC (release commit `f335113d`). The SDK is cut only by hand, not now.
