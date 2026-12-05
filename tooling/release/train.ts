import type { ComponentId, ComponentSpec, PathRules } from './components.ts'
import { componentsForPaths } from './components.ts'
import { isReleaseSubject, parseTitle, type Title, TYPES } from './conventional.ts'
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
}

export const LABEL = {
  breaking: 'breaking',
  security: 'security',
  versionMajor: 'version: major',
  versionMinor: 'version: minor',
  releaseNow: 'release: now',
  releaseHold: 'release: hold',
  skipChangelog: 'changelog: skip',
} as const

export type Section = 'Breaking' | 'Security' | 'Features' | 'Fixes' | 'Performance'
export const SECTIONS: readonly Section[] = [
  'Breaking',
  'Security',
  'Features',
  'Fixes',
  'Performance',
]

export interface Classified {
  readonly change: Change
  readonly title: Title | undefined
  readonly level: BumpLevel
  readonly forceMajor: boolean
  readonly section: Section | undefined
  /** Why a change does not count (not a Conventional Commit title, release commit, skip label). */
  readonly ignored: string | undefined
}

export function classify(change: Change): Classified {
  const base = { change, forceMajor: false, section: undefined }
  if (isReleaseSubject(change.subject)) {
    return { ...base, title: undefined, level: 'none', ignored: 'release commit' }
  }
  const parsed = parseTitle(change.subject, { merge: true })
  if (!parsed.ok) {
    return { ...base, title: undefined, level: 'none', ignored: parsed.problem }
  }
  const title = parsed.title
  const has = (l: string) => change.labels.includes(l)
  if (has(LABEL.skipChangelog)) {
    return { ...base, title, level: 'none', ignored: `label "${LABEL.skipChangelog}"` }
  }
  const breaking = title.breaking || has(LABEL.breaking)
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
  return {
    change,
    title,
    level,
    forceMajor: has(LABEL.versionMajor),
    section: level === 'none' ? undefined : section,
    ignored: undefined,
  }
}

export interface Pending {
  readonly component: ComponentId
  readonly current: string
  /** Equal to `current` when nothing counts. */
  readonly next: string
  readonly level: BumpLevel
  readonly forceMajor: boolean
  /** Changes that touch the component and count, oldest first. */
  readonly counted: readonly Classified[]
  /** Changes that touch the component but do not move its version. */
  readonly uncounted: readonly Classified[]
}

export function isPending(p: Pending): boolean {
  return p.next !== p.current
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
    .map(classify)
  const counted = touching.filter((c) => c.level !== 'none' || c.forceMajor)
  const uncounted = touching.filter((c) => !(c.level !== 'none' || c.forceMajor))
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

function entryLine(c: Classified, repo: RepoRef): string {
  const t = c.title
  const text = t === undefined ? c.change.subject : t.description
  const scope = t?.scope === undefined ? '' : `**${t.scope}:** `
  const pr = t?.pr
  const ref =
    pr !== undefined
      ? repo.repository === undefined
        ? `#${pr}`
        : `[#${pr}](https://github.com/${repo.repository}/pull/${pr})`
      : repo.repository === undefined
        ? c.change.sha.slice(0, 7)
        : `[${c.change.sha.slice(0, 7)}](https://github.com/${repo.repository}/commit/${c.change.sha})`
  return `- ${scope}${text} (${ref})`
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
    out.unshift('A deliberate major release (label `version: major`).', '')
  }
  return out.join('\n').trimEnd()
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
  /** Immediate cuts: the change (merge) that asked for it. */
  readonly urgent?: Change | undefined
}

export type CutDecision =
  | {
      readonly kind: 'cut'
      readonly components: readonly ComponentId[]
      readonly reason: string
      readonly notices: readonly string[]
    }
  /** Nothing to do, for a stated reason (never silent). */
  | { readonly kind: 'skip'; readonly reason: string; readonly notices: readonly string[] }
  /** The request cannot be met; the run fails with this explanation. */
  | { readonly kind: 'refuse'; readonly reason: string }

/** Whether a merge asks for an immediate cut (`release: now`, `security`, or a security title). */
export function isUrgent(change: Change): boolean {
  const c = classify(change)
  return (
    c.ignored === undefined &&
    (change.labels.includes(LABEL.releaseNow) ||
      change.labels.includes(LABEL.security) ||
      c.title?.type === 'security')
  )
}

export function decideCut(
  request: CutRequest,
  pendings: readonly Pending[],
  specs: readonly ComponentSpec[],
  hold: Hold,
  rules: readonly PathRules[],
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

  if (request.trigger === 'schedule') {
    const due = pending.filter((p) => automatic.has(p.component))
    const manualOnly = pending.filter((p) => !automatic.has(p.component))
    for (const p of manualOnly) {
      notices.push(`${p.component} ${p.next} is pending but only cut by hand`)
    }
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

  const urgent = request.urgent
  if (urgent === undefined || !isUrgent(urgent)) {
    return { kind: 'skip', reason: 'the merge does not ask for an immediate release', notices }
  }
  const touched = componentsForPaths(rules, urgent.files)
  const due = pending.filter((p) => touched.includes(p.component) && automatic.has(p.component))
  if (due.length === 0) {
    return {
      kind: 'refuse',
      reason: `"${urgent.subject}" asks for an immediate release, but no automatic component it touches has a pending version (check its title type and paths)`,
    }
  }
  return {
    kind: 'cut',
    components: due.map((p) => p.component),
    reason: `immediate release asked for by "${urgent.subject}"`,
    notices,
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
    if (p.uncounted.length > 0) {
      lines.push(
        '<details><summary>Not counted</summary>',
        '',
        ...p.uncounted.map(
          (c) => `- ${c.change.subject}${c.ignored === undefined ? '' : ` — ${c.ignored}`}`,
        ),
        '',
        '</details>',
        '',
      )
    }
  }
  return lines.join('\n').trimEnd()
}
