# Pull requests, labels and CI

| | |
|---|---|
| Status | **IMPLEMENTED, TESTED LOCALLY, INDEPENDENTLY REVIEWED ([REV-REL](../14-roadmap/maturation/reviews/REV-REL.md), findings resolved), NOT EXECUTED on GitHub** (2026-12-05, workstream REL of the [maturation initiative](../14-roadmap/maturation/README.md)); decision [D-13](../14-roadmap/maturation/decisions.md). The ruleset of §7 is a proposal, not applied |
| Applies to | every pull request into `main` |
| Read before | [`../../CLAUDE.md`](../../CLAUDE.md) "Working rules", [`versioning.md`](./versioning.md) |
| Code | `tooling/pr/*.ts`, `tooling/ci/changes.ts` (tests `tooling/test/pr-quality.test.ts`, `workflows.test.ts`), `.github/workflows/pr-quality.yml`, `label-sync.yml`, `ci.yml`, `.github/pull_request_template.md`, `.github/labels.yml`, `.github/ISSUE_TEMPLATE/` |

## 1. Flow **[DECIDED]** (D-13)

1. One unit of work is one branch (`feat/…`, `fix/…`, `release/…`) and one
   pull request into `main`; a pull request based on another branch is
   *stacked* (label `stacked`, a warning) and merges after its base.
2. A draft needs a valid title and clean provenance. "Ready for review"
   needs the template's sections (§3).
3. A merge needs: `ci-ok` green (§5), `PR checks` green (§3), an
   independent review without open P0/P1 findings, resolved review threads.
4. Merge with a **merge commit**, never squash or rebase: the release train
   counts first-parent merges and reads each one's pull request (title and
   labels) through the API; the frozen-history guard needs the original
   commits (the G4 freeze commit must stay reachable). The repository setting
   "default merge commit message: pull request title" keeps the history
   readable (`versioning.md` §9, step 1).
