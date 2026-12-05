# Report of workstream REL: release train, pull-request process, labels, issue forms, CI

| | |
|---|---|
| Workstream | REL (session under the orchestrating session `session_01LmQmg8gLiqSdebuY1cBSWF`) |
| Branch | `feat/maturation-release-process` (no pull request opened; the orchestrating session opens it) |
| Base | `6e01db9` (decisions D-13 to D-16) on `main` `f7e630c4` |
| Design frame | [D-13 to D-16](../decisions.md) |
| State | **IMPLEMENTED, TESTED LOCALLY, NOT EXECUTED on GitHub**: no workflow of this branch has run on GitHub yet; nothing was applied to the repository (no tags, releases, labels, environments, secrets or rulesets) |

## 1. What exists

| Deliverable | Where | Document |
|---|---|---|
| Release train (components, version rules, bundling, drafts, cuts, hold, CI gate, verified API commit with retry, tags, releases, interrupted-cut recovery, bootstrap, plan) | `tooling/release/{semver,conventional,components,files,train,git,github,main}.ts`; `bun run release …` | [`12-operations/versioning.md`](../../../12-operations/versioning.md) |
| Release workflow | `.github/workflows/release.yml` | versioning.md §5 |
| Node agent version file | `agent/node/VERSION` (0.7.1); `packaging/build.sh` reads it when no version is given | versioning.md §2 |
| PR checks (labels, title, sections, provenance, frozen history, stacked, constitution exception line, one updated comment) | `tooling/pr/{quality,main}.ts`; `.github/workflows/pr-quality.yml` (job `PR checks`) | [`12-operations/pull-requests.md`](../../../12-operations/pull-requests.md) §3 |
| Labels (67) and their sync on change, weekly and by hand | `.github/labels.yml`, `tooling/pr/labels.ts`, `.github/workflows/label-sync.yml` | pull-requests.md §4 |
| PR template | `.github/pull_request_template.md` | pull-requests.md §3 |
| Issue forms (bug, feature, open decision, follow-up, tech debt, security hardening, ops), blank issues off, private reporting link | `.github/ISSUE_TEMPLATE/` | pull-requests.md §6 |
| CI: `ci-ok` aggregate, `changes` (docs-only skip of heavy jobs), `workflows` (pinned actionlint, labels.yml), Bun download cache | `.github/workflows/ci.yml`, `tooling/ci/changes.ts` | pull-requests.md §5 |
| publish-image with an optional release tag (`exponetdb@<version>` → `:<commit>` and `:<version>`), still manual | `.github/workflows/publish-image.yml` | versioning.md §8 |
| Proposed ruleset for `main` (not applied) | `exponetdb-docs/12-operations/rulesets/main.json` | pull-requests.md §7 |
| CLAUDE.md Git rule (exponet-bot only for releases; PR titles are changelog entries; labels and checks; no hand-edited versions), CONTRIBUTING pointer | `CLAUDE.md`, `CONTRIBUTING.md` | — |
| Doc index, pointer from the contract versioning document | `exponetdb-docs/README.md`, `01-architecture/versioning.md` §4 | — |

### What is better than REOSA's train

REOSA could not be attached in this session (the tool call to attach it was
refused), so the comparison rests on the facts given in the workstream
brief, not on a reading of REOSA's code.

| REOSA (as briefed) | ExponetDB |
|---|---|
| one release per merge | merges bundle into a pending release per component; daily cut, `release: now`/`security` at once, manual cut of chosen components |
| missing base tag: exit 3, green run, no releases | missing base tag: red run with the explanation and the `release bootstrap` command; a version file edited by hand is red too |
| `major-feature` must be set before the merge | labels are read at the cut (`breaking`, `version: major`, `version: minor`, `security`, `changelog: skip`) |
| labels synced only when labels.yml changes | synced on change, every Monday and by hand (dry run, prune) |
| German texts | English everywhere |
| — | pending versions visible as drafts at all times; hold by variable or issue; CI gate; interrupted cut finishes itself; problems of one component do not block the others but keep the run red; `release plan` locally |

## 2. How to use it

- See the next cut: `bun run release plan` (needs the tags locally:
  `git fetch --tags`; with `GITHUB_TOKEN` and `GITHUB_REPOSITORY` it also reads
  labels and the hold).
- Cut by hand: Actions → `release` → command `cut`, `components` (e.g.
  `cli,node-agent` or `all`), first with `dry_run`.
- Release at once after a merge: label the pull request `release: now` (or
  `security`) before the merge; the cut follows the green CI run on `main`.
- Hold: open an issue labeled `release: hold` or set `RELEASE_HOLD=true`.
- Publish the image of a release: Actions → `publish-image`, input
  `release` = `exponetdb@<version>`.

