import type { ComponentId, ComponentSpec, PathRules } from './components.ts'
import { componentSpec, componentsForPaths } from './components.ts'
import { isReleaseSubject, parseTitle, type Title, type TitleType, TYPES } from './conventional.ts'
import {
  applySteps,
  type FourStep,
  formatFourPart,
  maxStep,
  mustParseFourPart,
} from './fourpart.ts'
import { type BumpLevel, bump, formatVersion, maxLevel, mustParseVersion } from './semver.ts'

/**
 * The release train's decisions as pure functions (D-15, versioning.md §4):
 * which merges count for which component, the next version, the grouped
 * changelog, and whether a cut happens now.
 */

/** One first-parent commit of main since a component's base tag. */
export interface Change {
  readonly sha: string
  readonly subject: string
  readonly files: readonly string[]
  /** Labels of the merged pull request; empty when unknown or none. */
  readonly labels: readonly string[]
  /**
   * The pull request whose merge made this commit, resolved through the API
   * (`GET /commits/{sha}/pulls`); its title is the changelog entry whatever
   * the merge subject says. Absent without a token or for a direct push.
   */
  readonly pr?: { readonly number: number; readonly title: string } | undefined
  /**
   * The pull request was looked up through the API: a commit without one is
   * a direct push, unattributed whatever its subject says.
   */
  readonly lookedUp?: boolean | undefined
}

export const LABEL = {
  breaking: 'breaking',
  security: 'security',
  versionMinor: 'version: minor',
  releaseNow: 'release: now',
  releaseHold: 'release: hold',
  skipChangelog: 'changelog: skip',
  /** A `feat` that opens its own functional area (four-part components only). */
  majorFeature: 'major-feature',
} as const

/** `major: <component>`: the deliberate next major of one component (the only way to 1.0.0). */
export const majorLabel = (c: ComponentId) => `major: ${c}`
/** `breaking: <component>`: narrows a breaking change to the components named. */
export const breakingLabel = (c: ComponentId) => `breaking: ${c}`

export type Section =
  | 'Breaking'
  | 'Security'
  | 'Major features'
  | 'Features'
  | 'Fixes'
  | 'Performance'
export const SECTIONS: readonly Section[] = [
  'Breaking',
  'Security',
  'Major features',
  'Features',
  'Fixes',
  'Performance',
]

export interface Classified {
  readonly change: Change
  readonly title: Title | undefined
  readonly level: BumpLevel
  /** The step of a four-part component (versioning.md §3a); `none` elsewhere. */
  readonly step: FourStep
  readonly forceMajor: boolean
  readonly section: Section | undefined
  /** Why a change does not count (not a Conventional Commit title, release commit, skip label). */
  readonly ignored: string | undefined
  /**
   * The change touches the component but no pull request with a valid title
   * could be attributed to it: reported as a warning in every run and draft,
   * never dropped silently.
   */
  readonly unattributed: boolean
}

/** The text classified: the pull request's title when known, else the commit subject. */
export function entryText(change: Change): string {
  return change.pr === undefined ? change.subject : `${change.pr.title} (#${change.pr.number})`
}

const COMPONENT_IDS_FOR_LABELS: readonly ComponentId[] = ['exponetdb', 'cli', 'node-agent', 'sdk']

/** How one change moves one component's version. */
export function classify(change: Change, component?: ComponentId): Classified {
  const base = {
    change,
    forceMajor: false,
    section: undefined,
    unattributed: false,
    step: 'none' as const,
  }
  if (isReleaseSubject(change.subject)) {
    return { ...base, title: undefined, level: 'none', ignored: 'release commit' }
  }
  if (change.lookedUp === true && change.pr === undefined) {
    return {
      ...base,
      title: undefined,
      level: 'none',
      ignored: 'no merged pull request made this commit (a direct push to main)',
      unattributed: true,
    }
  }
  const parsed = parseTitle(entryText(change), { merge: true })
  if (!parsed.ok) {
    const why =
      change.pr === undefined
        ? `no pull request found for this commit, and its subject is not a changelog entry (${parsed.problem})`
        : `the title of #${change.pr.number} is not a changelog entry (${parsed.problem})`
    return { ...base, title: undefined, level: 'none', ignored: why, unattributed: true }
  }
  const title = parsed.title
  const has = (l: string) => change.labels.includes(l)
  if (has(LABEL.skipChangelog)) {
    return { ...base, title, level: 'none', ignored: `label "${LABEL.skipChangelog}"` }
  }
  // Scoped breaking labels narrow "!" and "breaking" to the components they name.
  const scopedBreaking = COMPONENT_IDS_FOR_LABELS.filter((c) => has(breakingLabel(c)))
  const breaking =
    scopedBreaking.length > 0
      ? component !== undefined && scopedBreaking.includes(component)
      : title.breaking || has(LABEL.breaking)
  const security = title.type === 'security' || has(LABEL.security)
  const levels: BumpLevel[] = [TYPES[title.type]]
  if (breaking) levels.push('major')
  if (security) levels.push('patch')
  if (has(LABEL.versionMinor)) levels.push('minor')
  const level = maxLevel(levels)
  const section: Section | undefined = breaking
    ? 'Breaking'
    : security
      ? 'Security'
      : title.type === 'feat'
        ? 'Features'
        : title.type === 'fix' || title.type === 'revert'
          ? 'Fixes'
          : title.type === 'perf'
            ? 'Performance'
            : undefined
  const forceMajor = component !== undefined && has(majorLabel(component))
  if (component !== undefined && componentSpec(component).scheme === 'four-part') {
    return { ...base, title, ...fourPartStep(title.type, breaking, security, has, forceMajor) }
  }
  return {
    ...base,
    title,
    level,
    forceMajor,
    section: level === 'none' ? (forceMajor ? 'Features' : undefined) : section,
    ignored: undefined,
  }
}