5. Merging never deploys ([`versioning.md` §8](./versioning.md#8-images-and-deployment)).

## 2. Titles **[DECIDED]**

`<type>(<scope>)!: <description>`, at most 100 characters, no trailing
punctuation, no `(#n)` (GitHub adds it), no "WIP" (use a draft).

| Type | Means | Release effect ([`versioning.md` §3](./versioning.md#3-version-rules-decided)) |
|---|---|---|
| `feat` | a new capability | minor |
| `fix` | a bug fix | patch |
| `perf` | faster, same behavior | patch |
| `security` | a security fix | patch, released at once |
| `revert` | reverts an earlier change | patch |
| `refactor`, `docs`, `test`, `ci`, `build`, `chore`, `style` | no change of shipped behavior | none |

The scope is lowercase (`cli`, `migrations`, `web,sdk`). `!` marks an
incompatible change (also the label `breaking`). Commits inside the branch
follow the same convention (CLAUDE.md "Git"), but only the title reaches the
changelog.

## 3. The PR checks

Workflow `pr-quality`, job **PR checks**, on every change of the pull request
(opened, edited, pushed, labeled, draft state). It runs the pull request's
own code with `pull_request` (never `pull_request_target`), keeps one
comment up to date (marker `<!-- exponetdb-pr-quality -->`) and fails on any
error. A token without write access (a fork) skips labels and comment with a
warning; the verdict still counts.

| Check | Draft | Ready | Error when |
|---|---|---|---|
| title | yes | yes | §2 not met |
| provenance | yes | yes | attribution, the same set for the title, the description and every commit message (CLAUDE.md "Git"): a `Co-Authored-By` trailer of an assistant or a bot, a `Claude-Session:` trailer, a link to an assistant session (`claude.ai/code`), a session id, an assistant's e-mail address, a "generated with" badge, or an assistant named as author ("written by Claude"); and a commit authored by an assistant or a bot (a commit by anyone but `𝕏0L0™ <davdxpx@gmail.com>` is a warning). Product facts are fine: MCP clients such as "Claude Desktop", the vendor's name, its OAuth client metadata URLs, the file `CLAUDE.md`. Only release commits are exponet-bot's, and they never pass through a pull request |
| frozen history | yes | yes | `golden:history` against the pull request's base commit fails: a frozen Control Store bundle, a locked golden vector, a pinned MCP tool version or the frozen list itself changed (label `frozen-touch`) |
| sections | no | yes | `Outcome`, `Changes`, `Gates` or `Rollback` is missing or empty; `Database / Control Store bundles` is empty although a bundle is added; `Contracts` is empty although `packages/contracts` changes. The other sections missing is a warning; "None." is a valid content |
| constitution | yes | yes | a `Constitution-Exception:` line (in any letter case) is not `C-<n>: <reason>; expires: <…>; ADR: <link>` |
| labels | yes | yes | never (a warning when `security` or `breaking` is set without the matching title, or `major-feature` on a title that is not `feat:`, saying what the label does) |
| stacked | yes | yes | never (a warning) |

## 4. Labels

`.github/labels.yml` is the single source (75 labels). The workflow
`label-sync` creates and updates them when the file changes on `main`, every
Monday at 05:23 UTC (a label edited or deleted by hand comes back) and by
hand (inputs `dry_run`, `prune`; unlisted labels are deleted only with
`prune`).

| Group | Labels | Set by |
|---|---|---|
| `type: …` | one per title type | PR checks, from the title |
| `area: …` | application, audit, auth, backups, ci, cli, contracts, control-store, dependencies, diagnostics, docs, kernel, mcp, migrations, node-agent, nodes, observability, operations, policy, postgres, registry, sdk, secrets, server, tooling, ui, web | PR checks, from the paths (`tooling/pr/quality.ts` `AREA_RULES`) |
| `size: …` | XS ≤ 10, S ≤ 100, M ≤ 400, L ≤ 1000, XL changed lines, without `bun.lock`, generated files, snapshots, golden data and images | PR checks |
| `risk: …` | low (docs, tests, tooling), medium (shipped code), high (auth, policy, secrets, audit, contracts, Control Store bundles, migration engine, node helper and capabilities, gateway, Dockerfile, workflows, or a breaking or security change) | PR checks |
| flags | `control-store: bundle`, `contracts: change`, `frozen-touch` (always red), `stacked` | PR checks (added and removed) |
| release | `breaking`, `security` (also added from the title, never removed), `breaking: <component>` (narrows a breaking change), `major: <component>` (the deliberate next major of one component; ends a pre-release), `major-feature` (a `feat` that opens its own functional area: `exponetdb` MAJORFEATURE+1; the opening session may set it, the owner removes it on disagreement), `version: minor`, `release: now`, `release: hold`, `changelog: skip` | people; read by the release train at the cut, so they may be set after the merge ([`versioning.md` §3](./versioning.md#3-version-rules-decided)) |
| process | `blocked`, `needs-decision`, `needs-triage` | people, issue forms |
| issue kinds | `kind: bug`, `kind: feature`, `kind: open-decision`, `kind: follow-up`, `kind: tech-debt`, `kind: ops` | issue forms |

The PR checks only add and remove the derived groups (`type:`, `area:`,
`size:`, `risk:` and the four flags); every other label stays as a person set
it.

## 5. CI

`.github/workflows/ci.yml` runs every check of `bun run verify` on clean
runners (unchanged), plus:

- **`ci-ok`**, the single check a ruleset requires. It always runs
  (`if: always()`), depends on every other job except the fault drills and is green only when each
  succeeded, or when a heavy job was skipped for a documentation-only pull
  request. A failed, cancelled or otherwise skipped job makes it red, so a
  skipped job can never pass as green.
- **`changes`** classifies a pull request's diff (`tooling/ci/changes.ts`).
  Documentation only means `exponetdb-docs/**` (except the shipped
  `node-runbook.md`), top-level Markdown (except `THIRD_PARTY_NOTICES.md`),
  the issue forms, the PR template and `labels.yml`. Then the heavy jobs
  (PostgreSQL, browser, image, MCP lab, Go, node host, backup lab, host
  scenarios) are skipped. The TypeScript and unit test jobs always run: the
  unit tests read the documentation (gate records, metrics, limits, third-party register). A
  push to `main` always runs everything but the fault drills, and an unreadable diff counts as
  code. The node agent's update lab (`update-lab`) is skipped too when nothing
  under `agent/node`, `ci.yml` or `changes.ts` changed; `ci-ok` accepts that
  skip only then.
- **`workflows`**: a pinned actionlint over every workflow (with the
  runner's shellcheck for every `run:` script) and the parse of `labels.yml`.
- **Parts** (2026-12-22, 2026-12-23). A check that is long because it is many
  suites runs in parts on runners of their own, so a pull request waits for
  the longest part, not for the sum: the unit tests (`unit`: the Web App in
  two shards, every other package), the integration tests (`postgres`: the
  server, the migration engine in two shards, every other package; each part
  with its own PostgreSQL servers), the node agent on real PostgreSQL servers
  (`node-pg`: the cluster checks with the lab's major version changes, the rest of the
  switchover lab), the lab suites (`image`, `mcp-lab`) and
  the host scenarios (groups of about the same length; a failed scenario does
  not stop the next of its group). One part of a split is written as an
  exclusion, so a new package runs without a change to `ci.yml`, and
  `tooling/test/workflows.test.ts` fails when a part, a lab file or a host
  scenario is left out. Locally `bun run test` and
  `bun run test:integration` still run everything.
- **More parts are not always faster.** GitHub runs a limited number of jobs
  of one account at a time. **[OBSERVED]** On 2026-12-23 that was 40: a run
  alone took 11 to 13 minutes, but the median over the day was 19, because
  jobs waited for a runner, up to 27 minutes. A short suite therefore shares
  a runner with others, and only what decides the end of a run is split.
- **Order.** GitHub starts waiting jobs roughly in the order of `ci.yml`, so the
  longest stand first there: a long job that starts last is what a pull request
  waits for.
- **Fault drills** (`drills`, [`fault-drills.md`](../14-roadmap/fault-drills.md)).
  A pull request that changes a drill, the node agent or another of the
  `DRILL_PATHS` in `tooling/ci/changes.ts` also runs the drills of the night, all
  of them. They take more than an hour and start only when every required job has
  ended, red or green. **[OBSERVED]** On the morning of 2026-12-24 they started
  with the required checks and used about a third of the runner minutes. They are not part of `ci-ok`. Such a pull
  request is done when the whole run of `ci` is, not when `ci-ok` is green. A push
  ends a run with its drills and starts a new one. GitHub starts the failed jobs of
  a run again only when all of it has ended, so also after the drills.
- **Downloads**: installs in `ci.yml`, and steps of every workflow that
  install Ubuntu packages, go through `tooling/ci/download.sh`: a short time
  limit, and one more try after a try ran out of time (a slow mirror); a command
  that fails is not repeated, and a test never is. The second try asks the first
  Ubuntu mirror in the runner's list last: when that one takes no connection,
  `apt` stands still instead of going on with the next.
  Actions, tools and test servers have a step limit of five minutes.
- **Container images** are fetched by `tooling/ci/pull-images.sh` before
  anything uses them: up to four tries with pauses, 200 seconds at most, by
  digest. A registry that is away for a moment turns no run red; one that stays
  away does, with a message that no test has run. Containers start with
  `--pull=never`, and neither a start nor a test is repeated.
- **Cache**: only Bun's download cache, keyed on `bun.lock`.
  `bun install --frozen-lockfile` checks every package against the lockfile's
  integrity hashes, and GitHub never shows a pull request's cache to `main`.

Unchanged: every action pinned to a full commit SHA (`bun run boundaries`),
images pinned by digest, and the concurrency rule (a newer push replaces a
pull request's run; a run on `main` is never cancelled).

## 6. Issues

Blank issues are off; the forms are Bug, Feature, Open decision (mirrors a
row of [`open-decisions.md`](../00-product/open-decisions.md)), Follow-up,
Tech debt, Security hardening and Ops. A vulnerability is never an issue: the
chooser and the security form point to private reporting
([`SECURITY.md`](../../SECURITY.md)).

## 7. Proposed ruleset for `main` **[PLANNED]** (not applied)

[`rulesets/main.json`](./rulesets/main.json), in the format of the REST API
(`POST /repos/davdxpx/ExponetDB/rulesets`):

- no deletion, no force push (`non_fast_forward`);
- pull requests required, merge commits only, review threads resolved;
  required approvals 0 (one owner; the independent review is recorded in the
  pull request, D-13);
- required checks `ci-ok` and `PR checks`, both from GitHub Actions
  (`integration_id` 15368, so no other app can post a passing status with the
  same name); not strict (a branch need not be up to date: every merge commit
  runs CI on `main` again and the release train refuses a cut while it is
  red);
- bypass: only exponet-bot, so the release commit can move `main`. The
  file carries no bypass actor: GitHub refuses to import an actor it cannot
  resolve ("invalid actor"), and the app's numeric ID is specific to the
  installation. After the import the owner adds exponet-bot under **Bypass
  list → Add bypass → Apps** and saves; without it the release cut cannot
  write its commit to `main`.

The required checks are self-attesting like every `pull_request` check: a
pull request that edits `ci.yml`, `tooling/ci/changes.ts`, `tooling/pr/` or
adds a workflow with a job of the same name is checked by its own code. The
mitigation is review: such changes carry `risk: high` (workflows) or
`area: ci`/`area: tooling`, and the independent review of D-13 reads them.

To apply it, the owner imports the file in Settings → Rules → Rulesets →
New ruleset → Import a ruleset (or runs
`gh api -X POST repos/davdxpx/ExponetDB/rulesets --input main.json`) and then
adds exponet-bot to the bypass list as above. Then the `github.token` fallback of the
release train cannot move `main` any more ([`versioning.md` §6](./versioning.md#6-identity-decided-d-16)).

## 8. Decisions on further tools

- **No CODEOWNERS.** With one owner every path has the same owner;
  CODEOWNERS would only add a required code-owner review that the owner
  cannot give to their own pull requests. Review is the orchestrating
  session's and the owner's (D-13).
- **No Dependabot or Renovate pull requests.** Their pull requests and
  commits would be authored by a bot, which D-16 rules out (the only author
  besides 𝕏0L0™ is exponet-bot, for releases), and the PR checks would fail
  them on provenance. Updates stay deliberate: actions by the procedure in
  the header of `ci.yml` (`git ls-remote`, full SHA plus the release as a
  comment), npm through `bun.lock` with `bun audit` in CI, Go with
  `govulncheck` in CI. Recommended instead: Dependabot *alerts* (no pull
  requests) in Settings → Code security.
