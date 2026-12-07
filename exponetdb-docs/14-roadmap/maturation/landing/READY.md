# Landing queue of the maturation initiative

Kept by the orchestrating session; read by the owner's local session, which opens, merges and releases.
**Merge a branch only when its PR head equals the verified head below.** A row without a verified head
is not ready. This branch (`release/maturation-landing`) is never merged.

| # | Release | Branch | Verified head (full SHA) | PR title | PR body | Labels to add | State |
|---|---|---|---|---|---|---|---|
| 1 | 1 | `feat/maturation-break-glass-ui` | `73d4011e05b0adfe3f8cf3aedd6e930370217a5f` | `fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints` | `01-bg-ui.md` | — | ready |
| 2 | 1 | `feat/maturation-approvals` | `38682e662d2b977a0926a4e04b0d5af9c01da9be` | `feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry` | `02-approvals.md` | — | ready |
| 3 | 1 | `feat/maturation-access-lifecycle` | `c9494a05ab2e39c0499884cb74a161d1ff5f18f4` | `feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows` | `03-access.md` | — | ready |
| 4 | 1 | `fix/maturation-ci-root-causes` | `68fc026d4c6a5346ec741e9f963bce6126f7ba2c` | `test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs` | `04-ci-root.md` | `release: now` (set before merging) | ready |
| 5 | 2 | `feat/maturation-migration-authoring` | — (last main merge after #4) | — | — | — | not ready |
| 6 | 2 | `feat/maturation-web-lifecycle` | — (after #5) | — | — | — | not ready |
| 7 | 2 | `feat/maturation-final-report` | — (last; PR numbers filled in) | — | — | `release: now` (set before merging) | not ready |

Expected release 1: exponetdb 0.10.7.0, cli 0.7.0, node-agent 0.8.0 (the SDK is cut only by hand, not now).
