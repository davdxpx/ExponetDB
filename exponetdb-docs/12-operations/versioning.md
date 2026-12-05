# Release versioning and the release train

| | |
|---|---|
| Status | **IMPLEMENTED, TESTED LOCALLY, NOT EXECUTED on GitHub** (2026-12-05, workstream REL of the [maturation initiative](../14-roadmap/maturation/README.md)); decisions [D-14 to D-16](../14-roadmap/maturation/decisions.md). The train is inert until the owner steps of §9 are done: before the bootstrap every run is red with an explanation |
| Applies to | every merge into `main` from the merge of the REL pull request on |
| Read before | [`pull-requests.md`](./pull-requests.md), [`../01-architecture/versioning.md`](../01-architecture/versioning.md) (versions of contracts and protocols, which this document does not change) |
| Code | `tooling/release/*.ts` (tests `tooling/test/release-*.test.ts`), `.github/workflows/release.yml` |

This document is about the versions of what ExponetDB ships and runs. The
versions of wire contracts, protocols and hash constructions stay in
[`../01-architecture/versioning.md`](../01-architecture/versioning.md); a
release never changes one of them by itself.

## 1. In one paragraph

Every pull request merged into `main` is a changelog entry (its title) for
every **release component** whose shipped files it touches. Merges collect
into a **pending release** per component, always visible as a draft GitHub
release with the predicted version and a grouped changelog. A **cut**
publishes the pending releases: automatically once a day, at once for a merge
labeled `release: now` or `security`, or by hand for chosen components. A
cut is one commit `chore(release): … [skip ci]` made through the GitHub API by
the app **exponet-bot**, the tags `<component>@<version>` on it, and the
GitHub releases. Releasing never deploys and never pushes an image.

Compared with the train REOSA uses (one release per merge): releases are
bundles, so the release list says what changed in a day instead of
repeating every merge; urgent fixes still ship at once; a missing base tag is
a red, explained run instead of a green no-op; labels are read when the cut
happens, so `breaking` or `version: major` can still be added after the
merge; a cut is refused while CI of `main` is not green; an interrupted cut
finishes itself; and the labels are synchronized on a schedule.

## 2. Components **[DECIDED]** (D-14)

| Component | What ships | Version source (all files change together) | Changelog | Cut |
|---|---|---|---|---|
| `exponetdb` | the Control Plane image (serve, worker, gateway) with the Web App | `apps/server/package.json`, `ARG EXPONETDB_VERSION` in `Dockerfile` | `apps/server/CHANGELOG.md` | automatic; the repository's "Latest" release |
| `cli` | the `exponetdb` command-line client (packed tarball) | `apps/cli/package.json`, `CLI_VERSION` in `apps/cli/src/version.ts` | `apps/cli/CHANGELOG.md` | automatic |
| `node-agent` | `exponetdb-node` and `exponetdb-node-helper` (Go), units, runbook | `agent/node/VERSION`, read by `agent/node/packaging/build.sh` (`-ldflags -X main.version`) | `agent/node/CHANGELOG.md` | automatic |
| `sdk` | `@exponetdb/sdk` (pre-release, not published to a registry) | `packages/sdk/package.json`, `SDK_VERSION` in `packages/sdk/src/client.ts` | `packages/sdk/CHANGELOG.md` | by hand only |

