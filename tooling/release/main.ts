import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  agentVersion,
  attachPackage,
  newerAgentRelease,
  newestAgentRelease,
  packageState,
  signPackage,
} from './agent-package.ts'
import { SECRET_NAME } from './agent-release-keys.ts'
import { releaseKeys } from './agent-signature.ts'
import {
  COMPONENTS,
  type ComponentId,
  type ComponentSpec,
  componentSpec,
  isComponentId,
  type PathRules,
  readPathRules,
} from './components.ts'
import { isReleaseSubject } from './conventional.ts'
import { prependChangelog, readVersion, writeVersion } from './files.ts'
import { findBaseTag, Git } from './git.ts'
import { GitHub, GitHubError, type Release } from './github.ts'
import { billOfMaterials } from './sbom.ts'
import { compareFor, isVersionOf } from './scheme.ts'
import { parseVersion } from './semver.ts'
import { attachSbom, releaseWithoutSbom, sbomName, serverVersion } from './server-sbom.ts'
import {
  type Change,
  type CutDecision,
  decideCut,
  type Hold,
  isPending,
  LABEL,
  type Pending,
  pendingFor,
  type RefusedCut,
  type RepoRef,
  renderPlan,
  renderRelease,
  renderSections,
  renderWarnings,
  type Trigger,
  unattributed,
} from './train.ts'

/**
 * The release train (D-14 to D-16; exponetdb-docs/12-operations/versioning.md).
 *
 *   bun run release plan [--json]                 what the next cut would do (read-only)
 *   bun run release drafts                         refresh the draft releases (pending versions)
 *   bun run release cut --trigger <t> [options]    cut releases (schedule | immediate | manual;
 *                                                  immediate releases every pending urgent merge and
 *                                                  makes up for a scheduled cut that CI refused)
 *       --components a,b|all   manual: the components to cut (default: every pending one)
 *       --dry-run              compute and print, change nothing
 *   bun run release bootstrap <commit> [--components a,b] [--dry-run]
 *                                                  create the base tags deliberately
 *   bun run release agent-packages                 find the node agent release that still
 *                                                  needs its package (GITHUB_OUTPUT `tag`,
 *                                                  `commit`, `sign`)
 *   bun run release sign-agent <tag> <commit> <dir> <signature dir>
 *                                                  sign the package built for a tag with the
 *                                                  release key (environment AGENT_RELEASE_KEY)
 *   bun run release attach-agent <tag> <commit> <dir> [--dry-run]
 *                                                  attach the package built for a tag
 *   bun run release server-sbom <dir> [<tag>]      write the bill of materials of an exponetdb
 *                                                  release from its tag; without a tag, of the
 *                                                  newest published one that lacks it
 *                                                  (GITHUB_OUTPUT `tag`, `name`)
 *   bun run release attach-server-sbom <tag> <dir> attach it to the release
 *
 * Options for the workflow: --fetch (fetch main and the tags with the token
 * first; needed for the retry after main moved). Environment: GITHUB_TOKEN,
 * GITHUB_REPOSITORY, RELEASE_HOLD, RELEASE_REQUIRE_CI, RELEASE_IDENTITY
 * (`app` or `fallback`), GITHUB_STEP_SUMMARY.
 *
 * The train never deploys and never pushes an image.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BRANCH = 'main'
const MAX_ATTEMPTS = 5
const FALLBACK_AUTHOR = { name: '𝕏0L0™', email: 'davdxpx@gmail.com' }
const CI_WORKFLOW = 'ci.yml'
const RELEASE_WORKFLOW = 'release.yml'
/** The step of release.yml that runs only when `cut` was refused because of CI. */
export const REFUSED_STEP = 'Refused because CI of main is not green'

export class ReleaseError extends Error {}

interface Context {
  readonly root: string
  readonly git: Git
  readonly gh: GitHub | undefined
  readonly repo: RepoRef
  readonly rules: readonly PathRules[]
  readonly env: NodeJS.ProcessEnv
  readonly out: string[]
  /** The merged pull request of a commit (`null`: none), read once per run. */
  readonly pulls: Map<string, { number: number; title: string; labels: string[] } | null>
}

function log(ctx: Context, line = ''): void {
  console.log(line)
  ctx.out.push(line)
}

function notice(ctx: Context, kind: 'notice' | 'warning' | 'error', text: string): void {
  if (ctx.env['GITHUB_ACTIONS'] === 'true') console.log(`::${kind}::${escapeCommand(text)}`)
  else console.log(`${kind}: ${text}`)
  ctx.out.push(`> **${kind}:** ${text}`)
}

