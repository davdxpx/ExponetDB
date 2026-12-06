# REV-REL: adversarial review of workstream REL (release train, PR process, CI)

| | |
|---|---|
| Reviewer | REV-REL (independent session under the orchestrating session) |
| Reviewed | `feat/maturation-release-process` at `cfdbcb7` (8 commits on top of `origin/xolo/eloquent-archimedes-17t124`, which is now in `main` as `ba7e293b`, #79) |
| Change set | `git diff origin/xolo/eloquent-archimedes-17t124...cfdbcb7`: 43 files, +5674 −16 |
| Frame | decisions D-13 to D-16, [REL report](../reports/REL.md), [`versioning.md`](../../../12-operations/versioning.md), [`pull-requests.md`](../../../12-operations/pull-requests.md) |
| Date | 2026-12-05 |

## Verdict: merge after fixes

The design is sound and the code is careful in most places: no
`pull_request_target`, the `workflow_run` path is gated on `event == 'push'`
and `head_branch == 'main'`, every untrusted value reaches the shell only
through `env:`, every action is pinned to a full SHA, `ci-ok` cannot turn
green on a failed, cancelled or wrongly skipped job, the docs-only classifier
fails safe, a missing base tag is red, `updateRef` never forces, and the
tests, Biome, types, boundaries, secrets and actionlint are green locally.

It should not merge as is, for two reasons that defeat the train's own
promises ("security releases at once", "never silent"):

1. **P1-1**: the shared `release` concurrency group cancels a *pending*
   immediate (security) cut whenever another push to `main` queues behind it.
   GitHub cancels pending runs in a group even with
   `cancel-in-progress: false`; `main`'s own CI history shows it happening.
2. **P1-2**: the train recognizes a merge only by its first-parent subject
   `<title> (#N)`. That depends on a repository setting that is neither
   documented in the owner steps nor enforced; when it does not hold, merges
   are silently "Not counted" (a collapsed `<details>` in the summary), and
   the run stays green.

Also before merge: let the new workflows run once on GitHub (P2-7, none of
them has ever executed) and fix the P2 findings or record them as accepted
follow-ups. P3 findings can follow.

## Findings

Legend: **CONFIRMED** = reproduced or proven by the code path plus evidence;
**PLAUSIBLE** = follows from the code and documented GitHub behavior, not
reproduced against GitHub.

### P1-1 · Pending release runs are cancelled: an immediate (security) cut can be lost · CONFIRMED

- **Where**: `.github/workflows/release.yml:57-60` (`concurrency: group: release, cancel-in-progress: false`), shared by the `push` (drafts), `workflow_run` (immediate cut), `schedule` (daily cut) and `workflow_dispatch` events.
- **Scenario**: merge X labeled `security` lands; CI of X finishes; its `workflow_run` cut queues while a `drafts` run of a later merge Y is in progress (or a cut is running). Merge Z is pushed: its `drafts` run queues. GitHub keeps at most one pending run per concurrency group and **cancels the older pending run** ("any existing pending job or workflow in the same concurrency group will be canceled", GitHub Actions concurrency docs). The immediate cut of X is cancelled (grey, not red); nothing retries it. The security release waits for the daily cut, up to 24 h, and only if nothing holds it then. The same can cancel a pending `schedule` cut or a manual `cut`.
- **Evidence**: the identical pattern on `main`'s CI group (`ci-refs/heads/main`, `cancel-in-progress: false` since VC-018): run for `4c761cba` (#70) queued 2026-11-04 21:50:29 behind the in-progress `17b9afd9` run and was **cancelled** at 21:50:42, 1 s after `cce2ee05` queued (`gh api repos/davdxpx/exponetdb/actions/runs?event=push&branch=main`). `versioning.md:155-156` and the workflow comment ("never cancelled: a cut in flight finishes") claim otherwise.
- **Also**: the same mechanism means a `main` commit can lose its CI run, so `ci.yml`'s "every commit on main keeps its own result" is not true either, and the `workflow_run` of an urgent merge whose CI run was cancelled as pending never fires (no `success`).
- **Fix**: do not let drafts runs displace cuts. Options: (a) a separate group for drafts (`release-drafts`), and have drafts skip a component whose `<component>@<next>` tag already exists (so a drafts run racing a cut cannot re-create a draft for a just-published version); (b) on every run, after planning, also act on any urgent merge since the last cut (look at the labels of pending merges for `release: now`/`security` whose CI is green) so that whichever run survives performs the immediate cut; (b) makes the cut independent of which run GitHub keeps. Correct the "never cancelled" claims in `versioning.md` §5 and `ci.yml`.

### P1-2 · Merges are recognized only by the merge subject; a wrong subject is silently ignored · CONFIRMED

- **Where**: `tooling/release/git.ts:76-95` (`%s` of first-parent commits), `tooling/release/train.ts:50-58` (`parseTitle(change.subject, { merge: true })`, failure → `ignored`), `tooling/release/main.ts:118-134` (labels only via `(#N)` in the subject), `train.ts:308-318` (ignored changes rendered only inside `<details>`).
- **Scenario**: the train needs the merge commit subject to be `<PR title> (#N)`. That holds only while the repository setting `merge_commit_title = PR_TITLE` is set (it is today) and nobody edits the message in the merge dialog. With the GitHub default (`Merge pull request #N from owner/branch`), or an edited message, or a direct push, every such merge is classified "not a Conventional Commit title", contributes nothing, and the run ends green with "nothing pending" or a smaller version. Labels (`breaking`, `security`, `release: now`) are not read for it either, so an urgent merge is never urgent.
- **Evidence**: `git log --first-parent origin/main` (70 commits): **34** subjects are `Merge pull request #N from …` (#1 to #34), i.e. the setting was changed at some point and is not enforced by anything in this change set. `gh api repos/davdxpx/exponetdb` today: `merge_commit_title: PR_TITLE, merge_commit_message: BLANK, allow_squash_merge: true, allow_rebase_merge: true`. Neither `versioning.md` §9 nor `pull-requests.md` mention the setting (`grep -i "commit message\|PR_TITLE" …` finds nothing). The proposed ruleset restricts the method to `merge` but cannot set the message. `GitHub.pullsOfCommit` (`github.ts`, "The pull requests whose merge produced a commit") exists but is never called.
- **Fix**: resolve the pull request of each first-parent commit through `GET /commits/{sha}/pulls` (already implemented) and use its title and labels; fall back to the subject only without a token. Make a first-parent commit that touches a component's shipped paths and cannot be attributed to a pull request with a valid title a **warning in the run and the draft**, or red for a cut. Add the setting (`merge_commit_title=PR_TITLE`, squash and rebase off) to the owner steps.

### P2-1 · Interrupted cut after the tag but before the release: the release is lost · CONFIRMED (by code path)

- **Where**: `tooling/release/main.ts:552-557` (per component: `createRef` tag, then `publish`), `main.ts:163-205` (`interrupted` only when the version file is newer than the newest reachable tag), `main.ts:245-260` (`refreshDrafts` deletes drafts of components with nothing pending).
- **Scenario**: the release commit lands and `exponetdb@0.3.0` is tagged; `publish` (PATCH of the draft) fails (5xx, rate limit, timeout). The run is red. Next run: the newest reachable tag is now `exponetdb@0.3.0`, the version file agrees, nothing is pending, so it is not "interrupted"; `refreshDrafts` **deletes** the still-draft release. Result: a tag without a GitHub release, no error, and the changelog text survives only in `CHANGELOG.md`.
- **Fix**: treat "tag `<c>@<v>` exists on a release commit but no published release with that tag" as interrupted as well (`listReleases` is already loaded), and never delete a draft whose `tag_name` already exists as a tag; publish it instead.

### P2-2 · `version: major` on a pre-release skips 1.0.0, and applies to every component the PR touches · CONFIRMED

- **Where**: `tooling/release/semver.ts:94-97` (`forceMajor` checked before the pre-release branch), `tooling/release/train.ts:86,122` (the label is per change, applied to every component the change touches).
- **Evidence**: `bump(parseVersion('1.0.0-alpha.1'), 'none', { forceMajor: true })` → `2.0.0` (ad-hoc script importing `semver.ts`). The SDK is `1.0.0-alpha.1`.
- **Scenario**: the owner labels the PR that should make ExponetDB `1.0.0` with `version: major`. The PR also touches `packages/contracts` (shipped in exponetdb, cli and sdk): the next cut makes exponetdb `1.0.0`, cli `1.0.0` and, on the next manual SDK cut, sdk `2.0.0` (skipping the 1.0.0 the pre-release was heading for).
- **Fix**: on a pre-release, `forceMajor` means "leave the pre-release" (`1.0.0-alpha.1` → `1.0.0`) or is refused; and scope the label to components (`version: major` + a component label, or `version: major:exponetdb`), or refuse a cut when a `version: major` merge touches more than one component without an explicit choice.

### P2-3 · Root `package.json` and `bun.lock` release the image and the CLI for tooling changes · CONFIRMED

- **Where**: `tooling/release/components.ts:47-55,69` (`bun.lock`, `package.json` in `extraPaths` of `exponetdb` and `cli`).
- **Evidence**: `release plan` on a simulated history (tags at `2c6634a`, head `cfdbcb7`; commands below) lists `**tooling:** release train with bundled, per-component versions` under **Features** of both *ExponetDB 0.2.0 → 0.3.0* and *CLI 0.6.0 → 0.7.0*, only because that commit added two scripts to the root `package.json`.
- **Scenario**: any `fix(deps): bump vitest`, `feat(tooling): …` or a new root script cuts a new image and CLI with nothing shipped changed, and the user-facing changelog lists tooling work. Conversely, the root files that do shape the image build (`tsconfig.base.json`, `tsconfig.react.json`, `biome.json` is not) are not counted.
- **Fix**: drop root `package.json` (or count only its `workspaces`, `overrides`, `patchedDependencies`), and count `bun.lock` only when the diff changes an entry reachable from the component's run-time closure (or accept that and label lockfile-only PRs `changelog: skip`). Decide `tsconfig.base.json`/`tsconfig.react.json` deliberately.

### P2-4 · The `github.token` fallback under the ruleset is retried as "main moved" and reported wrongly · PLAUSIBLE

- **Where**: `tooling/release/main.ts:532-546` (`422`/`409` from `updateRef` → "main moved while cutting", retry up to 5 times), final error `main.ts:565-567` "main kept moving; gave up after 5 attempts".
- **Scenario**: ruleset applied, app not installed (or `BOT_CLIENT_ID` unset): `PATCH git/refs/heads/main` with `github.token` is refused by the rules (GitHub answers 422 "Repository rule violations found"). The train re-plans five times, creates five orphan commits, and ends with "main kept moving", hiding the real cause; `versioning.md` §6 promises "red until the app is installed", which is true but with the wrong explanation.
- **Fix**: retry only when `getRef('heads/main')` actually differs from the planned head; otherwise surface the response body (the rule names) and, for `RELEASE_IDENTITY=fallback`, say that the ruleset forbids the fallback.

### P2-5 · Provenance check: false positives on legitimate product text, false negative on commit messages · CONFIRMED

- **Where**: `tooling/pr/quality.ts:219-227` (`\bClaude\b`, `claude\.(?:ai|com)`, `\bAnthropic\b` in title and description), `quality.ts:230-237` (commit messages checked only for trailers and links).
- **Evidence** (`evaluate()` on sample payloads, ad-hoc script): title `fix(mcp): Claude Desktop sends no resource parameter` → **red**; description quoting the CIMD URL `https://claude.ai/oauth/mcp-oauth-client-metadata` → **red**; description "Anthropic changed the redirect URI" → **red**. These are product facts: `exponetdb-docs/05-mcp/client-matrix.md:20-21` documents exactly those client URLs, so MCP work will hit this. Meanwhile a commit message body "Written by Claude in a session" → **green**, although CLAUDE.md forbids "Claude" in commit messages.
- **Fix**: match attribution, not names: `Co-Authored-By:` trailers, `Generated with [`, `🤖`, `claude.ai/code`, `session_[0-9A-Za-z]{8,}`, assistant e-mail addresses, and apply the same set to commit messages; allow product references (`claude.ai/oauth/…`, "Claude Desktop", "Claude Code" as an MCP client) or downgrade name-only hits to warnings.

### P2-6 · Merging turns `main` red on every push, every CI completion and every night until the owner bootstraps · CONFIRMED (by design; acceptable only with the order below)

- **Where**: `release.yml:25-33` (push, workflow_run, schedule), `tooling/release/git.ts:113-125` (no base tag → problem → exit 1). The bootstrap cannot precede the merge (`agent/node/VERSION` exists only from the merge commit on, `versioning.md` §7).
- **Evidence**: `bun run release plan` on the real repository: four "has no base tag on main" errors, exit 1.
- **Also**: if the environment `release` does not exist when the first run starts, GitHub **creates it** without any deployment-branch policy; a `BOT_APP_KEY` later added to it is then available to `workflow_dispatch` runs from any branch (whose workflow file a writer controls), unless the owner adds the `main`-only policy.
- **Fix / owner order**: create the environment `release` with "deployment branches: `main`" **before** merging; merge; run `bootstrap` (dry run, then real) within minutes on the merge commit. Alternatively gate the three automatic triggers on a variable (e.g. `vars.RELEASE_TRAIN != ''`) that the owner sets after the bootstrap, so the red runs are a deliberate state rather than noise.

### P2-7 · None of the new workflows has ever run on GitHub · CONFIRMED

- **Evidence**: `gh api repos/davdxpx/exponetdb/actions/runs?branch=feat/maturation-release-process` → `total_count: 0`; no pull request exists for the branch. Locally `actionlint` passes, but `shellcheck` is not installed here (installing it was not permitted in this session), so actionlint skipped every `run:` script; the `ubuntu-24.04` runners have shellcheck, so the `workflows` job may report findings that were not seen here. `ci-ok`, `changes`, `PR checks` and the cache steps are unexercised.
- **Fix**: open the pull request (draft) so `ci`, `pr-quality` and `actionlint` with shellcheck run on GitHub before the merge, and check one `ci-ok` result for a docs-only change and one for a code change.

### P2-8 · The CI gate blocks every automatic cut while `main` is red, which is the normal state today · CONFIRMED

- **Where**: `tooling/release/main.ts:350-374`.
- **Evidence**: `ci` push runs on `main` concluded `failure` for 12 of the 14 commits from `e6f4c77c` (2026-11-03) to `f7e630c4` (2026-11-17), the other two `cancelled`; `ba7e293b` (#79, "green CI on main again") was still running at review time.
- **Scenario**: every daily and immediate cut is red until `main` is green; the only escape is `RELEASE_REQUIRE_CI=false`, which then releases untested commits for as long as it is set. Also a merge shortly before 04:17 makes that night's cut red ("in_progress").
- **Fix**: none in code required; state in the owner steps that #79 must have made `main` green before the train is enabled, and let the schedule cut fall back to the newest commit with a green run (a cut of an older head) instead of being red when the newest run is merely in progress.

### P3-1 · PR titles go unescaped into changelogs, release bodies and the draft matching · PLAUSIBLE

- **Where**: `tooling/release/train.ts:141-155` (`entryLine`), `main.ts:227-243,251-254` (drafts found by the body marker `<!-- exponetdb-release-train:draft:<id> -->`).
- **Scenario**: a merged title containing `<!-- exponetdb-release-train:draft:sdk -->` makes the ExponetDB draft also match the SDK; `refreshDrafts` for `sdk` then updates or deletes it. Titles with `@user` ping people from every release; HTML or link syntax renders in `CHANGELOG.md`. Titles are reviewed by the owner, hence P3.
- **Fix**: escape `<`, `>`, `@` and backticks in entries; find drafts by `tag_name` prefix `<component>@` plus `draft: true`, not by body text.

### P3-2 · Labels are read at cut time, not merge time · CONFIRMED (by design)

`main.ts:118-134` reads labels of every pending merged PR at each cut. Anyone with triage rights can add `version: major`, `breaking`, `security` or `changelog: skip` to a closed PR and change the next cut. The REL report lists this as a feature; with one owner the risk is small. Fix: freeze labels at merge (record them in the drafts run of the merge push) or ignore label events after `merged_at`.

### P3-3 · `security` label is sticky after a retitle · CONFIRMED

`tooling/pr/quality.ts:310-311,405`: a PR first titled `security: …` gets the label `security`; after a retitle to `fix: …` the label stays, so the merge is still urgent (immediate cut, "Security" section). Fix: remove a sticky label the check itself added when its reason is gone (track it in the comment), or warn.

### P3-4 · `ci-ok` and `PR checks` are self-attesting · PLAUSIBLE (inherent)

A pull request can edit `ci.yml`, `tooling/ci/changes.ts`, `tooling/pr/quality.ts` or add another workflow with a job named `ci-ok`/`PR checks`; the required checks (context name + GitHub Actions app) are then satisfied by its own code. Inherent to `pull_request` checks; mitigation is review of `.github/` and `tooling/` changes (risk label `high` already covers `.github/workflows/`). Mention it in `pull-requests.md` §7.

### P3-5 · Smaller defects

- `.github/workflows/pr-quality.yml:6` names `.github/rulesets/main.json`; the file is `exponetdb-docs/12-operations/rulesets/main.json`. CONFIRMED.
- `tooling/pr/quality.ts:391-397`: only lines starting exactly with `Constitution-Exception:` are validated; `constitution-exception: …` passes unchecked (sample `constitutionLowercase` green). CONFIRMED.
- `publish-image.yml`: the version tag `:<version>` is overwritten by every re-run with a fresh build; no check that the tag does not exist yet. CONFIRMED by reading.
- `release.yml:75`: every push to `main` creates a deployment record for environment `release` (drafts are not deployments); noise in the deployments view. CONFIRMED by GitHub behavior of `environment:`.
- `agent/node/packaging/build.sh:19`: an explicit version argument still overrides `VERSION`, so a binary can be labeled differently from its tag; refuse a differing argument or drop it.
- `tooling/release/main.ts:83`: the `::error::` workflow command escapes `\n` but not `%` and `\r` (GitHub's escaping rules); a message with `%0A` in a title renders a fake line break. Cosmetic.

## Areas checked without a finding

- **Workflow security**: no `pull_request_target`; `workflow_run` job gated on `event == 'push'`, `conclusion == 'success'`, `head_branch == 'main'` (a fork branch named `main` cannot reach the environment); every input, title and SHA reaches `run:` through `env:` and is quoted; `persist-credentials: false` everywhere; the token for `git fetch` goes through `GIT_CONFIG_*` env, not argv or logs; job permissions are minimal per job (`release`: contents write, issues/PR/actions read; `pr-quality`: PR/issues write; `label-sync`: issues write); the app key exists only in environment `release` (subject to P2-6); every action pinned to a full SHA (`bun run boundaries` green); `[skip ci]` on the release commit stops the push-triggered `ci` and `release` runs, and no CI run means no `workflow_run` loop.
- **`ci-ok`**: needs all ten jobs; `always()`; only `success` or (`skipped` and `heavy == false` for heavy jobs) pass; `changes`, `workflows`, `typescript` may never skip; a missing `heavy` output defaults to `true`; a push to `main` always yields `heavy=true`.
- **Docs-only detection**: `git diff --name-only --no-renames base...head` lists both sides of a rename and deleted files; anything outside `exponetdb-docs/`, top-level `*.md` (except `THIRD_PARTY_NOTICES.md`), issue forms, PR template and `labels.yml` counts as code; `node-runbook.md` counts as code; an empty diff runs everything. No heavy-job test reads `exponetdb-docs/` at run time (only comments reference it).
- **Release mechanics**: `updateRef` with `force: false`; tag creation after the commit; bootstrap refuses to move an existing tag; version files are rewritten as text (only the literal), the Dockerfile `ARG` must agree; drafts never publish; manual cuts refuse components with nothing pending; SemVer precedence and 0.x rules match `versioning.md` §3 (except P2-2).

## Title parser over `main`'s history

`git log --first-parent origin/main -n 80 --format=%s` gives 70 subjects (the whole first-parent history):

| | count |
|---|---|
| subjects with a `(#N)` suffix (real PR titles, #35 to #78) | 36 |
| of those, rejected as PR titles by `parseTitle` | **2** (both too long: 104 and 110 characters; #43, #37) |
| legacy subjects `Merge pull request #N from …` (#1 to #34) and `Initial commit` | 34 (rejected; ignored as merges, see P1-2) |

So the title rule would have blocked 2 of 36 (5.6 %) recent real titles, both justifiably. No false rejects on scope or type syntax.

## Commands run

| Command | Result |
|---|---|
| `bash tooling/dev/cloud-session.sh` | ready (two local PostgreSQL targets) |
| `cd tooling && bunx vitest run` | 16 files, **267 passed** |
| `bun run check` | Biome: 2493 files, no findings |
| `bun run typecheck` | 29/29 tasks successful |
| `bun run boundaries` | "boundaries hold (44 components modeled …)" |
| `bun run secrets` | "no secrets in 3508 tracked files" |
| `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.7` | exit 0 (**without shellcheck**, not installed; see P2-7) |
| `bun tooling/pr/labels.ts check` | "labels.yml: 67 labels" |
| `bun run release plan` (real repository, no tags) | 4 errors "has no base tag on main", exit 1 (red as designed) |
| `release plan` on a clone with tags at `2c6634a` and `origin/main` = `cfdbcb7` | exponetdb 0.2.0 → 0.3.0 (9), cli 0.6.0 → 0.7.0 (7), node-agent 0.7.1 → 0.8.0 (3), sdk 1.0.0-alpha.1 → 1.0.0-alpha.2 (5); tooling commit counted for exponetdb and cli (P2-3) |
| `parseTitle` over 70 first-parent subjects | see the table above |
| `evaluate()` over 12 sample PR payloads | 4 provenance reds on legitimate or attribution text, 1 false green (P2-5); retitle/scope/revert-button cases red as intended |
| `bump('1.0.0-alpha.1', forceMajor)` | `2.0.0` (P2-2) |
| `gh api …/actions/runs?event=push&branch=main` | 12 of 14 main runs failed, 2 cancelled (P1-1, P2-8) |
| `gh api …/actions/runs?branch=feat/maturation-release-process` | 0 runs (P2-7) |
| `gh api repos/davdxpx/exponetdb` | `merge_commit_title: PR_TITLE`, squash and rebase allowed (P1-2) |
| `git merge-tree --write-tree origin/main HEAD` | merges cleanly onto `ba7e293b` |

Nothing was applied to the repository: no pull request, tag, release, label,
environment or setting was created or changed.

## What the owner must do after the fixes (in this order)

1. Set the merge settings: merge commits only, merge commit title = pull request title (P1-2).
2. Install exponet-bot (Contents read/write, Issues read, Pull requests read, Actions read).
3. Create the environment `release` with deployment branches limited to `main`, the variable `BOT_CLIENT_ID` and the secret `BOT_APP_KEY`, **before** the merge (P2-6).
4. Make sure `main` is green after #79 (P2-8).
5. Merge; immediately run `release` → `bootstrap` on the merge commit, `components=all`, dry run first.
6. Run `label-sync` once by hand.
7. Apply the ruleset (replace `EXPONET_BOT_APP_ID`) only after a first cut by the app has worked (P2-4).

## Addendum: re-review of d0c3ddc

| | |
|---|---|
| Reviewed | `feat/maturation-release-process` at `d0c3ddc`; the fix commits `3854f56`, `a9a39c4`, `d0c3ddc` on top of the merge of `main` (`34baa7c`); diff `34baa7c..d0c3ddc` (20 files, +1188 −358) |
| Resolution table | [REL report §7](../reports/REL.md) |
| GitHub | PR #80 (draft) at `d0c3ddc`: check runs read with `gh api`, nothing written |
| Date | 2026-12-05 |

### Final verdict: merge (once PR #80's own checks are green)

Every P1 and P2 finding is fixed or deliberately documented, and the fixes
hold up under the scenarios below. The fixes introduced no new P1 or P2.
Four new P3 points remain (below); none of them blocks the merge. Merge
conditions that are not code:

1. **PR #80's `PR checks` is red, correctly.** Its description carries the
   session footer, so the check reports "a link to an assistant session" and
   "a 'generated with' badge" (check run 145829372626). This is a true
   positive. The description must lose the footer before the merge, or the
   owner decides otherwise. Every session-opened PR will hit the same rule.
2. `ci-ok` and the TypeScript job of PR #80 were still running at the time of
   this addendum; they must finish green.
3. The owner steps of `versioning.md` §9 in that order: environment first,
   then the merge, the bootstrap, and `RELEASE_TRAIN=on`.

### The original findings, checked

| Finding | Status | Evidence |
|---|---|---|
| P1-1 pending cut cancelled | **Fixed.** | `release.yml`: job-level groups `release-drafts` (cancel-in-progress) and `release-cut` (never cancels a running cut). A drafts run can no longer displace a cut. A pending cut replaced by a newer pending cut loses nothing: `decideCut` (`train.ts`) now derives the immediate cut from every pending counted merge with `release: now`/`security`/`security:` instead of the triggering SHA. The schedule cut also cuts urgent merges. **Cut twice?** No: once cut, the base tag moves and the merge is no longer pending; `[skip ci]` keeps the release commit from producing a `workflow_run`. |
| P1-2 attribution by subject | **Fixed.** | `withPullRequests` (`main.ts`) resolves each first-parent commit through `GET /commits/{sha}/pulls` and keeps the PR whose `merge_commit_sha` is the commit and that is merged. Real run with a token: #60 to #78 are attributed with links; the two non-PR merges of the simulated history (`34baa7c`, `96c4d10`) appear as **warnings** in the run and in the plan or draft body, not in a collapsed block. Squash merges are covered through `merge_commit_sha`. With several PRs per commit, only the PR whose merge made the commit counts. Rate: one call per first-parent commit per run (cached per run); fine for the installation token, see N-4 for `github.token`. |
| P2-1 tagged but unpublished | **Fixed.** | `buildPlan` marks a base tag on a release commit without a published release as interrupted; `finishInterrupted` publishes it (it reuses a draft with that tag name). Drafts are matched by `tag_name`; a draft whose tag exists is never reused or deleted (`pendingDrafts`). |
| P2-2 major label | **Fixed.** | `major: <component>` per component; `bump(1.0.0-alpha.1, forceMajor)` now gives `1.0.0` (`semver.ts`); `breaking: <component>` narrows `!`. Tests cover both. |
| P2-3 root files | **Fixed.** | Root `package.json`/`bun.lock` are no component paths. A `bun.lock` diff becomes `bun.lock#<key>` per changed package entry and counts only for components whose run-time closure (resolved in `bun.lock`) contains it. Spot checks on real commits: `af94830c` (hono, @hono/node-server, seroval, cross-spawn) gives `exponetdb` only; `0e23af0e` (zod, undici, fast-uri) gives `exponetdb,cli`. The simulated plan no longer lists the release-train tooling commit for ExponetDB or the CLI. |
| P2-4 422 under a ruleset | **Fixed.** | After 422/409, `getRef(heads/main)` decides: unchanged gives red with GitHub's message and the fallback hint, without a retry or orphan commits; moved gives a re-plan. |
| P2-5 provenance | **Fixed, consistent with CLAUDE.md.** | One `ATTRIBUTION` set for title, description and every commit message: assistant or bot `Co-Authored-By`, `Claude-Session:`, `claude.ai/code`, session ids, the assistant e-mail address, "generated with" badges, "written by Claude". Product names and `claude.ai/oauth/…` pass. Confirmed on GitHub: PR #80's footer is caught. |
| P2-6 red before bootstrap, unprotected environment | **Fixed.** | The preflight job (no environment, `actions: read`) stops green with a notice unless `RELEASE_TRAIN=on`. On every event it refuses a missing `release` environment or one whose deployment branches are anything but `branch:main`. Hence no job with `environment: release` can create the environment. See N-2 for the error text. |
| P2-7 never ran on GitHub | **Fixed for CI and PR checks.** | PR #80: "Workflows and labels (actionlint)" **success** on the runner (with shellcheck), "Changes" success, labels written (`area: …`, `risk: high`, `size: XL`, `type: feat`), the single comment written. `release.yml` itself cannot run before the merge (push, schedule and `workflow_run` on `main`). Its first real run is the owner's `workflow_dispatch` `plan`. |
| P2-8 CI gate vs red `main` | **Documented** (orchestrator's decision). | Acceptable: fails closed. |
| P3-1 to P3-5 | Fixed or documented as listed in REL §7. | `escapeText`, tag-name draft matching, sticky-label warnings, case-insensitive exception line, `publish-image` refuses an existing version tag, `%`/CR escaping. |

### New or remaining points (all P3)

- **N-1 · Direct pushes with a conventional subject count silently. CONFIRMED.** A first-parent commit without a pull request whose subject parses (`feat: …`) counts on its subject, without labels and without a warning. Only an unparseable subject is "unattributed". In the simulated plan, `e966cad` and `a9a39c4` (no PRs) are counted for node-agent with a commit link. REL §7 suggests every change without an attributable PR warns, and the orchestrator's brief expected a warning. Impact is small: under the ruleset only exponet-bot can push, and its commits are release commits. Fix: mark every commit without a PR as unattributed (still counted if its subject parses, but listed in the warning block), or correct the claim. Rebase merges (forbidden by the ruleset) would count the non-last commits on their own subjects next to the PR title.
- **N-2 · Preflight reports every API failure as "does not exist". PLAUSIBLE.** `release.yml` preflight: `gh api …/environments/release 2>/dev/null` failing for any reason (403 from a token permission, rate limit, 5xx) yields "the environment does not exist". It fails closed, which is right, but the text misleads. Whether `actions: read` is enough for the two environment endpoints is not verifiable before the merge. Fix: print the HTTP status. The owner's first `workflow_dispatch` `plan` proves it.
- **N-3 · Drafts and cuts now run in parallel. PLAUSIBLE, self-healing.** A drafts run that read the releases before a concurrent cut published `<c>@<v>` can still PATCH that release back to `draft: true`. Its `getRef(tags/…)` check narrows the window but does not close it. The next cut's interrupted detection (tagged release commit, no published release) republishes it, so nothing is lost for good. Also, a skip-path cut and a drafts run can both create a draft; the next run deletes the extra. Fix if wanted: let `publish` create a new release and delete the draft afterwards, so a drafts PATCH can only hit a draft.
- **N-4 · Calls per run grow with the pending range. PLAUSIBLE.** `GET /commits/{sha}/pulls` runs for every first-parent commit since each component's base, on every push (drafts) and every CI completion. The manual-only SDK can accumulate a long range. With the `github.token` fallback (1000 requests/hour) a long unreleased SDK range and frequent merges could hit the limit. With the app token this is not a concern. Fix: cache by SHA across runs (e.g. in the draft body) or stop at the newest tag of any component for shared commits.
- A manual `cut` of chosen components that replaces a pending immediate cut in `release-cut` releases only the chosen components. An urgent merge of another component then waits for the next CI success or the daily cut. This is noted only; manual cuts are deliberate.

### Commands run (addendum)

| Command | Result |
|---|---|
| `git diff 34baa7c..origin/feat/maturation-release-process` | read in full for `.github/workflows/`, `tooling/release/*`, `tooling/pr/quality.ts` |
| `cd tooling && bunx vitest run` (worktree at `d0c3ddc`) | 277 passed, 1 failed: TC-050 model evals, which runs vitest inside `apps/server` whose `node_modules` the worktree lacked (environment, not the change); the release, PR-quality and workflow suites: **86 passed** |
| `bunx biome check tooling .github` | clean |
| `release plan` on a clone with tags at `2c6634a`, head `d0c3ddc`, with and without a read token | exit 0; attribution and warnings as in the table; tooling commit no longer counted for ExponetDB and the CLI |
| `changedPaths` and `componentsForPaths` on real lockfile commits | `af94830c` gives exponetdb; `0e23af0e` gives exponetdb, cli; `383852a3` (vite) gives exponetdb |
| `gh api …/commits/d0c3ddca/check-runs` | actionlint **success**, Changes success, host scenarios and backup lab success so far; `PR checks` failure (true positive, see above); TypeScript, PostgreSQL, browser, image, Go, `ci-ok` still running |
| `gh api …/issues/80/labels`, `…/comments` | derived labels and the single PR-checks comment present |

Nothing was written to GitHub by this review.

## Addendum 2: four-part version of exponetdb (review of 24f3e80)

| | |
|---|---|
| Reviewed | `feat/maturation-release-process` at `24f3e801` ("build(release): four-part MAJOR.MAJORFEATURE.FEATURE.PATCH version for exponetdb"), 28 files; the branch otherwise carries `main` up to #95 |
| Frame | owner decision of 2026-12-06 (`versioning.md` §3a); REL is preparing a fix for `Installation.version` that is not in this head |
| State on GitHub (read only) | tags `exponetdb@0.2.0`, `cli@0.6.0`, `node-agent@0.7.1`, `sdk@1.0.0-alpha.1` exist; drafts `exponetdb@0.3.0`, `cli@0.7.0`, `node-agent@0.8.0`, `sdk@1.0.0-alpha.2`; the train is on (drafts ran for #96, #97); no open `release: hold` issue |
| Date | 2026-12-06 |

### Verdict for 24f3e80: do not merge yet (merge after the two P1s)

The counting core is right: per pull request in first-parent order, the
strongest step once per merge, the legacy mapping read only for the one
listed tag, four-part tags ordered correctly, SemVer of the other three
components unchanged, and the `bun.lock` workspace versions kept in step.
Two things block the merge: the shipped contract breaks every released CLI
(P1-A), and the live train can cut a SemVer `exponetdb@0.3.0` before this
lands (P1-B). The 0.10.4.0 the owner was told needs an owner action (P2-A).

### P1-A · Every released CLI (0.6.0) fails against a server built from this head · CONFIRMED

- **Where**: `packages/contracts/src/rest/resources.ts` (`InstallationSchema.version` widened to accept four parts); `apps/server/scripts/bundle.ts` injects `version.json` (`0.9.5.1`) into the image.
- **Evidence**: the 0.6.0 CLI (`05996307:apps/cli/src/cli/remote.ts:238`) checks `matchesContract('getInstallation', …)` against its bundled schema, and that check fails on anything but `unrecognized_keys`. Its regex `^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$` rejects `0.9.5.1` and `0.10.4.0` (checked: `false`, `false`; `0.2.0` → `true`). So every authenticated remote command of a 0.6.0 CLI ends in `RESPONSE_INVALID` as soon as an image from this head serves it. `versioning.md` §3a calls the widening "additive" and documents the break ("update the CLI together with the server"). By the repository's own rule (`matchesContract`: a value outside the known shape is not ignored), it is a breaking change of a v1 response.
- **Fix**: what REL is preparing. Keep `version` SemVer-shaped for old clients (e.g. `0.0.0-dev`-style or a fixed compatibility value) and add a new field (e.g. `productVersion`) with the four parts; the new CLI reads the new field. Prove it with the 0.6.0 CLI's validation against the new response (a test that runs the old schema).

### P1-B · The live train can cut `exponetdb@0.3.0` under SemVer before this lands · CONFIRMED (state), PLAUSIBLE (timing)

- **Evidence**: the release workflow is running on `main` (drafts for #96, #97 on 2026-12-06 22:11). The draft `exponetdb@0.3.0` is pending, and nothing holds the train. Today's scheduled cut failed (CI gate). The next one is 2026-12-07 04:17 UTC.
- **Scenario**: once `main`'s CI is green, the schedule cuts `exponetdb@0.3.0` (SemVer, writing `apps/server/package.json` and the Dockerfile ARG). This branch then conflicts on both files, the tag `exponetdb@0.3.0` is ignored by the four-part code (not in `legacyBases`, not four parts), and #81 to #97 are released a second time as `0.10.x`.
- **Fix (owner)**: set `RELEASE_HOLD=true` or open an issue labeled `release: hold` until this is merged. Reported to the orchestrating session immediately.

### P2-A · The real plan gives 0.9.14.0, not 0.10.4.0 · CONFIRMED

- **Evidence**: `release plan` with a read token on a clone (tags as on GitHub, head `24f3e80`) gives **`exponetdb: 0.9.5.1 → 0.9.14.0 (feature, 13 changes)`**. #89 carries no `major-feature` label on GitHub (`gh api …/issues/89/labels`: `type: feat`, `area: …`, no `major-feature`), and the label does not exist until `label-sync` runs. The unit test that "pins 0.10.4.0 over the real titles" injects the label and gives every merge the synthetic path `apps/server/src/a.ts`, so it proves the arithmetic, not the real outcome.
- **Fix (owner)**: run `label-sync` (creates `major-feature`), then label #89 `major-feature` before the first cut. The plan then shows 0.10.4.0. Optionally add a test over the real merge files (the per-path attribution is what made 0.9.5.1 right, see below).

### Checks without a finding

- **0.9.5.1 is consistent with the rules and the paths.** Counted from #43 (Wave 9 Part B, MAJORFEATURE 9) with the train's own path rules: the fixes #44 to #60 → 0.9.0.x; #66, #69 features; #71 fix; #74, #75, #78 features → 0.9.5.0; #79 fix → **0.9.5.1**. #77 (CLI only) and #80 (node-agent only) do not touch exponetdb paths. Matches the legacy mapping.
- **Per-PR order**: first-parent, oldest first; each counted merge applies its own step (`applySteps`); several reasons give the strongest step once; `major-feature` counts only on `feat:` (PR checks warn otherwise). Attribution through `GET /commits/{sha}/pulls` gave the right title for all 15 merges #81 to #95.
- **The cut**: version.json, the Dockerfile ARG, the changelog and (for cli/sdk) `bun.lock` go into one API commit. Tags `exponetdb@<four parts>` follow. Interrupted-cut detection compares with `compareFor` (four-part aware). The legacy base commit is not a release commit, so it is never taken for an interrupted cut. Drafts stay unpublished by pushes. A draft whose tag exists is not touched (`pendingDrafts`), and the stale `exponetdb@0.3.0` draft is renamed by tag-name matching.
- **Other components**: SemVer code paths unchanged; the release, PR and workflow suites pass (94 tests); the real plan gives cli 0.6.0 → 0.7.0, node-agent 0.7.1 → 0.8.0, sdk 1.0.0-alpha.1 → 1.0.0-alpha.2, as before.
- **The `bun.lock` gap**: with Bun 1.4.4, `bun install --frozen-lockfile` does **not** fail when only `apps/cli/package.json` moves, but the next plain `bun install` rewrites `bun.lock` (a dirty tree for whoever runs it). With the new `bun-lock-workspace` version file the release commit changes both lines, and `--frozen-lockfile` and `bun install` leave the tree clean (tested in a scratch worktree).
- **Other consumers**: image label from the Dockerfile ARG (a version file), `publish-image` checks `version.json` and accepts only four parts, the policy code version `<version>+<commit>` (`build-info.ts` accepts the shape), and the Web App, which is built with the server. The SDK does not validate responses, so it is not affected by P1-A. No SBOM is generated in this repository.

### P3

- `apps/server/src/config/build-info.ts:1-8` still says the version comes from `package.json`.
- The `bun-lock-workspace` pattern needs `"name"` immediately followed by `"version"` in Bun's layout. A Bun upgrade that reorders the fields makes cli and sdk unplannable (red, explained), not wrong.
- `24f3e80` itself is a direct commit on the branch; the plan lists it as unattributed (expected until the branch is merged by a PR).

### Commands run (addendum 2)

| Command | Result |
|---|---|
| `git show 24f3e801` (release tooling, contracts, CLI, bundle, publish-image, docs §3a) | read |
| `bunx vitest run` release-train, release-cli, pr-quality, workflows (worktree at `24f3e80`) | 4 files, **94 passed** |
| `release plan` with a read token, tags as on GitHub, head `24f3e80` | exponetdb 0.9.5.1 → **0.9.14.0** (13 changes); cli 0.7.0; node-agent 0.8.0; sdk 1.0.0-alpha.2 |
| path attribution of #44 to #80 (`changedPaths` + `componentsForPaths`) | reproduces 0.9.5.1 |
| `bun install --frozen-lockfile` / `bun install` with `apps/cli/package.json` 0.7.0, without and with the `bun.lock` write | frozen passes both times; a plain install rewrites `bun.lock` without the write and leaves it clean with it |
| old CLI regex against `0.2.0`, `0.9.5.1`, `0.10.4.0` | true, false, false |
| `gh api` releases, tags, labels of #89, release runs | as stated above (read only) |

## Addendum 3: re-review of 543371ab (Installation.version fix)

| | |
|---|---|
| Reviewed | `543371ab` ("keep Installation.version SemVer, add releaseVersion for the four-part value") on top of `1a759dc8` (merge of `main` up to #97); delta `1a759dc8..543371ab`, 15 files |
| Date | 2026-12-06 |

### Final verdict: merge (P1-A fixed; P1-B and P2-A are owner/orchestrator steps, not code)

**P1-A is fixed.** `Installation.version` is SemVer again
(`^\d+\.\d+\.\d+(-…)?$`, the regex of 0.6.0), filled by
`installationVersions` (`packages/application/src/application.ts`) as the
projection MAJOR.MAJORFEATURE.FEATURE of the four-part build version. The
exact value is the new optional `releaseVersion` (four parts, OpenAPI and
SDK regenerated, additive). A development or older SemVer build reports
`version` unchanged and no `releaseVersion`. The CLI (`auth status`,
`doctor`, the `RESPONSE_INVALID` hint) and the Web App installation page show
`releaseVersion` when present; `auth status -o json` keeps `version` and adds
`releaseVersion`. `versioning.md` §3a now describes this, no longer an
"additive widening" of `version`.

**Proof against the released client.** `packages/application/test/installation-version.test.ts`
extracts `packages/contracts/src` at `05996307` (the commit of `cli@0.6.0`)
with `git archive`, imports its `InstallationSchema`, and applies 0.6.0's
`matchesContract` rule (success, or only `unrecognized_keys`). The new answer
for `0.10.4.0` is accepted (`releaseVersion` is an unknown key to 0.6.0),
and a four-part `version` would be refused. This is the same check
`05996307:apps/cli/src/cli/remote.ts:238` performs, on the same schema
object the route uses.

**Releases that differ only in PATCH share `version`: acceptable.** I looked
for every consumer that compares or caches by it:

| Consumer | Uses `version` for | Effect of a shared value |
|---|---|---|
| CLI 0.6.0 | `olderThan(CLI_VERSION, version)` only to word the `RESPONSE_INVALID` hint; compatibility is `minCliVersion` (unchanged, SemVer) | none: the projection only grows, so "server newer than CLI" stays true |
| CLI from this head | shows `releaseVersion ?? version`; the hint tests `FOUR_PART` on `releaseVersion` | none |
| Web App | shows `releaseVersion ?? version` on the installation page; no reload, cache or "new version" logic keyed on it (searched `apps/web/src`) | none |
| MCP | `serverInfo.version` is `BUILD.version`, the exact four parts (not the projection; a free string in MCP) | none |
| Heartbeats, process registry, plans, ledgers | `BUILD.version` / `<version>+<commit>`, the exact value: `process_health.build_version` accepts `^[0-9A-Za-z.+-]{1,64}$`; `engine_version` columns allow 64 characters (`0.10.4.0+<40 hex>` is 49) | none |
| HTTP caching | ETags only on pictures (`sha256`), nothing keyed on the version | none |
| SDK | passes the fields through, validates nothing | none |

**Monotonicity.** MAJORFEATURE+1 resets FEATURE (0.9.14 → 0.10.0) and
MAJOR+1 resets the rest (→ 1.0.0). Both still order above the previous
projection in SemVer, and the first projection (0.9.5) is above the last
SemVer server version 0.2.0. The test pins this over a sequence.

### Remaining points

- **P1-B (owner)**: hold the train (`RELEASE_HOLD=true` or a `release: hold` issue) until this branch is merged. The next scheduled cut (2026-12-07 04:17 UTC) would otherwise cut a SemVer `exponetdb@0.3.0` from `main`.
- **P2-A (orchestrator after the merge)**: run `label-sync`, then label #89 `major-feature` before the first cut, or the plan gives 0.9.15.0 instead of 0.10.5.0 at the current `main` (#97 is one more feature).
- **P3 (new)**: the installation-version test needs commit `05996307` in the clone (`git archive`). CI's TypeScript job checks out with `fetch-depth: 0`, so it passes there; `bun run test` in a shallow clone (as cloud sessions start) fails with a git error instead of skipping with a reason. Fix: skip with an explicit message when the commit is missing, or fetch it.
- The P3 points of Addendum 2 (stale `build-info.ts` comment, the field-order dependence of the `bun.lock` pattern) are still open.

### Commands run (addendum 3)

| Command | Result |
|---|---|
| `git diff 1a759dc8..543371ab` (application, contracts, CLI, Web App, docs) | read |
| `bun install --frozen-lockfile --ignore-scripts` in a fresh worktree at `543371ab` | clean, tree unchanged |
| `bunx vitest run` in `tooling` / `packages/contracts` / `packages/application` / `apps/cli` | **286 / 233 / 105 / 253 passed**, no failures (includes the 0.6.0 schema test) |
| `bun run verify:generated` | "generated artifacts are up to date (10 files, deterministic)" |
| `turbo run typecheck` for application, cli, web, contracts, server | 5/5 successful |
| `biome check` on the touched packages | clean |
| `git grep` for every reader of `BUILD.version`, `installation.version`, version-keyed caches, DB constraints on build or engine versions | as in the table |
