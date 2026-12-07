# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

## Release 1 is published (2026-12-07, 21:32 UTC); next: the deploy (Part B)

Checked by the orchestrating session through the GitHub API:

- Release commit `f335113d7c32999d5dd5ed0a04b5a14fda747e76`: `chore(release): exponetdb@0.10.7.0, cli@0.7.0, node-agent@0.8.0 [skip ci]`, by exponet-bot, verified signature. Its only parent is `f678764f`.
- Tags `exponetdb@0.10.7.0`, `cli@0.7.0` and `node-agent@0.8.0` point to it. The three releases are published; `sdk@1.0.0-alpha.2` is still a draft.
- `apps/server/version.json` at the tag reads `0.10.7.0`.
- The release commit changes only version files and changelogs: `Dockerfile` (the `EXPONETDB_VERSION` build argument), `apps/server/version.json`, `apps/server/CHANGELOG.md`, `apps/cli/package.json`, `apps/cli/src/version.ts`, `apps/cli/CHANGELOG.md`, `agent/node/VERSION`, `agent/node/CHANGELOG.md` and `bun.lock` (the CLI's version line).

**For Part B, step 1 (the CI check of the tag's commit):** a release commit is `[skip ci]` by design, so it has no `ci` run of its own. The check that counts is the green `ci` push run of its parent `f678764f` (run 47919421522, `ci-ok` success). That run was the cut's CI gate. Do not stop because the tag commit has no run.

Image: build from `git archive f335113d` (the tag). Check the labels: `org.opencontainers.image.revision` = `f335113d7c32999d5dd5ed0a04b5a14fda747e76`, `org.opencontainers.image.version` = `0.10.7.0`.

Release 2 (rows 5 and 6) carries `release: now` on row 6, which is a counted `feat` merge. Row 7 merges after that cut.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | merged #103 (`a3c0bb8c`) |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | merged #104 (`6905e5de`) |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | merged #105 (`ceae90ce`) |
| 4 | 1 | `fix/maturation-ci-root-causes` | `57e7b74ed816b20883d5ad3d683206cadd434a80` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | merged #106 (`f8c5bcc5`) |
| 4a | 1 | `docs/maturation-release-1-landing` | `f89fc852d70d51e5f3eef8f2b156b93f418062ac` | `docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5` | `04a-landing-status.md` | — (no label; #106 carries `release: now`) | merged #107 (`f678764f`); main `ci` push run 47919421522 green; the manual cut published release 1 (`f335113d`) |
| 5 | 2 | `feat/maturation-migration-authoring` | `607284afc54cf61e79108f1ec0f2c6da20492e2a` | `feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis` | `05-migration-authoring.md` | — | ready, **but merge only after the deploy of release 1 (Part B) is done** |
| 6 | 2 | `feat/maturation-web-lifecycle` | — (after #5) | — | — | `release: now` (set before merging) | not ready |
| 7 | 2 | `feat/maturation-final-report` | — (last, after the release 2 cut; PR numbers and tags filled in) | — | — | — (a `docs` merge; its label would release nothing) | not ready |

Release 1 (rows 1 to 4a): exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0, published 21:32 UTC (release commit `f335113d`). The SDK is cut only by hand, not now.