Internal packages (`packages/*`) and `apps/web` have no version of their own:
they ship inside a component ([`../01-architecture/versioning.md` §4](../01-architecture/versioning.md#4-what-is-deliberately-not-versioned)).

**Paths.** A component owns the directories of its workspace roots and of
every workspace package they depend on at run time (`dependencies` and
`peerDependencies`, transitively, read from the `package.json` files), plus:

- `exponetdb`: roots `apps/server` and `apps/web`; `Dockerfile`,
  `.dockerignore`, `bun.lock`, `package.json`, `THIRD_PARTY_NOTICES.md`,
  `LICENSE`, `LICENSES/` (the image bundles them);
- `cli`: root `apps/cli`; `bun.lock`, `package.json`, `LICENSE`;
- `node-agent`: `agent/node/` and `exponetdb-docs/12-operations/node-runbook.md`
  (in the release archive);
- `sdk`: root `packages/sdk`.

So a change of `packages/contracts` counts for `exponetdb` and `cli`; a change
of `packages/sdk` for `exponetdb` (the Web App uses it), `cli` and `sdk`.
Tests (`test/`, `*.test.ts`, `*_test.go`, `testdata/`, `fixtures/`) and the
changelogs never count: they do not ship.

**Start versions [DECIDED]**: the versions in the tree when the train starts:
`exponetdb` 0.2.0 (`apps/server/package.json`, the image label), `cli`
0.6.0, `node-agent` 0.7.1 (the version built and installed on `reos-db-01`
on 2026-11-05, [record](./deployments/2026-11-05-reos-01-cce2ee05-and-node-0.7.1.md);
it moves from the build argument into `agent/node/VERSION`), `sdk`
1.0.0-alpha.1. They become the base tags (§7).

## 3. Version rules **[DECIDED]**

Per merged pull request, from its title type (`pull-requests.md` §2) and
labels, read at the cut:

| Title or label | While the major is 0 | From 1.0.0 | Changelog section |
|---|---|---|---|
| `!` after the type, or label `breaking` | minor | major | Breaking |
| `security:` or label `security` | patch | patch | Security |
| `feat:` | minor | minor | Features |
| `fix:`, `revert:` | patch | patch | Fixes |
| `perf:` | patch | patch | Performance |
| `refactor:`, `docs:`, `test:`, `ci:`, `build:`, `chore:`, `style:` | none | none | — |
| label `version: minor` | at least minor | at least minor | (its type's) |
| label `version: major` | the next major (the only way to 1.0.0) | the next major | (its type's) |
| label `changelog: skip` | none | none | — |

A component's next version takes the highest level of all its pending
merges (bundling: three fixes and a feature are one minor release). A
pre-release (`1.0.0-alpha.1`) only counts its last number up
(`1.0.0-alpha.2`); leaving it is a reviewed change of the version file and a
new base tag, never a side effect of a merge. A subject on `main` that is not
a Conventional Commit title does not count and is listed as "not counted" in
the plan, never dropped silently.

## 4. Pending releases and cuts **[DECIDED]** (D-15)

**Pending.** After every push to `main` the workflow refreshes one draft
release per component that has a pending version: title
`<Component> <version> (pending)`, the predicted version, the grouped
changelog with pull request links, and when the next cut happens. A
component with nothing pending has no draft. Drafts are never published by
a push.

**When a cut happens.**

| Trigger | Which components | Hold |
|---|---|---|
| schedule, daily 04:17 UTC | every automatic component with a pending version | deferred while held |
| CI green on `main` for a merge labeled `release: now` or `security`, or titled `security:` | the automatic components that merge touches | deferred while held |
| `workflow_dispatch` command `cut` | the chosen components (`all`: every pending one, the SDK included) | ignored (stated in the summary) |

**Hold.** The repository variable `RELEASE_HOLD=true`, or any open issue
labeled `release: hold`, holds automatic cuts; the drafts say so. Close the
issue or clear the variable to release again.

**CI gate.** A cut requires that the newest non-release commit on `main` has
a successful `ci` push run. A missing, running or failed run makes the cut
red with the run's link; the next scheduled run or a manual cut releases once
CI is green. The repository variable `RELEASE_REQUIRE_CI=false` switches the
gate off (a warning in every run) while CI cannot run at all.

**The cut.**

1. Fetch `main` and the tags; plan every component from its base tag.
2. Write the new versions into the version files (only the version literal
   changes) and prepend the released section to each changelog.
3. Create one commit through the API (`git/trees`, `git/commits`) with
   `main`'s head as its parent and the message
   `chore(release): exponetdb@0.3.0, cli@0.6.1 [skip ci]` plus a body that
   lists each component's step. As exponet-bot (no author given) GitHub signs
   it: a verified commit.
4. Move `main` without force. When `main` moved meanwhile (422), plan again
   from the new head; at most five attempts, then red.
5. Create the tags `<component>@<version>` on the release commit and publish
   the releases (the draft becomes the release; `exponetdb` is marked
   "Latest", pre-releases are marked as such).
6. Refresh the drafts of the components that were not cut.

**Interrupted cut.** If the release commit landed but a tag or release did
not (a failed API call after step 4), the version file is newer than the
tag and the release commit names `<component>@<version>`; the next run
creates the tag on that commit and publishes the release from the changelog,
with a warning. A version file that differs from its base tag for any other
reason (an edit by hand) is red with an explanation.

**Never silent.** Every run writes a job summary. "Nothing to cut" is a
notice with the reason (nothing pending, held, not urgent); a missing base
tag, a broken version file, a red CI or a refused manual cut fails the run
with an explanation. Problems of one component do not block a cut of the
others, but the run is still red.

## 5. The workflow

`.github/workflows/release.yml`; one run at a time (`concurrency: release`,
never cancelled); environment `release`.

| Event | Command |
|---|---|
| push to `main` | `release drafts` |
| `ci` completed on a push to `main`, success | `release cut --trigger immediate --sha <commit>` |
| schedule | `release cut --trigger schedule` |
| `workflow_dispatch` | `command`: `plan`, `drafts`, `cut` (inputs `components`, `dry_run`) or `bootstrap` (input `bootstrap_commit`) |

The same commands run locally (`bun run release <command>`); without
`GITHUB_TOKEN` they only read git, so `bun run release plan` shows the next
cut on a clone that has the tags (labels are then not read, with a notice).

## 6. Identity **[DECIDED]** (D-16)

exponet-bot is the only author besides 𝕏0L0™, and only of release commits,
tags and releases; it never commits code. The workflow mints the app's
installation token with `actions/create-github-app-token` (pinned to a full
SHA) from the variable `BOT_CLIENT_ID` and the secret `BOT_APP_KEY` of the
environment `release`, with the permissions `contents: write`, `issues:
read`, `pull-requests: read` and `actions: read`. Without them the run falls
back to `github.token`, authors the release commit as
`𝕏0L0™ <davdxpx@gmail.com>` and warns; with the proposed ruleset
(`pull-requests.md` §7) that fallback cannot move `main`, so the run is red
until the app is installed.

## 7. Bootstrap of the base tags

The train never guesses a base. `release bootstrap <commit>` reads the
version files at a commit on `main` and creates `<component>@<version>` on
it; an existing tag on the same commit is fine, on another commit an error.
No release is published for a base. Run it once, after the merge of the REL
pull request, on its merge commit (the first commit with
`agent/node/VERSION`): workflow `release`, command `bootstrap`,
`bootstrap_commit` = that merge commit, `components` = `all`, first with
`dry_run`. From then on, the merges after that commit are pending.

## 8. Images and deployment

Releasing never deploys and never pushes an image; deployments stay the
owner's ([`deployment.md`](./deployment.md), records under
[`deployments/`](./deployments/)). To publish the image of a release, run
`publish-image` by hand with the input `release` = `exponetdb@<version>`: it
builds the tag's commit, checks that `apps/server/package.json` says the same
version, and pushes `ghcr.io/davdxpx/exponetdb:<commit>` and `:<version>`
(never `latest`). The node agent's release archive is built with
`agent/node/packaging/build.sh` on the tag's commit (the version comes from
`agent/node/VERSION`); attaching it to the GitHub release is a manual step
for now **[PLANNED]**.

## 9. Owner steps

1. Install the GitHub App exponet-bot on `davdxpx/ExponetDB` with the
   repository permissions Contents (read and write), Issues (read), Pull
   requests (read), Actions (read), Metadata (read).
2. Create the environment `release` (Settings → Environments) without
   required reviewers, deployment branches limited to `main`; add the variable
   `BOT_CLIENT_ID` (the app's client ID) and the secret `BOT_APP_KEY` (a
   private key of the app).
3. Run `release` → `bootstrap` (§7), first as a dry run, on the merge commit
   of the REL pull request.
4. Optionally set `RELEASE_HOLD` or `RELEASE_REQUIRE_CI` (§4).
5. Enable the ruleset of `pull-requests.md` §7 with exponet-bot as the bypass
   actor.
6. Run `label-sync` once by hand (`pull-requests.md` §4).