/** GitHub's escaping of a workflow command's message (`%`, CR, LF). */
export function escapeCommand(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function summary(ctx: Context): void {
  const file = ctx.env['GITHUB_STEP_SUMMARY']
  if (file !== undefined && file.length > 0) appendFileSync(file, `${ctx.out.join('\n')}\n`)
}

function remoteMain(ctx: Context): string {
  return ctx.git.tryRun(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${BRANCH}`]) ===
    undefined
    ? 'HEAD'
    : `refs/remotes/origin/${BRANCH}`
}

/** Fetches main and every tag with the workflow's token (persist-credentials stays off). */
function fetchMain(ctx: Context): void {
  const token = ctx.env['GITHUB_TOKEN'] ?? ''
  const auth = Buffer.from(`x-access-token:${token}`).toString('base64')
  const git = new Git(ctx.root, {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
  })
  git.run([
    'fetch',
    '--quiet',
    '--force',
    'origin',
    `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`,
    '+refs/tags/*:refs/tags/*',
  ])
}

/**
 * Attributes each commit to the pull request whose merge made it
 * (`GET /commits/{sha}/pulls`, the pull request whose `merge_commit_sha` is the
 * commit) and takes its title and labels, whatever the merge subject says
 * ("Merge pull request #N from …", an edited message). Without a token only a
 * subject `<title> (#N)` can be read; anything else is reported as
 * unattributed (train.ts `unattributed`).
 */
async function withPullRequests(ctx: Context, changes: readonly Change[]): Promise<Change[]> {
  const gh = ctx.gh
  const out: Change[] = []
  for (const c of changes) {
    if (gh === undefined || isReleaseSubject(c.subject)) {
      out.push(c)
      continue
    }
    let found = ctx.pulls.get(c.sha)
    if (found === undefined) {
      const pulls = await gh.pullsOfCommit(c.sha)
      const merged = pulls.find((p) => p.merge_commit_sha === c.sha && p.merged_at !== null)
      found =
        merged === undefined
          ? null
          : {
              number: merged.number,
              title: merged.title,
              labels: merged.labels.map((l) => l.name),
            }
      ctx.pulls.set(c.sha, found)
    }
    out.push(
      found === null
        ? { ...c, lookedUp: true }
        : {
            ...c,
            lookedUp: true,
            pr: { number: found.number, title: found.title },
            labels: found.labels,
          },
    )
  }
  return out
}

/** A SemVer pre-release (`1.0.0-alpha.2`); four-part versions have none. */
function isPrerelease(version: string): boolean {
  return (parseVersion(version)?.pre.length ?? 0) > 0
}

function versionAt(ctx: Context, spec: ComponentSpec, commit: string): string {
  const versions = spec.versionFiles.map((f) => {
    const text = ctx.git.show(commit, f.path)
    if (text === undefined) {
      throw new ReleaseError(`${spec.id}: ${f.path} does not exist at ${commit.slice(0, 12)}`)
    }
    return { path: f.path, version: readVersion(f, text) }
  })
  const distinct = new Set(versions.map((v) => v.version))
  if (distinct.size !== 1) {
    throw new ReleaseError(
      `${spec.id}: the version files disagree at ${commit.slice(0, 12)} (${versions.map((v) => `${v.path} ${v.version}`).join(', ')}); they change together, only through the release train`,
    )
  }
  const version = versions[0]?.version ?? ''
  if (!isVersionOf(spec, version)) {
    throw new ReleaseError(
      `${spec.id}: ${spec.versionFiles[0].path} says "${version}", not a ${spec.scheme === 'four-part' ? 'four-part version MAJOR.MAJORFEATURE.FEATURE.PATCH' : 'SemVer version'} (versioning.md §3)`,
    )
  }
  return version
}

export interface Plan {
  readonly head: string
  readonly pendings: readonly Pending[]
  /** Components the train cannot plan, each with the explanation. */
  readonly problems: readonly { component: ComponentId; message: string }[]
  /** Release commits whose tags are missing (an interrupted cut). */
  readonly interrupted: readonly { component: ComponentId; version: string; sha: string }[]
}

async function buildPlan(ctx: Context, head: string, only?: readonly ComponentId[]): Promise<Plan> {
  const pendings: Pending[] = []
  const problems: { component: ComponentId; message: string }[] = []
  const interrupted: { component: ComponentId; version: string; sha: string }[] = []
  const releases = ctx.gh === undefined ? undefined : await ctx.gh.listReleases()
  for (const spec of COMPONENTS) {
    if (only !== undefined && !only.includes(spec.id)) continue
    try {
      const base = findBaseTag(ctx.git, spec.id, head)
      if (!base.ok) {
        problems.push({ component: spec.id, message: base.problem })
        continue
      }
      const atHead = versionAt(ctx, spec, head)
      if (atHead !== base.base.version) {
        const releaseCommit = ctx.git
          .run([
            'log',
            '-1',
            '--first-parent',
            '--format=%H%x1f%s',
            head,
            '--',
            spec.versionFiles[0].path,
          ])
          .trim()
        const [sha = '', subject = ''] = releaseCommit.split('\x1f')
        const newer = compareFor(spec, atHead, base.base.version) > 0
        if (newer && isReleaseSubject(subject) && subject.includes(`${spec.id}@${atHead}`)) {
          interrupted.push({ component: spec.id, version: atHead, sha })
          continue
        }
        problems.push({
          component: spec.id,
          message: `${spec.id}: ${spec.versionFiles[0].path} says ${atHead} but the base tag is ${base.base.tag}; versions change only in release commits of the train (revert the edit, or bootstrap a new base deliberately)`,
        })
        continue
      }
      // A release commit tagged but never published (the run failed between
      // the tag and the release): finished by the next cut, never dropped.
      const baseSubject = ctx.git.run(['log', '-1', '--format=%s', base.base.sha]).trim()
      if (
        releases !== undefined &&
        isReleaseSubject(baseSubject) &&
        baseSubject.includes(base.base.tag) &&
        !releases.some((r) => !r.draft && r.tag_name === base.base.tag)
      ) {
        interrupted.push({ component: spec.id, version: base.base.version, sha: base.base.sha })
      }
      const changes = await withPullRequests(ctx, ctx.git.changes(base.base.sha, head))
      pendings.push(pendingFor(spec.id, base.base.version, changes, ctx.rules))
    } catch (e) {
      if (e instanceof ReleaseError) problems.push({ component: spec.id, message: e.message })
      else throw e
    }
  }
  return { head, pendings, problems, interrupted }
}

async function readHold(ctx: Context): Promise<Hold> {
  const reasons: string[] = []
  if ((ctx.env['RELEASE_HOLD'] ?? '').trim().toLowerCase() === 'true') {
    reasons.push('repository variable RELEASE_HOLD=true')
  }
  if (ctx.gh !== undefined) {
    for (const i of await ctx.gh.openIssuesLabeled(LABEL.releaseHold)) {
      reasons.push(`open issue #${i.number} "${i.title}" labeled "${LABEL.releaseHold}"`)
    }
  }
  return { held: reasons.length > 0, reasons }
}

const DRAFT_MARKER = (id: ComponentId) => `<!-- exponetdb-release-train:draft:${id} -->`

/** A local tag (main and the tags are fetched at the start of every run). */
function hasTag(ctx: Context, tag: string): boolean {
  return ctx.git.tryRun(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]) !== undefined
}

/**
 * The pending drafts of a component: drafts whose tag `<component>@…` does not
 * exist yet (a draft whose tag exists belongs to an interrupted cut and is
 * published by the next cut, never reused or deleted). Matched by tag name,
 * never by body text, which carries pull request titles.
 */
function pendingDrafts(ctx: Context, releases: readonly Release[], id: ComponentId): Release[] {
  return releases.filter(
    (r) => r.draft && r.tag_name.startsWith(`${id}@`) && !hasTag(ctx, r.tag_name),
  )
}

function draftBody(p: Pending, hold: Hold, ctx: Context): string {
  const spec = componentSpec(p.component)
  const when = !spec.automatic
    ? 'This component is cut only by hand (workflow "release", input `components`).'
    : hold.held
      ? `Automatic cuts are **held** (${hold.reasons.join('; ')}); a manual cut still works.`
      : 'The next cut publishes it: daily at 04:17 UTC, at once for a merge labeled `release: now` or `security`, or by hand.'
  return [
    `**Pending, not released.** ${spec.title} ${p.current} → **${p.next}** (${p.level}), predicted from ${p.counted.length} merge${p.counted.length === 1 ? '' : 's'} since \`${p.component}@${p.current}\`. ${when}`,
    '',
    renderSections(p, ctx.repo),
    '',
    ...(renderWarnings(p, ctx.repo).length > 0 ? [renderWarnings(p, ctx.repo), ''] : []),
    DRAFT_MARKER(p.component),
  ].join('\n')
}

async function refreshDrafts(
  ctx: Context,
  pendings: readonly Pending[],
  hold: Hold,
): Promise<void> {
  const gh = ctx.gh
  if (gh === undefined) throw new ReleaseError('drafts need GITHUB_TOKEN and GITHUB_REPOSITORY')
  const releases = await gh.listReleases()
  // Drafts and cuts run in parallel (separate concurrency groups): every write
  // re-reads the release and the tag first, so a drafts run that planned before
  // a cut never turns a just-published release back into a draft or deletes it
  // (review REV-REL N-3). Updates never send `draft`.
  const stillPendingDraft = async (r: Release): Promise<boolean> => {
    const fresh = await gh.getRelease(r.id)
    return fresh?.draft === true && (await gh.getRef(`tags/${fresh.tag_name}`)) === undefined
  }
  for (const p of pendings) {
    const spec = componentSpec(p.component)
    const drafts = pendingDrafts(ctx, releases, p.component)
    if (!isPending(p)) {
      let removed = 0
      for (const d of drafts) {
        if (!(await stillPendingDraft(d))) continue
        await gh.deleteRelease(d.id)
        removed += 1
      }
      if (removed > 0) log(ctx, `- ${p.component}: nothing pending, draft removed`)
      continue
    }
    // A cut that ran after this run fetched main already released this version.
    if (await gh.getRef(`tags/${p.component}@${p.next}`)) {
      log(ctx, `- ${p.component}: ${p.next} was released meanwhile; draft left to the next run`)
      continue
    }
    const input = {
      tag_name: `${p.component}@${p.next}`,
      name: `${spec.title} ${p.next} (pending)`,
      body: draftBody(p, hold, ctx),
      draft: true,
      prerelease: isPrerelease(p.next),
    }
    const [first, ...extra] = drafts
    if (first === undefined) {
      await gh.createRelease(input)
    } else if (await stillPendingDraft(first)) {
      const { draft: _draft, ...update } = input
      await gh.updateRelease(first.id, update)
    } else {
      log(ctx, `- ${p.component}: its draft was published meanwhile; left to the next run`)
      continue
    }
    for (const d of extra) if (await stillPendingDraft(d)) await gh.deleteRelease(d.id)
    log(ctx, `- ${p.component}: draft ${p.next} (${p.counted.length} changes)`)
  }
}

async function publish(
  ctx: Context,
  component: ComponentId,
  version: string,
  body: string,
  releases: readonly Release[],
): Promise<void> {
  const gh = ctx.gh
  if (gh === undefined) throw new ReleaseError('publishing needs a token')
  const spec = componentSpec(component)
  const input = {
    tag_name: `${component}@${version}`,
    name: `${spec.title} ${version}`,
    body,
    draft: false,
    prerelease: isPrerelease(version),
    make_latest: spec.latest ? ('true' as const) : ('false' as const),
  }
  const draft =
    releases.find((r) => r.draft && r.tag_name === input.tag_name) ??
    pendingDrafts(ctx, releases, component)[0]
  if (draft === undefined) await gh.createRelease(input)
  else await gh.updateRelease(draft.id, input)
}

/** The released section of a version from the component's CHANGELOG.md at a commit. */
function changelogSection(
  ctx: Context,
  spec: ComponentSpec,
  commit: string,
  version: string,
): string {
  const text = ctx.git.show(commit, spec.changelog) ?? ''
  const start = text.indexOf(`## ${version} `)
  if (start < 0) return `See ${spec.changelog}.`
  const rest = text.slice(start)
  const next = rest.indexOf('\n## ', 3)
  return next < 0 ? rest : rest.slice(0, next + 1)
}

/** Finishes a cut whose release commit landed but whose tag or release did not. */
async function finishInterrupted(ctx: Context, plan: Plan): Promise<void> {
  const gh = ctx.gh
  if (gh === undefined || plan.interrupted.length === 0) return
  const releases = await gh.listReleases()
  for (const i of plan.interrupted) {
    const tag = `${i.component}@${i.version}`
    const existing = await gh.getRef(`tags/${tag}`)
    if (existing !== undefined && existing !== i.sha) {
      throw new ReleaseError(
        `${tag} exists on ${existing.slice(0, 12)}, not on the release commit ${i.sha.slice(0, 12)}`,
      )
    }
    if (existing === undefined) await gh.createRef(`tags/${tag}`, i.sha)
    ctx.git.run(['tag', '--force', tag, i.sha])
    if (!releases.some((r) => !r.draft && r.tag_name === tag)) {
      const spec = componentSpec(i.component)
      await publish(
        ctx,
        i.component,
        i.version,
        changelogSection(ctx, spec, i.sha, i.version),
        releases,
      )
    }
    notice(
      ctx,
      'warning',
      `finished the interrupted release ${tag} (release commit ${i.sha.slice(0, 12)})`,
    )
  }
}

/** The newest first-parent commit that is not a release commit; its CI must be green. */
async function ciGate(ctx: Context, head: string): Promise<string | undefined> {
  if ((ctx.env['RELEASE_REQUIRE_CI'] ?? 'true').trim().toLowerCase() === 'false') {
    notice(ctx, 'warning', 'RELEASE_REQUIRE_CI=false: the CI result of main is not checked')
    return undefined
  }
  const gh = ctx.gh
  if (gh === undefined) return 'the CI check needs a token'
  const lines = ctx.git
    .run(['log', '--first-parent', '--format=%H%x1f%s', '-n', '50', head])
    .split('\n')
  const target = lines
    .map((l) => l.split('\x1f'))
    .find(([, s]) => s !== undefined && !isReleaseSubject(s))
  const sha = target?.[0]
  if (sha === undefined) return undefined
  const run = await gh.workflowRun(CI_WORKFLOW, sha)
  if (run === undefined) return `CI has no push run for ${sha.slice(0, 12)} on main`
  if (run.status !== 'completed')
    return `CI of ${sha.slice(0, 12)} is ${run.status} (${run.html_url})`
  if (run.conclusion !== 'success') {
    return `CI of ${sha.slice(0, 12)} concluded ${run.conclusion ?? 'without a result'} (${run.html_url})`
  }
  return undefined
}

/**
 * The last scheduled cut, when it was refused because of CI: the next green CI run makes up for
 * it. Read from the runs themselves, so nothing has to be stored. A later scheduled run that
 * succeeded settles it; one that was canceled or failed for another reason does not.
 */
async function refusedCut(ctx: Context, gh: GitHub): Promise<RefusedCut | undefined> {
  for (const run of await gh.scheduledRuns(RELEASE_WORKFLOW, BRANCH)) {
    if (run.conclusion === 'success') return undefined
    const steps = await gh.runSteps(run.id)
    // The step is skipped unless the cut said so.
    if (!steps.some((s) => s.name === REFUSED_STEP && s.conclusion === 'success')) continue
    const head = ctx.git.resolve(run.head_sha)
    return { url: run.html_url, had: (sha) => ctx.git.isAncestor(sha, head) }
  }
  return undefined
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** The files a cut writes: version files and changelogs. */
function releaseFiles(ctx: Context, head: string, cut: readonly Pending[]): Record<string, string> {
  const files: Record<string, string> = {}
  const date = today()
  for (const p of cut) {
    const spec = componentSpec(p.component)
    for (const f of spec.versionFiles) {
      const text = files[f.path] ?? ctx.git.show(head, f.path)
      if (text === undefined) throw new ReleaseError(`${f.path} is missing at ${head.slice(0, 12)}`)
      files[f.path] = writeVersion(f, text, p.next)
    }
    files[spec.changelog] = prependChangelog(
      ctx.git.show(head, spec.changelog),
      spec.title,
      renderRelease(p, date, ctx.repo),
    )
  }
  return files
}

function commitMessage(
  cut: readonly Pending[],
  decision: Extract<CutDecision, { kind: 'cut' }>,
  trigger: Trigger,
): string {
  return [
    `chore(release): ${cut.map((p) => `${p.component}@${p.next}`).join(', ')} [skip ci]`,
    '',
    `Cut by the release train (${trigger}): ${decision.reason}.`,
    '',
    ...cut.map(
      (p) =>
        `- ${p.component} ${p.current} -> ${p.next} (${p.level}, ${p.counted.length} change${p.counted.length === 1 ? '' : 's'})`,
    ),
  ].join('\n')
}

/** Changes that touch a component without an attributable pull request: a warning, never silent. */
function warnUnattributed(ctx: Context, plan: Plan): void {
  for (const p of plan.pendings) {
    const list = unattributed(p)
    if (list.length === 0) continue
    notice(
      ctx,
      'warning',
      `${p.component}: ${list.length} change${list.length === 1 ? '' : 's'} not attributed to a pull request with a changelog title, not counted: ${list.map((c) => c.change.sha.slice(0, 7)).join(', ')} (see the plan)`,
    )
  }
}

/** Components that could not be planned make the run red after the healthy ones were handled. */
function reportProblems(ctx: Context, plan: Plan): number {
  for (const p of plan.problems) notice(ctx, 'error', p.message)
  return plan.problems.length > 0 ? 1 : 0
}

interface CutOptions {
  readonly trigger: Trigger
  readonly requested: readonly ComponentId[] | undefined
  readonly dryRun: boolean
  readonly fetch: boolean
}

async function cut(ctx: Context, o: CutOptions): Promise<number> {
  let refused: RefusedCut | undefined
  if (o.trigger === 'immediate' && ctx.gh !== undefined) {
    try {
      refused = await refusedCut(ctx, ctx.gh)
    } catch (e) {
      // An urgent release never waits for this answer, whatever failed; the next run asks again.
      const why = e instanceof Error ? e.message : String(e)
      notice(ctx, 'warning', `whether a scheduled cut was refused is unknown: ${why}`)
    }
  }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (o.fetch) fetchMain(ctx)
    const head = ctx.git.resolve(remoteMain(ctx))
    let plan = await buildPlan(ctx, head)
    if (plan.interrupted.length > 0) {
      if (o.dryRun) {
        for (const i of plan.interrupted) {
          notice(
            ctx,
            'warning',
            `dry run: would finish the interrupted release ${i.component}@${i.version}`,
          )
        }
        return 1
      }
      await finishInterrupted(ctx, plan)
      plan = await buildPlan(ctx, head)
    }
    const broken = plan.problems.map((p) => p.component)
    const wantedBroken = (o.requested ?? []).filter((id) => broken.includes(id))
    if (wantedBroken.length > 0) {
      throw new ReleaseError(
        plan.problems
          .filter((p) => wantedBroken.includes(p.component))
          .map((p) => p.message)
          .join('\n'),
      )
    }
    const hold = await readHold(ctx)
    const decision = decideCut(
      { trigger: o.trigger, requested: o.requested, refused },
      plan.pendings,
      COMPONENTS,
      hold,
    )
    log(ctx, `## Release train: ${o.trigger}${o.dryRun ? ' (dry run)' : ''}`)
    log(ctx)
    log(ctx, `main at \`${head.slice(0, 12)}\`.`)
    log(ctx)
    for (const n of 'notices' in decision ? decision.notices : []) notice(ctx, 'notice', n)
    warnUnattributed(ctx, plan)
    if (decision.kind === 'refuse') {
      notice(ctx, 'error', decision.reason)
      return 1
    }
    if (decision.kind === 'skip') {
      notice(ctx, 'notice', `no cut: ${decision.reason}`)
      log(ctx)
      log(ctx, renderPlan(plan.pendings, ctx.repo))
      if (!o.dryRun && ctx.gh !== undefined) await refreshDrafts(ctx, plan.pendings, hold)
      return reportProblems(ctx, plan)
    }
    const cutting = plan.pendings.filter((p) => decision.components.includes(p.component))
    log(
      ctx,
      `Cutting ${cutting.map((p) => `**${p.component}@${p.next}**`).join(', ')}: ${decision.reason}.`,
    )
    log(ctx)
    log(ctx, renderPlan(cutting, ctx.repo))
    const blocked = o.dryRun && ctx.gh === undefined ? undefined : await ciGate(ctx, head)
    if (blocked !== undefined) {
      if (decision.onlyMakesUp === true) {
        // The scheduled run is red already; the newest commit is not checked yet, or failed.
        notice(ctx, 'notice', `not made up for yet: ${blocked}. The next green CI run tries again.`)
        return reportProblems(ctx, plan)
      }
      const file = ctx.env['GITHUB_OUTPUT']
      if (file !== undefined && file.length > 0) appendFileSync(file, 'refused=ci\n')
      notice(
        ctx,
        'error',
        `not released: ${blocked}. ${o.trigger === 'schedule' ? 'The next green CI run of main makes up for it' : 'Cut again once CI is green'}.`,
      )
      return 1
    }
    const files = releaseFiles(ctx, head, cutting)
    const message = commitMessage(cutting, decision, o.trigger)
    if (o.dryRun) {
      log(ctx)
      log(ctx, '### Dry run: the release commit would be')
      log(ctx)
      log(
        ctx,
        ['```', message, '```', '', `Files: ${Object.keys(files).sort().join(', ')}`].join('\n'),
      )
      return reportProblems(ctx, plan)
    }
    const gh = ctx.gh
    if (gh === undefined) throw new ReleaseError('a cut needs GITHUB_TOKEN and GITHUB_REPOSITORY')
    const fallback = (ctx.env['RELEASE_IDENTITY'] ?? 'fallback') !== 'app'
    if (fallback) {
      notice(
        ctx,
        'warning',
        'exponet-bot credentials are missing (BOT_CLIENT_ID / BOT_APP_KEY in environment "release"): the release commit is made with github.token and authored by 𝕏0L0™ (D-16 fallback)',
      )
    }
    const tree = await gh.createTree(await gh.commitTree(head), files)
    const commit = await gh.createCommit({
      message,
      tree,
      parents: [head],
      ...(fallback ? { author: FALLBACK_AUTHOR } : {}),
    })
    try {
      await gh.updateRef(`heads/${BRANCH}`, commit.sha)
    } catch (e) {
      if (!(e instanceof GitHubError) || (e.status !== 422 && e.status !== 409)) throw e
      // Retry only when main really moved; anything else (a ruleset refusing
      // the github.token fallback, a protected branch) is reported as it is.
      const now = await gh.getRef(`heads/${BRANCH}`)
      if (now === head) {
        throw new ReleaseError(
          `GitHub refused to move main to the release commit (${e.status}): ${e.message}.` +
            (fallback
              ? ' The release ran with the github.token fallback; a ruleset on main lets only exponet-bot bypass it: install the app and set BOT_CLIENT_ID / BOT_APP_KEY in environment "release" (versioning.md §6).'
              : ' Check the rulesets of main: exponet-bot must be a bypass actor (pull-requests.md §7).'),
        )
      }
      if (attempt >= MAX_ATTEMPTS) break
      notice(ctx, 'notice', `main moved while cutting (attempt ${attempt}); planning again`)
      if (!o.fetch) throw new ReleaseError('main moved; rerun with --fetch to retry')
      continue
    }
    log(ctx)
    log(
      ctx,
      `Release commit \`${commit.sha.slice(0, 12)}\`${commit.verified ? ' (verified)' : ''}.`,
    )
    const releases = await gh.listReleases()
    const date = today()
    for (const p of cutting) {
      await gh.createRef(`tags/${p.component}@${p.next}`, commit.sha)
      await publish(ctx, p.component, p.next, renderRelease(p, date, ctx.repo), releases)
      log(ctx, `- published ${p.component}@${p.next}`)
    }
    await refreshDrafts(
      ctx,
      plan.pendings.filter((p) => !decision.components.includes(p.component)),
      hold,
    )
    return reportProblems(ctx, plan)
  }
  throw new ReleaseError(
    `main kept moving; gave up after ${MAX_ATTEMPTS} attempts (nothing was released)`,
  )
}

async function bootstrap(
  ctx: Context,
  commitRef: string,
  only: readonly ComponentId[] | undefined,
  dryRun: boolean,
): Promise<number> {
  const commit = ctx.git.resolve(commitRef)
  const head = ctx.git.resolve(remoteMain(ctx))
  if (!ctx.git.isAncestor(commit, head)) {
    throw new ReleaseError(`${commitRef} (${commit.slice(0, 12)}) is not on main`)
  }
  log(ctx, `## Release train: bootstrap at \`${commit.slice(0, 12)}\`${dryRun ? ' (dry run)' : ''}`)
  log(ctx)
  for (const spec of COMPONENTS) {
    if (only !== undefined && !only.includes(spec.id)) continue
    const version = versionAt(ctx, spec, commit)
    const tag = `${spec.id}@${version}`
    if (ctx.gh === undefined || dryRun) {
      log(ctx, `- would tag ${tag} at ${commit.slice(0, 12)}`)
      continue
    }
    const existing = await ctx.gh.getRef(`tags/${tag}`)
    if (existing === commit) {
      log(ctx, `- ${tag} already at ${commit.slice(0, 12)}`)
      continue
    }
    if (existing !== undefined) {
      throw new ReleaseError(
        `${tag} already exists on ${existing.slice(0, 12)}; a base is never moved`,
      )
    }
    await ctx.gh.createRef(`tags/${tag}`, commit)
    log(ctx, `- tagged ${tag} at ${commit.slice(0, 12)}`)
  }
  return 0
}

export function parseComponents(value: string | undefined): readonly ComponentId[] | undefined {
  if (value === undefined || value.trim() === '' || value.trim() === 'all') return undefined
  const ids = value.split(/[\s,]+/).filter((v) => v.length > 0)
  const bad = ids.filter((v) => !isComponentId(v))
  if (bad.length > 0) {
    throw new ReleaseError(
      `unknown component ${bad.join(', ')} (known: ${COMPONENTS.map((c) => c.id).join(', ')})`,
    )
  }
  return [...new Set(ids)] as ComponentId[]
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith('--')) throw new ReleaseError(`${name} needs a value`)
  args.splice(i, 2)
  return v
}

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}

export interface MainDeps {
  /** The repository checkout (default: this repository). */
  readonly root?: string
  /** The `fetch` of the GitHub client (tests pass a fake). */
  readonly fetch?: typeof fetch
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: MainDeps = {},
): Promise<number> {
  const root = deps.root ?? ROOT
  const args = [...argv]
  const command = args.shift()
  const token = env['GITHUB_TOKEN'] ?? env['GH_TOKEN']
  const repository = env['GITHUB_REPOSITORY']
  const gh =
    token !== undefined && token.length > 0 && repository !== undefined
      ? new GitHub({
          token,
          repository,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        })
      : undefined
  const ctx: Context = {
    root,
    git: new Git(root),
    gh,
    repo: { repository },
    rules: readPathRules(root),
    env,
    out: [],
    pulls: new Map(),
  }
  try {
    const fetch = flag(args, '--fetch')
    const dryRun = flag(args, '--dry-run')
    switch (command) {
      case 'plan': {
        const json = flag(args, '--json')
        if (fetch) fetchMain(ctx)
        const plan = await buildPlan(ctx, ctx.git.resolve(remoteMain(ctx)))
        if (gh === undefined) {
          notice(
            ctx,
            'notice',
            'no GITHUB_TOKEN: pull requests are not resolved; only merge subjects "<title> (#N)" count and labels (breaking, security, major: …) are not read',
          )
        }
        warnUnattributed(ctx, plan)
        if (json) {
          console.log(JSON.stringify(plan, null, 2))
        } else {
          log(ctx, `## Release plan at \`${plan.head.slice(0, 12)}\``)
          log(ctx)
          log(ctx, renderPlan(plan.pendings, ctx.repo))
          for (const i of plan.interrupted) {
            notice(
              ctx,
              'warning',
              `interrupted release ${i.component}@${i.version}: the next cut finishes it`,
            )
          }
          if (gh !== undefined) {
            const hold = await readHold(ctx)
            if (hold.held) notice(ctx, 'notice', `automatic cuts held: ${hold.reasons.join('; ')}`)
          }
        }
        for (const p of plan.problems) notice(ctx, 'error', p.message)
        return plan.problems.length > 0 ? 1 : 0
      }
      case 'drafts': {
        if (fetch) fetchMain(ctx)
        const plan = await buildPlan(ctx, ctx.git.resolve(remoteMain(ctx)))
        log(ctx, `## Pending releases at \`${plan.head.slice(0, 12)}\``)
        log(ctx)
        for (const i of plan.interrupted) {
          notice(
            ctx,
            'warning',
            `interrupted release ${i.component}@${i.version}: the next cut finishes it`,
          )
        }
        if (plan.problems.length > 0) {
          for (const p of plan.problems) notice(ctx, 'error', p.message)
          return 1
        }
        warnUnattributed(ctx, plan)
        const hold = await readHold(ctx)
        if (!dryRun) await refreshDrafts(ctx, plan.pendings, hold)
        log(ctx)
        log(ctx, renderPlan(plan.pendings, ctx.repo))
        return 0
      }
      case 'cut': {
        const trigger = option(args, '--trigger')
        if (trigger !== 'schedule' && trigger !== 'immediate' && trigger !== 'manual') {
          throw new ReleaseError('--trigger must be schedule, immediate or manual')
        }
        const requested = parseComponents(option(args, '--components'))
        if (trigger !== 'manual' && requested !== undefined) {
          throw new ReleaseError('--components is for manual cuts only')
        }
        return await cut(ctx, { trigger, requested, dryRun, fetch })
      }
      case 'bootstrap': {
        const only = parseComponents(option(args, '--components'))
        const commit = args.shift()
        if (commit === undefined) throw new ReleaseError('bootstrap needs a commit')
        if (fetch) fetchMain(ctx)
        return await bootstrap(ctx, commit, only, dryRun)
      }
      case 'agent-packages': {
        if (gh === undefined) throw new ReleaseError('agent-packages needs a token')
        if (fetch) fetchMain(ctx)
        const has = (tag: string, path: string) =>
          ctx.git.run(['ls-tree', '--name-only', `refs/tags/${tag}`, path]).trim() !== ''
        const hasKeys = releaseKeys(ctx.root).length > 0
        const main = ctx.git.resolve(remoteMain(ctx))
        // A tag beside main is no release of this train: it is not built, and hides no other.
        const beside: string[] = []
        const releases = (await gh.listReleases()).filter(({ tag_name: tag, draft }) => {
          if (draft || agentVersion(tag) === undefined || !hasTag(ctx, tag)) return true
          const at = ctx.git.run(['rev-parse', `refs/tags/${tag}^{commit}`]).trim()
          if (ctx.git.isAncestor(at, main)) return true
          beside.push(tag)
          return false
        })
        const newest = newestAgentRelease(releases)
        for (const tag of beside) {
          const text = `the release ${tag} is not on main: ignored`
          // An old one stays what it is; one above every release of main needs a person.
          if (newerAgentRelease(tag, newest)) notice(ctx, 'warning', text)
          else log(ctx, `- ${text}`)
        }
        const { due, sign, without } = packageState(releases, (tag) => {
          if (!hasTag(ctx, tag)) throw new ReleaseError(`the published release ${tag} has no tag`)
          if (!has(tag, 'agent/node/packaging/verify-release.sh')) return undefined
          const manifest = has(tag, 'agent/node/packaging/manifest')
          return { manifest, signature: manifest && hasKeys }
        })
        const commit =
          due === undefined ? '' : ctx.git.run(['rev-parse', `refs/tags/${due}^{commit}`]).trim()
        const file = env['GITHUB_OUTPUT']
        if (file !== undefined && file.length > 0) {
          appendFileSync(file, `tag=${due ?? ''}\ncommit=${commit}\nsign=${sign}\n`)
        }
        log(
          ctx,
          due === undefined
            ? 'No node agent package to build.'
            : `Building the node agent package of ${due}.`,
        )
        if (without.length > 0) {
          log(ctx, `Published without a package, not built by the train: ${without.join(', ')}.`)
        }
        return 0
      }
      case 'sign-agent': {
        const [tag, commit, dir, out] = args
        if (tag === undefined || commit === undefined || dir === undefined || out === undefined) {
          throw new ReleaseError('sign-agent needs a tag, its commit and two directories')
        }
        if (gh === undefined) throw new ReleaseError('sign-agent needs a token')
        try {
          const seed = env[SECRET_NAME] ?? ''
          const signed = await signPackage(gh, { tag, commit }, dir, seed, releaseKeys(ctx.root))
          writeFileSync(join(out, signed.name), signed.content, { flag: 'wx' })
          log(ctx, `Signed the manifest of ${tag}: ${signed.name}.`)
        } catch (e) {
          if (e instanceof GitHubError) throw e
          throw new ReleaseError(e instanceof Error ? e.message : String(e))
        }
        return 0
      }
      case 'attach-agent': {
        const [tag, commit, dir] = args
        if (tag === undefined || commit === undefined || dir === undefined) {
          throw new ReleaseError('attach-agent needs a tag, its commit and a directory')
        }
        if (gh === undefined) throw new ReleaseError('attach-agent needs a token')
        log(ctx, `## Package of ${tag}`)
        log(ctx)
        try {
          const keys = releaseKeys(ctx.root)
          const release = { tag, commit }
          for (const line of await attachPackage(gh, release, dir, keys, dryRun))
            log(ctx, `- ${line}`)
        } catch (e) {
          if (e instanceof GitHubError) throw e
          throw new ReleaseError(e instanceof Error ? e.message : String(e))
        }
        return 0
      }
      case 'server-sbom': {
        const [dir, chosen] = args
        if (dir === undefined) throw new ReleaseError('server-sbom needs a directory')
        if (gh === undefined && chosen === undefined) {
          throw new ReleaseError('server-sbom needs a token or a tag')
        }
        if (fetch) fetchMain(ctx)
        const tag = chosen ?? (gh && releaseWithoutSbom(await gh.listReleases()))
        const version = tag === undefined ? undefined : serverVersion(tag)
        if (tag === undefined) {
          log(ctx, 'The newest exponetdb release has its bill of materials.')
          return 0
        }
        if (version === undefined) throw new ReleaseError(`${tag} is not an exponetdb release tag`)
        if (!hasTag(ctx, tag)) throw new ReleaseError(`the release ${tag} has no tag here`)
        const commit = ctx.git.run(['rev-parse', `refs/tags/${tag}^{commit}`]).trim()
        // The signature of the file speaks for main.
        if (!ctx.git.isAncestor(commit, ctx.git.resolve(remoteMain(ctx)))) {
          throw new ReleaseError(`the release ${tag} (${commit.slice(0, 12)}) is not on main`)
        }
        const time = Number(ctx.git.run(['show', '-s', '--format=%ct', commit]).trim())
        const name = sbomName(version)
        try {
          const text = billOfMaterials({ version, commit, time }, (path) =>
            ctx.git.show(commit, path),
          )
          writeFileSync(join(dir, name), text)
        } catch (e) {
          throw new ReleaseError(
            `the bill of materials of ${tag} failed: ${e instanceof Error ? e.message : String(e)}`,
          )
        }
        const file = env['GITHUB_OUTPUT']
        if (file !== undefined && file.length > 0)
          appendFileSync(file, `tag=${tag}\nname=${name}\n`)
        log(ctx, `Wrote the bill of materials of ${tag} (${commit.slice(0, 12)}): ${name}.`)
        return 0
      }
      case 'attach-server-sbom': {
        const [tag, dir] = args
        const version = tag === undefined ? undefined : serverVersion(tag)
        if (tag === undefined || version === undefined || dir === undefined) {
          throw new ReleaseError(
            'attach-server-sbom needs an exponetdb release tag and a directory',
          )
        }
        if (gh === undefined) throw new ReleaseError('attach-server-sbom needs a token')
        try {
          const content = new Uint8Array(readFileSync(join(dir, sbomName(version))))
          log(ctx, `- ${await attachSbom(gh, tag, content)}`)
        } catch (e) {
          if (e instanceof GitHubError) throw e
          throw new ReleaseError(e instanceof Error ? e.message : String(e))
        }
        return 0
      }
      default:
        console.error(
          'usage: release plan|drafts|cut|bootstrap|agent-packages|sign-agent|attach-agent|server-sbom|attach-server-sbom (see tooling/release/main.ts)',
        )
        return 2
    }
  } catch (e) {
    if (e instanceof ReleaseError || e instanceof GitHubError) {
      notice(ctx, 'error', e.message)
      return 1
    }
    throw e
  } finally {
    summary(ctx)
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e)
      process.exit(1)
    },
  )
}