## 3. Owner steps (none was done here)

1. Install exponet-bot on `davdxpx/ExponetDB` (Contents read/write, Issues
   read, Pull requests read, Actions read, Metadata read).
2. Environment `release`: no required reviewers, deployment branch `main`;
   variable `BOT_CLIENT_ID`, secret `BOT_APP_KEY`.
3. After the merge of this branch: `release` → `bootstrap` on the merge commit
   (`components` `all`, first with `dry_run`). Until then every release run is
   red with the explanation (by design).
4. Run `label-sync` once by hand (creates the 67 labels; existing labels are
   updated, none deleted without `prune`).
5. Apply the ruleset (`rulesets/main.json`, replace `EXPONET_BOT_APP_ID`).
   Before that, the `github.token` fallback can move `main`; after it, only the
   app can.
6. Optionally enable Dependabot alerts (no pull requests; pull-requests.md §8).

## 4. Decisions taken inside the frame (for review)

- Start versions are the ones in the tree: exponetdb 0.2.0, cli 0.6.0,
  node-agent 0.7.1 (the version deployed on 2026-11-05), sdk 1.0.0-alpha.1.
- The SDK is a component but cut only by hand (pre-release, not published);
  a pre-release only counts its last number up.
- While 0.x, `breaking` raises the minor; the label `version: major` is the
  only way to 1.0.0.
- Immediate cuts release only the components the urgent merge touches.
- Cuts require a green `ci` push run of the newest non-release commit
  (`RELEASE_REQUIRE_CI=false` switches it off, with a warning).
- Path rules come from the run-time workspace closure (`dependencies`,
  `peerDependencies`); tests and changelogs never count.
- No CODEOWNERS and no Dependabot/Renovate pull requests (bot authors conflict
  with D-16 and the provenance check); reasons in pull-requests.md §8.
- Docs-only skip keeps the TypeScript job (its tests read the documentation);
  `node-runbook.md` and `THIRD_PARTY_NOTICES.md` count as code.
- The proposed ruleset requires `ci-ok` and `PR checks` from GitHub Actions
  (`integration_id` 15368), merge commits only, zero approvals, resolved
  threads, not strict.
- `apps/cli/test/foundation.test.ts` pinned `0.6.0`; it now reads
  `CLI_VERSION`, otherwise the first CLI release would have broken `main`.
  `SDK_VERSION` in `packages/sdk/src/client.ts` is a version file of the SDK.

## 5. Tests and results (local, 2026-12-05)

| Command | Result |
|---|---|
| `bunx vitest run` in `tooling` (incl. the new `release-train`, `release-cli`, `pr-quality`, `workflows` tests) | 267 passed |
| `apps/cli`: `vitest run test/foundation.test.ts` | 38 passed |
| `bun run check` (Biome) | green, 2493 files |
| `bun run typecheck` (turbo, 29 tasks) | green |
| `bun run boundaries` | green (every action pinned to a full SHA) |
| `bun run secrets` | green (3507 files) |
| `bun run golden:check`, `golden:history origin/main` | green |
| `bun run golden:history 6e556f6…` | **not run**: the commit is not in this shallow clone (environment, not a change) |
| `bun run verify:generated`, `bun run third-party` | green |
| actionlint v1.7.7 over every workflow | clean |
| `agent/node/packaging/build.sh` without a version | builds 0.7.1 from `agent/node/VERSION` |
| `bun run release plan` on this clone | red as designed: no base tags yet, with the bootstrap hint |
| simulation on a scratch clone with base tags 12 merges back | plan and `cut --dry-run` show bundled minor releases with grouped changelogs |

The release-cli tests drive the train end to end against a throwaway git
repository (bare origin and clone) and an in-memory GitHub: bootstrap; a
bundled cut with a 422 retry, a security label read at the cut, the verified
commit without author, tags, releases with "Latest" only for exponetdb, and
the SDK left as a draft; the CI gate; the hold; `release: now`; the fallback
author; an interrupted cut; a version edited by hand; a missing base tag.

Not tested: any run on GitHub (workflows, the app token, the API calls
against the real service, rulesets). The integration tests, browser, image,
Go and host jobs were not run here (no code they exercise changed except the
CLI test above and `build.sh`'s default version).

## 6. Open

- First real run after the merge (owner steps 1 to 4); then check one draft,
  one dry-run cut and one real cut.
- Attaching the node agent archive (`build.sh` output) to its GitHub release
  is manual **[PLANNED]**.
- Each release run uses the environment `release` and so records a
  deployment entry in the repository's environments view; if that is noise,
  the owner can drop the environment and keep the two credentials as
  repository variable and secret (the workflow then needs only
  `environment:` removed).
