# Report of workstream REL: release train, pull-request process, labels, issue forms, CI

| | |
|---|---|
| Workstream | REL (session under the orchestrating session `session_01LmQmg8gLiqSdebuY1cBSWF`) |
| Branch | `feat/maturation-release-process` (no pull request opened; the orchestrating session opens it) |
| Base | `6e01db9` (decisions D-13 to D-16) on `main` `f7e630c4`; `origin/main` (`ba7e293b`, #79) merged in after the review |
| Design frame | [D-13 to D-16](../decisions.md) |
| State | **IMPLEMENTED, TESTED LOCALLY, INDEPENDENTLY REVIEWED (REV-REL: merge after fixes; every P1 and P2 finding resolved, §7), NOT EXECUTED on GitHub**: no workflow of this branch has run on GitHub yet; nothing was applied to the repository (no tags, releases, labels, environments, secrets or rulesets) |

## 1. What exists

| Deliverable | Where | Document |
|---|---|---|
| Release train (components, version rules, bundling, drafts, cuts, hold, CI gate, verified API commit with retry, tags, releases, interrupted-cut recovery, bootstrap, plan) | `tooling/release/{semver,conventional,components,files,train,git,github,main}.ts`; `bun run release …` | [`12-operations/versioning.md`](../../../12-operations/versioning.md) |
| Release workflow | `.github/workflows/release.yml` | versioning.md §5 |
| Node agent version file | `agent/node/VERSION` (0.7.1); `packaging/build.sh` reads it when no version is given | versioning.md §2 |
| PR checks (labels, title, sections, provenance, frozen history, stacked, constitution exception line, one updated comment) | `tooling/pr/{quality,main}.ts`; `.github/workflows/pr-quality.yml` (job `PR checks`) | [`12-operations/pull-requests.md`](../../../12-operations/pull-requests.md) §3 |
| Labels (74) and their sync on change, weekly and by hand | `.github/labels.yml`, `tooling/pr/labels.ts`, `.github/workflows/label-sync.yml` | pull-requests.md §4 |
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

In this order ([`versioning.md` §9](../../../12-operations/versioning.md#9-owner-steps-in-this-order)):

1. Merge settings: merge commits only, default message "pull request title".
2. Install exponet-bot (Contents read/write, Issues read, Pull requests read,
   Actions read, Metadata read).
3. Before the merge: environment `release` with deployment branches limited
   to `main`, variable `BOT_CLIENT_ID`, secret `BOT_APP_KEY` (the preflight
   refuses to run without the protected environment).
4. `main` green (after #79).
5. Merge; at once `release` → `bootstrap` on the merge commit, dry run first.
6. Set `RELEASE_TRAIN=on` (until then the automatic runs stop, green, with a
   notice; manual runs work).
7. Run `label-sync` once (74 labels; none deleted without `prune`).
8. After a first cut by the app: apply the ruleset (`rulesets/main.json`,
   replace `EXPONET_BOT_APP_ID`).
9. Optionally enable Dependabot alerts (no pull requests).

## 4. Decisions taken inside the frame (for review)

- Start versions are the ones in the tree: exponetdb 0.2.0, cli 0.6.0,
  node-agent 0.7.1 (the version deployed on 2026-11-05), sdk 1.0.0-alpha.1.
- The SDK is a component but cut only by hand (pre-release, not published);
  a pre-release only counts its last number up.
- While 0.x, `breaking` raises the minor; the label `major: <component>` is
  the only way to 1.0.0 (on a pre-release it ends the pre-release);
  `breaking: <component>` narrows a breaking change.
- Immediate cuts release the automatic components with a pending urgent
  merge, derived from all pending merges (not from the triggering event).
- A lockfile change counts only through the changed packages of a
  component's run-time closure; root `package.json` and tsconfig files do
  not count.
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
| `bunx vitest run` in `tooling` (incl. the new `release-train`, `release-cli`, `pr-quality`, `workflows` tests) | 280 passed (after the review and re-review fixes) |
| `apps/cli`: `vitest run test/foundation.test.ts` | 38 passed |
| `bun run check` (Biome) | green, 2493 files |
| `bun run typecheck` (turbo, 29 tasks) | green |
| `bun run boundaries` | green (every action pinned to a full SHA) |
| `bun run secrets` | green (3507 files) |
| `bun run golden:check`, `golden:history origin/main` | green |
| `bun run golden:history 6e556f6…` | **not run**: the commit is not in this shallow clone (environment, not a change) |
| `bun run verify:generated`, `bun run third-party` | green |
| actionlint v1.7.7 over every workflow, with shellcheck 0.11.0 | clean (one SC2209 in the new preflight fixed) |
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

## 6. Open (after the review)

- First real run on GitHub (REV-REL P2-7): the draft pull request runs `ci`,
  `pr-quality` and the workflow lint; after the merge, one draft, one dry-run
  cut and one real cut.
- Attaching the node agent archive (`build.sh` output) to its GitHub release
  is manual **[PLANNED]**.
- Each release run records a deployment of the environment `release`
  (GitHub's behavior; documented in versioning.md §5).
- Labels are read at the cut (REV-REL P3-2, by design): a label added to a
  closed pull request changes the next cut. Freezing labels at merge time
  stays a possible follow-up.
- Within the `release-cut` group a pending manual cut can still be replaced
  by a newer pending cut; it then shows as cancelled and is run again by hand
  (versioning.md §5).

## 7. Review REV-REL and resolution

Review: `exponetdb-docs/14-roadmap/maturation/reviews/REV-REL.md` (branch
`feat/maturation-review-rel`), verdict "merge after fixes".

| Finding | Resolution | Where |
|---|---|---|
| P1-1 shared concurrency group: a pending immediate (security) cut can be cancelled | **Fixed.** Drafts (`release-drafts`) and cuts (`release-cut`) are separate groups; an immediate cut is derived from every pending urgent merge, so whichever cut run survives releases it; a drafts run never re-creates a draft for a version a cut just tagged. "Never cancelled" claims corrected in versioning.md §5 and ci.yml | `release.yml`, `train.ts` `decideCut`, `main.ts` `refreshDrafts` |
| P1-2 merges recognized only by the subject `<title> (#N)` | **Fixed.** Each first-parent commit is attributed through `GET /commits/{sha}/pulls` (`merge_commit_sha`); its title and labels count. A change touching a component without an attributable pull request is a workflow warning in every run and a **Warning** line in the draft, never a collapsed "not counted". Merge settings added to the owner steps | `main.ts` `withPullRequests`, `train.ts` `classify`, `unattributed`, `renderWarnings` |
| P2-1 tag created but release not published: release lost, draft deleted | **Fixed.** A tagged release commit without a published release is finished by the next cut; drafts are matched by tag name, and a draft whose tag exists is never reused or deleted | `main.ts` `buildPlan`, `pendingDrafts`, `publish` |
| P2-2 `version: major` on `1.0.0-alpha.1` gives `2.0.0`, and applies to every touched component | **Fixed.** `major: <component>` replaces `version: major` (per component); on a pre-release it ends the pre-release (`1.0.0`); `breaking: <component>` narrows `!`/`breaking` | `semver.ts`, `train.ts`, `labels.yml` |
| P2-3 root `package.json`/`bun.lock` release image and CLI for tooling changes | **Fixed (decided).** Root files are no component paths; a `bun.lock` change counts per changed package entry, only for components whose run-time closure (resolved in `bun.lock`) contains it; tsconfig files do not count | `components.ts` `parseLock`, `lockClosure`; `git.ts` `lockKeys` |
| P2-4 fallback refused by a ruleset reported as "main kept moving" | **Fixed.** After a 422/409 the train reads `main`; unchanged means a rule: red with GitHub's message and the fallback hint, no retry | `main.ts` `cut` |
| P2-5 provenance: false positives on product names, false negative on commit bodies | **Fixed.** One attribution set for title, description and commits; product names and `claude.ai/oauth/…` allowed; "written by Claude" in a commit body is red | `quality.ts` `ATTRIBUTION` |
| P2-6 red runs until the bootstrap; environment auto-created unprotected | **Fixed.** A preflight job (no environment) refuses a missing environment or one that allows more than `main`; automatic triggers run only with `RELEASE_TRAIN=on` | `release.yml` `preflight` |
| P2-7 no workflow has run on GitHub; actionlint without shellcheck | **Partly.** actionlint now ran with shellcheck 0.11.0 (one SC2209 fixed). The first GitHub run needs the pull request (the orchestrating session opens it) | — |
| P2-8 the CI gate blocks every cut while `main` is red | **Documented** (versioning.md §4 and owner step 4); no code change, by the orchestrator's decision | `versioning.md` |
| P3-1 titles unescaped; drafts matched by body text | **Fixed.** Titles escaped (`<`, `>`, `&`, `@`, backticks, newlines); drafts matched by tag name | `train.ts` `escapeText`, `main.ts` |
| P3-2 labels read at cut time | **Accepted** (by design; follow-up possible, §6) | — |
| P3-3 `security` sticky after a retitle | **Fixed** as a warning that says what the label still does (also for `breaking`) | `quality.ts` |
| P3-4 required checks are self-attesting | **Documented** (pull-requests.md §7) | — |
| N-1 (re-review) a direct push with a conventional subject counts without a warning | **Fixed.** With a token, a commit no merged pull request made is unattributed (warning, not counted) | `train.ts` `classify` (`lookedUp`), `main.ts` |
| N-2 (re-review) the preflight reports every API error as "environment does not exist" | **Fixed.** Only HTTP 404 means missing; other failures print GitHub's message | `release.yml` `preflight` |
| N-3 (re-review) a parallel drafts run can re-draft a just-published release | **Fixed.** Every draft update or deletion re-reads the release (`GET /releases/{id}`) and its tag first and is skipped unless it is still a draft without a tag; updates never send `draft` | `main.ts` `refreshDrafts`, `github.ts` `getRelease` |
| N-4 (re-review) one pulls call per pending commit | **Documented** (versioning.md §3) | — |
| Go fuzz "context deadline exceeded" on #80 | **Left unchanged.** `go help testflag` (Go 1.24) describes `-fuzzminimizetime` as the duration of each minimization attempt and does not say that the coordinator's deadline error comes from minimization or that the flag prevents it; without that justification ci.yml is not changed | — |
| P3-5 ruleset path in pr-quality.yml; lowercase exception line; version tag overwritten; deployment noise; build.sh override; `%`/CR escaping | **Fixed**, except the deployment records (documented): comment corrected, case-insensitive check, publish-image refuses a published version tag, build.sh refuses a release version other than `VERSION`, workflow command escaping | `pr-quality.yml`, `quality.ts`, `publish-image.yml`, `build.sh`, `main.ts` |

## 8. Four-part version of exponetdb (owner decision of 2026-12-06)

Ordered through the orchestrating session; REOSA could not be read in this
session (attaching it was refused again), so the rules come from the order,
which states them in full.

| Item | Where |
|---|---|
| MAJOR.MAJORFEATURE.FEATURE.PATCH for `exponetdb`, counted per pull request in merge order; `cli`, `node-agent`, `sdk` unchanged SemVer | `tooling/release/fourpart.ts`, `scheme.ts`, `train.ts` (`fourPartStep`, `pendingFor`) |
| Label `major-feature` (read at the cut, unlike REOSA); `version: minor` = at least a major feature; breaking = major feature; MAJOR only by `major: exponetdb` | `train.ts`, `.github/labels.yml` (75 labels), PR template, PR checks warning on a non-`feat` title |
| Version source `apps/server/version.json` (`0.9.5.1`), `Dockerfile` ARG in step; `apps/server/package.json` is `0.0.0`; the bundler refuses a malformed version | `components.ts`, `apps/server/scripts/bundle.ts` |
| Legacy base `exponetdb@0.2.0` → 0.9.5.1 (one-time table); #81 to #95 with `major-feature` on #89 → 0.10.4.0 (unit test over the real titles) | `components.ts` `legacyBases`, `tooling/test/release-train.test.ts` |
| `bun.lock` workspace versions of `cli` and `sdk` written by a cut (a stale lock after a release was a latent defect) | `files.ts` `bun-lock-workspace` |
| REST `Installation.version` stays SemVer (projection MAJOR.MAJORFEATURE.FEATURE); the exact value is the new optional `releaseVersion` (additive; OpenAPI and SDK regenerated). Released CLIs keep working: a test runs CLI 0.6.0's validation (a frozen verbatim fixture from `05996307`, compared with the originals where the commit is present, so shallow clones pass too) on the new answer. The Web App and the CLI show `releaseVersion`; the CLI never compares it with its SemVer. (A first version widened `version` itself, which would have broken released CLIs; changed after the orchestrator's review.) | `packages/application` `installationVersions`, `packages/contracts/src/rest/resources.ts`, `apps/cli/src/cli/*`, `apps/web/.../installation-page.tsx`, `packages/application/test/installation-version.test.ts` |
| `publish-image` accepts only `exponetdb@<four parts>` and checks `version.json` | `.github/workflows/publish-image.yml` |
| Docs | `versioning.md` §2, §3a; `decisions.md` D-14, D-16; `pull-requests.md` §3, §4 |
