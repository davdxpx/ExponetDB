# Release versioning and the release train

| | |
|---|---|
| Status | **IMPLEMENTED, TESTED LOCALLY, INDEPENDENTLY REVIEWED ([REV-REL](../14-roadmap/maturation/reviews/REV-REL.md), findings resolved), NOT EXECUTED on GitHub** (2026-12-05, workstream REL of the [maturation initiative](../14-roadmap/maturation/README.md)); decisions [D-14 to D-16](../14-roadmap/maturation/decisions.md). The automatic runs stay off until the owner steps of §9 are done |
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
publishes the pending releases: automatically once a day (a day that CI
refused is made up for by the next green run), at once for a merge
labeled `release: now` or `security`, or by hand for chosen components. A
cut is one commit `chore(release): … [skip ci]` made through the GitHub API by
the app **exponet-bot**, the tags `<component>@<version>` on it, and the
GitHub releases. Releasing never deploys and never pushes an image.

Compared with the train REOSA uses (one release per merge, as briefed;
REOSA's code could not be read in the REL session): releases are bundles,
so the release list says what changed in a day instead of repeating every
merge; urgent fixes still ship at once; a missing base tag is a red,
explained run instead of a green no-op; labels are read when the cut
happens, so `breaking` or `major: <component>` can still be added after the
merge; each merge is attributed to its pull request through the API, not
through the merge subject; a cut is refused while CI of `main` is not green;
an interrupted cut finishes itself; and the labels are synchronized on a
schedule.

## 2. Components **[DECIDED]** (D-14)

| Component | What ships | Version source (all files change together) | Changelog | Cut |
|---|---|---|---|---|
| `exponetdb` | the Control Plane image (serve, worker, gateway) with the Web App; **four parts** MAJOR.MAJORFEATURE.FEATURE.PATCH (§3a) | `apps/server/version.json`, `ARG EXPONETDB_VERSION` in `Dockerfile` (`apps/server/package.json` stays `0.0.0`: Bun reads it as SemVer) | `apps/server/CHANGELOG.md` | automatic; the repository's "Latest" release |
| `cli` | the `exponetdb` command-line client (packed tarball) | `apps/cli/package.json`, `CLI_VERSION` in `apps/cli/src/version.ts`, its workspace entry in `bun.lock` | `apps/cli/CHANGELOG.md` | automatic |
| `node-agent` | `exponetdb-node` and `exponetdb-node-helper` (Go), units, runbook | `agent/node/VERSION`, read by `agent/node/packaging/build.sh` (`-ldflags -X main.version`; an explicit other version is refused unless it is a pre-release such as `0.0.0-ci.42`) | `agent/node/CHANGELOG.md` | automatic |
| `sdk` | `@exponetdb/sdk` (pre-release, not published to a registry) | `packages/sdk/package.json`, `SDK_VERSION` in `packages/sdk/src/client.ts`, its workspace entry in `bun.lock` | `packages/sdk/CHANGELOG.md` | by hand only |

`bun.lock` records each workspace's `version`; a cut changes it with the
package.json, so a plain `bun install` after a release changes nothing.

Internal packages (`packages/*`) and `apps/web` have no version of their own:
they ship inside a component ([`../01-architecture/versioning.md` §4](../01-architecture/versioning.md#4-what-is-deliberately-not-versioned)).

**Paths.** A component owns the directories of its workspace roots and of
every workspace package they depend on at run time (`dependencies` and
`peerDependencies`, transitively, read from the `package.json` files), plus:

- `exponetdb`: roots `apps/server` and `apps/web`; `Dockerfile`,
  `.dockerignore`, `THIRD_PARTY_NOTICES.md`, `LICENSE`, `LICENSES/` (the image
  bundles them);
- `cli`: root `apps/cli`; `LICENSE`;
- `node-agent`: `agent/node/`, `exponetdb-docs/12-operations/node-runbook.md`
  and `LICENSE` (in the release archives);
- `sdk`: root `packages/sdk`.

So a change of `packages/contracts` counts for `exponetdb` and `cli`; a change
of `packages/sdk` for `exponetdb` (the Web App uses it), `cli` and `sdk`.
Tests (`test/`, `*.test.ts`, `*_test.go`, `testdata/`, `fixtures/`) and the
changelogs never count: they do not ship.

**Lockfile and root files [DECIDED]** (review REV-REL P2-3). The root
`package.json` and `bun.lock` are not paths of any component. A change of
`bun.lock` counts as the package entries it changes: it counts for a
component only when one of them is in the component's run-time closure (its
registry `dependencies` and `peerDependencies` and everything they need,
resolved in `bun.lock` the way Bun nests keys). So a runtime dependency
update or an `overrides` pin of a shipped transitive package counts for the
image or the CLI, and a test runner, linter or build tool update counts for
nothing. Whether it moves the version is still the title's: `fix(deps): …`
is a patch, `chore(deps): …` is none. `tsconfig.base.json` and
`tsconfig.react.json` do not count: they shape type checking, and the
bundles are built by Bun and Vite from the sources, whose changes count.

**Start versions [DECIDED]**: the versions in the tree when the train starts:
`exponetdb` 0.2.0 (`apps/server/package.json`, the image label; since the
owner decision of 2026-12-06 it stands for 0.9.5.1, §3a), `cli`
0.6.0, `node-agent` 0.7.1 (the version built and installed on `db-01`
on 2026-11-05, [record](./deployments/2026-11-05-app-01-cce2ee05-and-node-0.7.1.md);
it moves from the build argument into `agent/node/VERSION`), `sdk`
1.0.0-alpha.1. They become the base tags (§7).

## 3. Version rules **[DECIDED]**

Each first-parent commit of `main` is attributed to the pull request whose
merge made it (`GET /commits/{sha}/pulls`, the pull request whose
`merge_commit_sha` is that commit); its **title** and **labels**, read at the
cut, decide. The merge subject does not matter ("Merge pull request #N
from …", an edited message). With a token, a commit that no merged pull
request made is a direct push: unattributed (below), whatever its subject
says. Without a token (a local `release plan`) only a subject
`<title> (#N)` can be read. Cost: one API call per first-parent commit since
the base tag in every run (cached within the run); with daily cuts that is a
few dozen calls, far below the installation token's rate limit.

| Title or label | While the major is 0 | From 1.0.0 | Changelog section |
|---|---|---|---|
| `!` after the type, or label `breaking` | minor | major | Breaking |
| `security:` or label `security` | patch | patch | Security |
| `feat:` | minor | minor | Features |
| `fix:`, `revert:` | patch | patch | Fixes |
| `perf:` | patch | patch | Performance |
| `refactor:`, `docs:`, `test:`, `ci:`, `build:`, `chore:`, `style:` | none | none | — |
| label `version: minor` | at least minor | at least minor | (its type's) |
| label `major: <component>` | that component's next major (the only way to 1.0.0); on a pre-release the release itself (`1.0.0-alpha.3` → `1.0.0`) | the next major | (its type's) |
| label `changelog: skip` | none | none | — |

`!` and `breaking` apply to every component the change touches; labels
`breaking: <component>` narrow them to the components named (a contract
change that breaks the CLI's output but not the image's API). `major:` is
always per component, so a pull request that touches several components
never makes all of them 1.0.0 by accident.

A component's next version takes the highest level of all its pending
merges (bundling: three fixes and a feature are one minor release). A
pre-release (`1.0.0-alpha.1`) otherwise only counts its last number up
(`1.0.0-alpha.2`).

**Unattributed changes are warnings.** A commit that touches a component's
shipped paths but has no merged pull request with a changelog title (a
direct push, a title the checks would refuse, a merge the API does not
know) does not count. It is never hidden: every plan, drafts and cut run
writes a workflow warning, and the draft release lists it under a
**Warning** line. Release commits of the train are skipped silently, as is
every merge without a version effect (shown under "Not counted").

## 3a. The four-part version of exponetdb **[DECIDED]** (owner, 2026-12-06)

**The format.** The main application counts like REOSA:
**MAJOR.MAJORFEATURE.FEATURE.PATCH**, four non-negative integers without
leading zeros (e.g. `0.10.4.0`). `cli`, `node-agent` and `sdk` keep SemVer
exactly as in §3. The four-part value lives in `apps/server/version.json`
(`{"version": "…"}`) and in `ARG EXPONETDB_VERSION` of the `Dockerfile`; the
bundler (`apps/server/scripts/bundle.ts`) refuses to build with a malformed
value, and the train refuses a version file that is not four parts. The tag
is `exponetdb@<four parts>`.

**The counting rule.** Counted **per pull request, in first-parent merge
order** (not the bundled maximum of §3): each merge applies its own step.
A cut still publishes all pending merges as one release.

| Title or label (read at the cut) | Step | Effect |
|---|---|---|
| `feat:` | feature | FEATURE+1, PATCH=0 |
| `feat:` with label `major-feature` | major feature | MAJORFEATURE+1, FEATURE=0, PATCH=0 |
| `fix:`, `perf:`, `revert:`, `security:` or label `security` | patch | PATCH+1 |
| `!`, label `breaking` or `breaking: exponetdb` | major feature (MAJOR moves only by label) | as above |
| label `version: minor` **[DECIDED, REL]** | at least a major feature | as above |
| label `major: exponetdb` | major | MAJOR+1, the rest 0 (how the owner makes 1.0.0.0) |
| `docs:`, `chore:`, `test:`, `ci:`, `build:`, `refactor:`, `style:`, label `changelog: skip` | none | — |

A merge with several reasons takes the strongest step once (a `feat!` with
`major-feature` is one major feature). `major-feature` counts only on a
`feat:` title; the PR checks warn when it sits on another type. A merge that
counts gets the changelog section of its reason; a major feature or major
step that is not breaking or security is listed under **Major features**.

**The label `major-feature`.** As in REOSA: the pull request opens its own
functional area (a new product area or Web App surface), not just a bigger
feature. The session that opens the pull request may set it; the owner
removes it on disagreement. **Difference to REOSA:** the train reads labels
at the cut, not at the merge, so `major-feature` can still be added or
removed after the merge until the next cut.

**The start value and the legacy mapping.** Counted with these rules over
every merged pull request up to the base tag commit `05996307` (#80, tag
`exponetdb@0.2.0`), the product stood at **0.9.5.1** (computed by the
orchestrating session and reported to the owner). The nine major features so
far:

| MAJORFEATURE | Wave |
|---|---|
| 1 | Wave 2 (Control Plane skeleton) |
| 2 | Wave 3A (identity and access) |
| 3 | Wave 3B (OAuth and delegated clients) |
| 4 | Wave 4 (target registry, PostgreSQL adapter) |
| 5 | Wave 5 (node agent) |
| 6 | Wave 6 (migration engine, CLI) |
| 7 | Wave 7 (MCP) |
| 8 | Wave 8 (Web App) |
| 9 | Wave 9 Part B (backups and restore) |

The base tag `exponetdb@0.2.0` is SemVer and stays where it is (tags are
never moved). The train maps it once, by a documented table
(`legacyBases` of `exponetdb` in `tooling/release/components.ts`):
`exponetdb@0.2.0` stands for 0.9.5.1. From the first four-part tag on, the
newest tag is four parts and the mapping is never read again; a three-part
`exponetdb` tag that is not in the table is ignored. Counting the merges
#81 to #95 from there, with `major-feature` on #89 (break-glass, a new
functional area), gives **0.10.4.0** (a unit test pins this over the real
titles). The draft release of the old SemVer prediction (`exponetdb@0.3.0`)
is renamed to the four-part version by the next drafts run: drafts are found
by tag name, and a draft whose tag exists is never touched (§4).

**Consumers of the version.** The server knows the four-part value
(`BUILD.version`: heartbeats, logs, `exponetdb version`, the policy code
version `<version>+<commit>`); the image label
`org.opencontainers.image.version` carries it; `publish-image` accepts only
`exponetdb@<four parts>` and checks it against `version.json`.

**`GET /api/v1/installation` stays compatible [DECIDED, REL].** Every
released client validates `version` as SemVer (`^\d+\.\d+\.\d+(-…)?$`), so
`version` stays SemVer: the projection **MAJOR.MAJORFEATURE.FEATURE** of the
four-part value (`0.10.4.0` → `0.10.4`), computed in
`packages/application` (`installationVersions`). The projection never
decreases from one release to the next and starts above the last SemVer
server version (0.2.0); releases that differ only in PATCH share it, which is
why the exact value is the **new optional field `releaseVersion`**
(`0.10.4.0`; absent on older servers and development builds, whose `version`
is unchanged). SemVer has no slot for a fourth number that orders correctly:
build metadata (`+1`) is refused by the released clients' pattern and a
pre-release (`-1`) would order below the release. A test runs the response
validation of CLI 0.6.0 (its `InstallationSchema` and its rule "valid, or
only unknown keys", a frozen verbatim fixture from `05996307` in
`packages/application/test/fixtures/`) on the new answer and proves it is
accepted in every clone; where that commit is present, the test also checks
the fixture byte for byte against the originals
(`packages/application/test/installation-version.test.ts`). The Web App's
installation page and the CLI (`auth status`, `doctor`, error hints) show
`releaseVersion` when present; `auth status -o json` keeps `version` and adds
`releaseVersion`. The CLI never compares its own SemVer with the server's
four parts; for a four-part server its hint names both versions.

## 4. Pending releases and cuts **[DECIDED]** (D-15)

**Pending.** After every push to `main` the workflow refreshes one draft
release per component that has a pending version: title
`<Component> <version> (pending)`, the predicted version, the grouped
changelog with pull request links, the warnings of §3, and when the next cut
happens. A component with nothing pending has no draft. Drafts are found by
their tag name `<component>@…`, never by their text, and a draft whose tag
already exists belongs to an interrupted cut: it is published by the next
cut, never reused or deleted. Drafts are never published by a push. Drafts
and cuts run in parallel (§5), so every draft write re-reads the release and
its tag first and never sends `draft`: a drafts run that planned before a cut
cannot turn the just-published release back into a draft or delete it (the
remaining window is the few milliseconds between that read and the write).

**When a cut happens.**

| Trigger | Which components | Hold |
|---|---|---|
| schedule, daily 04:17 UTC | every automatic component with a pending version | deferred while held |
| a successful CI run of a push to `main` | every automatic component with a pending merge labeled `release: now` or `security`, or titled `security:` (derived from all pending merges, not from the merge that triggered the run); and every automatic component that a refused scheduled cut left pending (below) | deferred while held |
| `workflow_dispatch` command `cut` | the chosen components (`all`: every pending one, the SDK included) | ignored (stated in the summary) |

**[DECIDED]** `release: now` and `security` count only on a merge that changes the component's version (a fix, feature or breaking change); on a `test`, `docs` or `chore` merge the label releases nothing, so label a counted merge or cut by hand.

**Hold.** The repository variable `RELEASE_HOLD=true`, or any open issue
labeled `release: hold`, holds automatic cuts; the drafts say so. Close the
issue or clear the variable to release again.

**CI gate.** A cut requires that the newest non-release commit on `main` has
a successful `ci` push run. A missing, running or failed run makes the cut
red with the run's link; a manual cut releases once CI is green, and a refused
scheduled cut is made up for (below). **While `main` is red, every cut is
red** (no automatic release of an untested head): that is intended, and it is why the train is only
switched on once `main` is green (§9). The repository variable
`RELEASE_REQUIRE_CI=false` switches the gate off (a warning in every run)
while CI cannot run at all. A merge shortly before the scheduled cut can make
it red ("in progress").

**A refused scheduled cut is made up for.** When CI refused the last
scheduled cut, the next green CI run of a push to `main` cuts every automatic
component that had a pending merge on `main` when the refused run started and
still has it. It follows the rules of the scheduled cut (the hold, the
automatic components, a green head), names the refused run in the release
commit, and runs in the same concurrency group, so never beside another cut.
Once released, those merges are no longer pending: one refused cut is never
made up for twice. A component is always released with everything pending in
it, so later merges of the same component go along; a component whose first
pending merge came only after the refused run started waits for its own
scheduled cut. While a newer merge is still in CI, the run says so and stays green; the next
one tries again. A scheduled run that is red for another reason is not made up
for, and does not settle an earlier refused one; a successful one does. An
older green commit is never released instead: the release commit has `main`'s
head as its parent and would carry the unchecked merges.

**[OBSERVED]** GitHub starts scheduled runs late: the runs of 2026-12-20 to
2026-12-22 started between 10:04 and 11:43 UTC, not at 04:17.

**The cut.**

1. Fetch `main` and the tags; plan every component from its base tag.
2. Write the new versions into the version files (only the version literal
   changes) and prepend the released section to each changelog.
3. Create one commit through the API (`git/trees`, `git/commits`) with
   `main`'s head as its parent and the message
   `chore(release): exponetdb@0.3.0, cli@0.6.1 [skip ci]` plus a body that
   lists each component's step. As exponet-bot (no author given) GitHub signs
   it: a verified commit.
4. Move `main` without force. When GitHub refuses (422 or 409), the train
   reads `main` again: if it moved, it plans again from the new head (at
   most five attempts); if it did not, the refusal is a rule (a ruleset, the
   `github.token` fallback, §6) and the run is red with GitHub's message.
5. Create the tags `<component>@<version>` on the release commit and publish
   the releases (the draft becomes the release; `exponetdb` is marked
   "Latest", pre-releases are marked as such).
6. Refresh the drafts of the components that were not cut.

**Interrupted cut.** Two states are finished by the next cut, with a
warning: a release commit that landed without its tag (the version file is
newer than the tag and the release commit names `<component>@<version>`):
the tag is created on that commit and the release published from the
changelog; and a release commit that was tagged but whose release was never
published: the release is published (the waiting draft becomes it). A
version file that differs from its base tag for any other reason (an edit by
hand) is red with an explanation.

**Never silent.** Every run writes a job summary. "Nothing to cut" is a
notice with the reason (nothing pending, held, no urgent merge); a missing
base tag, a broken version file, a red CI or a refused manual cut fails the
run with an explanation. Problems of one component do not block a cut of the
others, but the run is still red.

## 5. The workflow

`.github/workflows/release.yml`.

| Job | Runs for | Concurrency |
|---|---|---|
| `preflight` (no environment, `actions: read`) | every event | none |
| `drafts` (environment `release`) | push to `main`; `workflow_dispatch` `plan` or `drafts` | group `release-drafts`, a newer run replaces an older one |
| `agent-package` (no environment, `contents: read`) | after `cut`, when the newest agent release lacks its package (§8) | none |
| `agent-attach` (no environment; `contents`, `id-token` and `attestations: write`) | after `agent-package` | one group per tag, never cancelled |
| `cut` (environment `release`) | a successful `ci` run of a push to `main` (`cut --trigger immediate`); schedule (`cut --trigger schedule`); `workflow_dispatch` `cut` (inputs `components`, `dry_run`) or `bootstrap` (input `bootstrap_commit`) | group `release-cut`, a running cut is never cancelled |

The **preflight** routes the event and stops it (green, with a notice) when
the repository variable `RELEASE_TRAIN` is not `on` and the event is
automatic; `workflow_dispatch` always passes, so the bootstrap works before
the train is switched on. It then refuses (red) to start a job that uses the
environment `release` unless the environment exists and allows deployments
from the branch `main` only, so a run can never create the environment
unprotected ([REV-REL](../14-roadmap/maturation/reviews/REV-REL.md) P2-6).

**Why two groups and a derived immediate cut.** GitHub keeps one pending run
per concurrency group and cancels an older pending one, even with
`cancel-in-progress: false`. In one shared group a drafts run of a later
merge could cancel a pending security cut (review P1-1). Drafts therefore have
their own group, and a cut run never depends on its own event: whichever cut
run survives re-derives every urgent merge pending since the last tags. A
manual cut that waits while another cut is pending can still be replaced by
a newer pending cut; its run then shows as cancelled, and running it again
is enough. If GitHub cancels the pending CI run of an urgent merge itself
(the same rule in `ci.yml`), no `workflow_run` fires for it; the next green
CI run of `main` or the daily cut releases it.

The same commands run locally (`bun run release <command>`); without
`GITHUB_TOKEN` they only read git, so `bun run release plan` shows the next
cut on a clone that has the tags (pull requests and labels are then not
read, with a notice).

Each run of the `drafts` and `cut` jobs records a deployment of the
environment `release` in the repository's deployments view; that is GitHub's
behavior for `environment:` and harmless.

## 6. Identity **[DECIDED]** (D-16)

exponet-bot is the only author besides 𝕏0L0™, and only of release commits,
tags and releases; it never commits code. The workflow mints the app's
installation token with `actions/create-github-app-token` (pinned to a full
SHA) from the variable `BOT_CLIENT_ID` and the secret `BOT_APP_KEY` of the
environment `release`, with the permissions `contents: write`, `issues:
read`, `pull-requests: read` and (for the cut) `actions: read`. Without them
the run falls back to `github.token`, authors the release commit as
`𝕏0L0™ <davdxpx@gmail.com>` and warns; once the proposed ruleset
(`pull-requests.md` §7) is active, that fallback cannot move `main`, and the
run is red with GitHub's refusal and the hint to install the app.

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
builds the tag's commit, checks that `apps/server/version.json` says the same
version, refuses a version tag that is already published, and pushes
`ghcr.io/davdxpx/exponetdb:<commit>` and `:<version>` (never `latest`).

**Bill of materials and signature [DECIDED]** (2026-12-22).
`tooling/release/sbom.ts` lists what is in the Control Plane, as CycloneDX 1.6:
every npm package that `apps/server` and `apps/web` need at runtime, with the
lockfile's hash, and the base images with their digests.

*Of the image* that `publish-image` pushes: also every Debian package in it and
the node agent release it serves (ADR-0042 §3): version, commit and every file
with its SHA-256, compared with the signed manifest, and the place and digest of
that release's own bill, which says what its programs are built from. An image
without an agent release says so (`exponetdb:node-agent` is `none`).
`publish-image.yml` signs it for the image's digest.

- When making it fails, the run stops before the push: nothing is published.
- When the signature or the check for a private package fails, the commit tag is
  pushed but the version tag is not; the run is red and says so. Run it again:
  it builds and signs a new image. The version tag is set last and only on the
  signed digest; when the registry does not confirm it, the run says what to
  look at.
- A release is published only from `main`'s workflow and only when the tag's
  commit is on `main`. An image of another branch
  is signed in that branch's name, so the check below refuses it.
- To check an image and print its bill: the package is private, so this needs a
  `docker login ghcr.io` that may read it. The digest is in the run's summary.

  ```sh
  gh attestation verify oci://ghcr.io/davdxpx/exponetdb@sha256:<digest> \
    --repo davdxpx/ExponetDB --predicate-type https://cyclonedx.org/bom \
    --signer-workflow davdxpx/ExponetDB/.github/workflows/publish-image.yml \
    --source-ref refs/heads/main \
    --format json --jq '.[].verificationResult.statement.predicate'
  ```

- The repository is public, so anyone can read the signature, and with it the
  image's name, digest and bill, but not the image.

*Limits.* **An image that a server builds itself has no signature**, also when
it is built from a release tag: no signature names its digest, and a second
build has another one. Only that server can tell what is in it. The same tool
writes its bill, in a checkout of the commit it was built from and with Bun:

```sh
bash tooling/release/image-contents.sh <image> > contents.tsv
bun tooling/release/sbom.ts image . "$(jq -r .version apps/server/version.json)" \
  "$(git rev-parse HEAD)" "$(git show -s --format=%ct HEAD)" contents.tsv image.cdx.json
```

That says what the image holds, not who built it. Who needs a proof of origin
runs the image that `publish-image` pushed and checks it as above. The agent
release inside carries its own signature in both cases.

The bill of a release describes the source, so it does not name the agent
release: which one an image serves is settled when it is built.

Not listed are the build tools (their code is not in the image, except the style
sheet and helper code they generate); npm, Yarn and Corepack, which come with the
Node.js base image (its digest covers them); and source files copied under
[ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md)
([`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)). Licenses are not in
it either; `bun run licenses` checks them. The list can name more than an image
holds: what a package asks for, also when the program does not use it.

*Of a release* `exponetdb@<version>`: the file `exponetdb-<version>.cdx.json`,
for the source at the tag. The job `server-sbom` of `release.yml` makes, signs
and attaches it.

- When it fails, the release stays as published: the job runs after the cut,
  nothing waits for it, and the next cut run tries the newest release again. It
  runs only `main`'s tool and reads two files of the tag as text, so a mistake in
  the tool is repaired on `main`.
- An attached file is never replaced. Only the newest release gets one.
- To check the file with the GitHub CLI, or without trusting the signature, by
  making it again from the tag. Use the tool as it was at the commit the
  signature names; a later one may write the file differently:

  ```sh
  gh attestation verify exponetdb-<version>.cdx.json --repo davdxpx/ExponetDB \
    --signer-workflow davdxpx/ExponetDB/.github/workflows/release.yml \
    --source-ref refs/heads/main

  bun run release server-sbom <directory> exponetdb@<version>
  cmp <directory>/exponetdb-<version>.cdx.json exponetdb-<version>.cdx.json
  ```

- The described commit is in the file (`exponetdb:commit`); the signature names
  the commit of `main` whose workflow ran.

**The node agent's package [DECIDED]** (2026-12-22). Every published
`node-agent` release on `main` carries these files, built from its commit:

| File | Content |
|---|---|
| `exponetdb-node-<version>-linux-amd64.tar.gz`, `…-arm64.tar.gz` | the two binaries, the units, the `sysusers.d` and `tmpfiles.d` files, the runbook, the licenses, the bill of materials, and `SHA256SUMS-<version>` over exactly these files |
| `exponetdb-node-<version>.cdx.json` | the bill of materials (CycloneDX 1.6): every file with its SHA-256, the Go version and every module, read back from the binaries |
| `exponetdb-node-<version>.manifest.json` | version, commit, file formats and the digest of every file, for the agent's own check ([protocol.md §7.7](../07-node-agent/protocol.md#77-release-manifest-and-signature-ar1)); from the first release built with it |
| `exponetdb-node-<version>.manifest.json.sig` | its signature with a release key; once `main` lists one |
| `exponetdb-node-<version>.SHA256SUMS` | the checksums of the files above, without the signature, which is made last and checks itself |

- **When.** At the end of every cut run (also a red one) the train looks at
  the newest published agent release and builds its package when it is not
  complete. A failed build or upload makes the run red, and the next cut run,
  at the latest the daily one, tries again. A release is therefore public for
  some minutes before its package is.
- **Older releases** without a package are named in every run and not built: a
  tag never moves, so one that cannot be built would keep every later run red.
  The way out for a broken release is the next one. Releases up to 0.8.0 were
  published before the package existed.
- **Only from `main`.** **[DECIDED]** (2026-12-24) A release whose tag names a
  commit that is not part of `main` is reported and ignored: it gets no package,
  and the newest release on `main` still gets its own. `agent-package` checks
  out that commit, not the tag. Before `agent-sign` signs and before
  `agent-attach` attests or writes, each compares the manifest with that commit
  and asks GitHub again that the tag names it and that it is part of `main`.
- **Separation.** `agent-package` runs the release's code with read access only.
  `agent-sign` is the only job in the environment `agent-release` and sees the
  release key; it may only read and runs only `main`'s release tool, which signs
  the manifest after comparing it with the tag, its commit and the archives. It
  is skipped while `main` lists no release key.
  `agent-attach` may write, runs only `main`'s release tool and never executes
  what the build made. As soon as `main` lists a release key, it attaches a
  package with a manifest only with a valid signature. None of these jobs uses
  the environment `release`.
- **Never replaced.** The build is reproducible (CI builds twice and compares),
  so a repeated run finds the same content; other content under an existing
  name stops the run before anything is signed or written
  (`tooling/release/agent-package.ts`). The files are attached after the
  release is published, so GitHub's "immutable releases" must stay off.
- **Origin.** GitHub's attestation service signs the bill of materials for both
  archives, in the name of this workflow. The bill names the commit they were
  built from (`exponetdb:commit`). On a machine with the GitHub CLI:

  ```sh
  gh attestation verify exponetdb-node-<version>-linux-amd64.tar.gz \
    --repo davdxpx/ExponetDB --predicate-type https://cyclonedx.org/bom \
    --signer-workflow davdxpx/ExponetDB/.github/workflows/release.yml \
    --source-ref refs/heads/main
  ```

  It names the two archives, not the small files next to them. The commit is
  in the bill of materials inside the checked archive.

  The checksums alone show that a file is intact, not where it comes from. The
  signature `ar1` is for the node itself, which checks it before an update, and
  for the build of the Control Plane's image, which takes the package in
  (ADR-0042 §3).

- **Release keys** (**[DECIDED]** OD-102 (a), [ADR-0042](../01-architecture/adr/0042-agent-updates-through-exponetdb.md)).
  An agent that updates itself trusts two Ed25519 keys. The owner creates them
  once, on their own computer and with their own `gh` login:

  ```sh
  bun run agent-release-keys --check
  bun run agent-release-keys --offline-key <absolute path of a new file>
  ```

  The command creates the environment `agent-release` limited to the branch
  `main`, stores the first private key there as the secret `AGENT_RELEASE_KEY`,
  writes the second into the named file (best straight to a USB stick) and the
  two public keys to `agent/node/internal/agentrelease/release-keys.json`,
  which is committed through a pull request. It prints no private key, refuses
  a place inside a git repository or a OneDrive folder, and never replaces a
  key. Until its result is merged, the file lists no key and releases are not
  signed. The first cut run after that merge signs the newest release if it was
  built with a manifest.

## 9. Owner steps (in this order)

1. **Merge settings** (Settings → General → Pull Requests): allow merge
   commits only (squash and rebase off), default merge commit message "Pull
   request title". The train resolves pull requests through the API and does
   not depend on it, but the history stays readable and the G4 freeze commit
   reachable.
2. Install the GitHub App exponet-bot on `davdxpx/ExponetDB` with the
   repository permissions Contents (read and write), Issues (read), Pull
   requests (read), Actions (read), Metadata (read).
3. **Before the merge**, create the environment `release` (Settings →
   Environments): no required reviewers, deployment branches "Selected
   branches" with the single rule `main`; add the variable `BOT_CLIENT_ID`
   (the app's client ID) and the secret `BOT_APP_KEY` (a private key of the
   app). The preflight refuses to run without it.
4. Make sure `main` is green (after `davdxpx/ExponetDB#79`): the CI gate
   blocks every cut while it is red (§4).
5. Merge the REL pull request; at once run `release` → `bootstrap` on the
   merge commit (`components` `all`), first with `dry_run`, then for real.
6. Set the repository variable `RELEASE_TRAIN=on`. From then on pushes, CI
   runs and the schedule run the train. Optionally set `RELEASE_HOLD` or
   `RELEASE_REQUIRE_CI` (§4).
7. Run `label-sync` once by hand (`pull-requests.md` §4).
8. After a first cut by the app has worked, apply the ruleset of
   `pull-requests.md` §7 with exponet-bot as the bypass actor.