/**
 * One merge's step of a four-part version (owner decision of 2026-12-06,
 * versioning.md §3a): `feat` a feature, `feat` with `major-feature` a major
 * feature, `fix`/`perf`/`revert`/security a patch; a breaking change and
 * `version: minor` at least a major feature; only `major: <component>` moves
 * MAJOR.
 */
function fourPartStep(
  type: TitleType,
  breaking: boolean,
  security: boolean,
  has: (label: string) => boolean,
  forceMajor: boolean,
): Pick<Classified, 'level' | 'step' | 'forceMajor' | 'section' | 'ignored'> {
  const steps: FourStep[] = []
  if (type === 'feat') steps.push(has(LABEL.majorFeature) ? 'major-feature' : 'feature')
  if (type === 'fix' || type === 'perf' || type === 'revert' || security) steps.push('patch')
  if (breaking || has(LABEL.versionMinor)) steps.push('major-feature')
  if (forceMajor) steps.push('major')
  const step = maxStep(steps)
  const section: Section | undefined =
    step === 'none'
      ? undefined
      : breaking
        ? 'Breaking'
        : security
          ? 'Security'
          : step === 'major-feature' || step === 'major'
            ? 'Major features'
            : type === 'feat'
              ? 'Features'
              : type === 'perf'
                ? 'Performance'
                : 'Fixes'
  const level: BumpLevel =
    step === 'major' ? 'major' : step === 'none' ? 'none' : step === 'patch' ? 'patch' : 'minor'
  return { level, step, forceMajor, section, ignored: undefined }
}

export interface Pending {
  readonly component: ComponentId
  readonly current: string
  /** Equal to `current` when nothing counts. */
  readonly next: string
  /** SemVer: the bundled level; four-part: the strongest step among the merges. */
  readonly level: BumpLevel | FourStep
  readonly forceMajor: boolean
  /** Changes that touch the component and count, oldest first. */
  readonly counted: readonly Classified[]
  /** Changes that touch the component but do not move its version. */
  readonly uncounted: readonly Classified[]
}

export function isPending(p: Pending): boolean {
  return p.next !== p.current
}

/** Changes of a pending release that could not be attributed to a pull request (warnings). */
export function unattributed(p: Pending): readonly Classified[] {
  return p.uncounted.filter((c) => c.unattributed)
}

/** The pending release of one component, from the changes since its base tag (oldest first). */
export function pendingFor(
  component: ComponentId,
  current: string,
  changes: readonly Change[],
  rules: readonly PathRules[],
): Pending {
  const touching = changes
    .filter((c) => componentsForPaths(rules, c.files).includes(component))
    .map((c) => classify(c, component))
  const counts = (c: Classified) => c.level !== 'none' || c.forceMajor
  const counted = touching.filter(counts)
  const uncounted = touching.filter((c) => !counts(c))
  if (componentSpec(component).scheme === 'four-part') {
    // Per pull request, in merge order: every merge applies its own step.
    const steps = counted.map((c) => c.step)
    const next = formatFourPart(applySteps(mustParseFourPart(current, component), steps))
    return {
      component,
      current,
      next,
      level: maxStep(steps),
      forceMajor: steps.includes('major'),
      counted,
      uncounted,
    }
  }
  const level = maxLevel(counted.map((c) => c.level))
  const forceMajor = counted.some((c) => c.forceMajor)
  const version = mustParseVersion(current, component)
  const next = formatVersion(bump(version, level, { forceMajor }))
  return {
    component,
    current,
    next,
    level: forceMajor ? 'major' : level,
    forceMajor,
    counted,
    uncounted,
  }
}

export interface RepoRef {
  /** `owner/name` for links; omitted links are plain text. */
  readonly repository: string | undefined
}

/**
 * Pull request titles are reviewed but still text: no HTML, no comment
 * markers, no mentions and no code spans reach a changelog or release body.
 */
export function escapeText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '@​')
    .replace(/`/g, "'")
    .replace(/[\r\n]+/g, ' ')
}

function ref(c: Classified, repo: RepoRef): string {
  const pr = c.change.pr?.number ?? c.title?.pr
  if (pr !== undefined) {
    return repo.repository === undefined
      ? `#${pr}`
      : `[#${pr}](https://github.com/${repo.repository}/pull/${pr})`
  }
  return repo.repository === undefined
    ? c.change.sha.slice(0, 7)
    : `[${c.change.sha.slice(0, 7)}](https://github.com/${repo.repository}/commit/${c.change.sha})`
}

function entryLine(c: Classified, repo: RepoRef): string {
  const t = c.title
  const text = escapeText(t === undefined ? entryText(c.change) : t.description)
  const scope = t?.scope === undefined ? '' : `**${escapeText(t.scope)}:** `
  return `- ${scope}${text} (${ref(c, repo)})`
}

/** The grouped changelog of a pending release, newest entry first within a section. */
export function renderSections(p: Pending, repo: RepoRef, heading = '###'): string {
  const out: string[] = []
  for (const section of SECTIONS) {
    const entries = p.counted.filter((c) => c.section === section).reverse()
    if (entries.length === 0) continue
    out.push(`${heading} ${section}`, '', ...entries.map((c) => entryLine(c, repo)), '')
  }
  if (p.forceMajor && !p.counted.some((c) => c.section === 'Breaking')) {
    out.unshift(`A deliberate major release (label \`${majorLabel(p.component)}\`).`, '')
  }
  return out.join('\n').trimEnd()
}

/** The warning block for changes that touch a component but have no attributable pull request. */
export function renderWarnings(p: Pending, repo: RepoRef): string {
  const list = unattributed(p)
  if (list.length === 0) return ''
  return [
    `**Warning: ${list.length} change${list.length === 1 ? '' : 's'} not attributed to a pull request with a changelog title; not counted.** Check them; a fix shipped this way is missing from the version and the changelog.`,
    '',
    ...list.map(
      (c) => `- ${escapeText(c.change.subject)} (${ref(c, repo)}): ${escapeText(c.ignored ?? '')}`,
    ),
  ].join('\n')
}

/** The CHANGELOG.md section and GitHub release body of a cut. */
export function renderRelease(p: Pending, date: string, repo: RepoRef): string {
  return `## ${p.next} (${date})\n\n${renderSections(p, repo)}\n`
}

/** Whether automatic cuts are held, and why. */
export interface Hold {
  readonly held: boolean
  readonly reasons: readonly string[]
}

export type Trigger = 'schedule' | 'immediate' | 'manual'

export interface CutRequest {
  readonly trigger: Trigger
  /** Manual cuts: the components asked for; `undefined` means every pending one. */
  readonly requested?: readonly ComponentId[] | undefined
  /** Immediate cuts: the last scheduled cut, when it was refused because of CI. */
  readonly refused?: RefusedCut | undefined
}

/** A scheduled cut that did not happen because CI of `main` was not green. */
export interface RefusedCut {
  /** The link of the refused run. */
  readonly url: string
  /** Whether a merge was on `main` when the refused run started. */
  readonly had: (sha: string) => boolean
}

export type CutDecision =
  | {
      readonly kind: 'cut'
      readonly components: readonly ComponentId[]
      readonly reason: string
      readonly notices: readonly string[]
      /** No urgent merge: the cut only makes up for a scheduled one that CI refused. */
      readonly onlyMakesUp?: boolean
    }
  /** Nothing to do, for a stated reason (never silent). */
  | { readonly kind: 'skip'; readonly reason: string; readonly notices: readonly string[] }
  /** The request cannot be met; the run fails with this explanation. */
  | { readonly kind: 'refuse'; readonly reason: string }

/** Whether a merge asks for an immediate cut (`release: now`, `security`, or a security title). */
export function isUrgent(c: Classified): boolean {
  const labels = c.change.labels
  return (
    c.ignored === undefined &&
    (labels.includes(LABEL.releaseNow) ||
      labels.includes(LABEL.security) ||
      c.title?.type === 'security')
  )
}

/**
 * The decision of a run. An immediate cut is derived from the pending merges
 * themselves (any counted merge labeled `release: now` or `security`, or
 * titled `security:`) and from what a refused scheduled cut left pending, not
 * from the event that started the run: GitHub may
 * cancel a pending run of the group, and whichever cut run survives still
 * releases every urgent merge (versioning.md §4).
 */
export function decideCut(
  request: CutRequest,
  pendings: readonly Pending[],
  specs: readonly ComponentSpec[],
  hold: Hold,
): CutDecision {
  const pending = pendings.filter(isPending)
  const automatic = new Set(specs.filter((s) => s.automatic).map((s) => s.id))
  const notices: string[] = []
  if (request.trigger === 'manual') {
    if (hold.held) notices.push(`hold ignored for a manual cut: ${hold.reasons.join('; ')}`)
    const wanted = request.requested
    if (wanted === undefined) {
      if (pending.length === 0) {
        return { kind: 'skip', reason: 'nothing is pending in any component', notices }
      }
      return {
        kind: 'cut',
        components: pending.map((p) => p.component),
        reason: 'manual cut of every pending component',
        notices,
      }
    }
    const empty = wanted.filter((id) => !pending.some((p) => p.component === id))
    if (empty.length > 0) {
      return {
        kind: 'refuse',
        reason: `nothing is pending for ${empty.join(', ')}; a release needs at least one fix, feature or breaking change since the base tag`,
      }
    }
    return {
      kind: 'cut',
      components: wanted,
      reason: `manual cut of ${wanted.join(', ')}`,
      notices,
    }
  }

  if (hold.held) {
    return {
      kind: 'skip',
      reason: `automatic cuts are held: ${hold.reasons.join('; ')} (a manual cut still works)`,
      notices,
    }
  }

  for (const p of pending.filter((p) => !automatic.has(p.component))) {
    notices.push(`${p.component} ${p.next} is pending but only cut by hand`)
  }

  if (request.trigger === 'schedule') {
    const due = pending.filter((p) => automatic.has(p.component))
    if (due.length === 0) {
      return { kind: 'skip', reason: 'nothing is pending in the automatic components', notices }
    }
    return {
      kind: 'cut',
      components: due.map((p) => p.component),
      reason: 'daily cut of the pending components',
      notices,
    }
  }

  // What the refused scheduled cut would have released and nobody has since: once it is released,
  // its merges are no longer pending, so one refused cut is never made up for twice.
  const { refused } = request
  const missed = (p: Pending) =>
    refused !== undefined && p.counted.some((c) => refused.had(c.change.sha))
  const urgent = (p: Pending) => p.counted.some(isUrgent)
  const due = pending.filter((p) => automatic.has(p.component) && (urgent(p) || missed(p)))
  if (due.length === 0) {
    return {
      kind: 'skip',
      reason:
        'no pending merge asks for an immediate release (`release: now`, `security`)' +
        (refused === undefined
          ? ''
          : ` and nothing in the automatic components that was on main when the refused scheduled cut started is still pending (${refused.url})`),
      notices,
    }
  }
  const why = [
    ...new Set(
      due.flatMap((p) =>
        p.counted
          .filter(isUrgent)
          .map((c) => `#${c.change.pr?.number ?? c.title?.pr ?? c.change.sha.slice(0, 7)}`),
      ),
    ),
  ]
  return {
    kind: 'cut',
    components: due.map((p) => p.component),
    reason: [
      ...(why.length > 0 ? [`immediate release asked for by ${why.join(', ')}`] : []),
      ...(refused !== undefined && due.some(missed)
        ? [`makes up for the scheduled cut that CI refused (${refused.url})`]
        : []),
    ].join('; '),
    notices,
    ...(why.length === 0 ? { onlyMakesUp: true } : {}),
  }
}

/** The plan as text for a terminal or a job summary. */
export function renderPlan(pendings: readonly Pending[], repo: RepoRef): string {
  const lines: string[] = []
  for (const p of pendings) {
    const head = isPending(p)
      ? `${p.component}: ${p.current} → ${p.next} (${p.level}, ${p.counted.length} change${p.counted.length === 1 ? '' : 's'})`
      : `${p.component}: ${p.current}, nothing pending`
    lines.push(`### ${head}`, '')
    if (isPending(p)) lines.push(renderSections(p, repo, '####'), '')
    const warnings = renderWarnings(p, repo)
    if (warnings.length > 0) lines.push(warnings, '')
    const quiet = p.uncounted.filter((c) => !c.unattributed)
    if (quiet.length > 0) {
      lines.push(
        '<details><summary>Not counted (no version change by type or label)</summary>',
        '',
        ...quiet.map(
          (c) =>
            `- ${escapeText(entryText(c.change))}${c.ignored === undefined ? '' : ` — ${c.ignored}`}`,
        ),
        '',
        '</details>',
        '',
      )
    }
  }
  return lines.join('\n').trimEnd()
}
