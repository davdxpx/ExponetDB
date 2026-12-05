/**
 * Semantic versions of the release components (versioning.md §3).
 *
 * Only `major.minor.patch` with an optional pre-release (`1.0.0-alpha.1`);
 * build metadata is refused, because a tag `<component>@<version>` must name
 * exactly one version.
 */

export type BumpLevel = 'major' | 'minor' | 'patch' | 'none'

export interface Version {
  readonly major: number
  readonly minor: number
  readonly patch: number
  /** Pre-release identifiers, e.g. `['alpha', 1]`; empty for a release. */
  readonly pre: readonly (string | number)[]
}

const PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/

export function parseVersion(text: string): Version | undefined {
  const m = PATTERN.exec(text)
  if (m === null) return undefined
  const pre = (m[4] ?? '')
    .split('.')
    .filter((p) => p.length > 0)
    .map((p) => (/^\d+$/.test(p) ? Number(p) : p))
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre }
}

export function mustParseVersion(text: string, where: string): Version {
  const v = parseVersion(text)
  if (v === undefined) {
    throw new Error(`${where}: "${text}" is not a semantic version (major.minor.patch[-pre])`)
  }
  return v
}

export function formatVersion(v: Version): string {
  const core = `${v.major}.${v.minor}.${v.patch}`
  return v.pre.length === 0 ? core : `${core}-${v.pre.join('.')}`
}

/** SemVer 2.0.0 precedence: negative when `a` is older than `b`. */
export function compareVersions(a: Version, b: Version): number {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] - b[k]
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    return (a.pre.length === 0 ? 1 : 0) - (b.pre.length === 0 ? 1 : 0)
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

const ORDER: Record<BumpLevel, number> = { none: 0, patch: 1, minor: 2, major: 3 }

export function maxLevel(levels: Iterable<BumpLevel>): BumpLevel {
  let best: BumpLevel = 'none'
  for (const l of levels) if (ORDER[l] > ORDER[best]) best = l
  return best
}

export interface BumpOptions {
  /**
   * A deliberate major step (label `major: <component>`), the only way to
   * leave 0.x or a pre-release, or to make a major release that no breaking
   * change demands.
   */
  readonly forceMajor?: boolean
}

/**
 * The next version for a bump level.
 *
 * - While the major version is 0, a breaking change raises the minor version
 *   (SemVer §4: anything may change in 0.x; the minor carries incompatibility)
 *   and a feature raises the minor version too; fixes raise the patch.
 * - From 1.0.0 on: breaking → major, feature → minor, fix → patch.
 * - A pre-release (`1.0.0-alpha.1`) only counts its last numeric identifier
 *   up (`1.0.0-alpha.2`) for any bump; leaving the pre-release is a manual,
 *   reviewed change of the version file, never a side effect of a merge.
 * - `forceMajor` makes the next major release (`0.9.3` → `1.0.0`), or, on a
 *   pre-release, the release itself (`1.0.0-alpha.3` → `1.0.0`).
 */
export function bump(current: Version, level: BumpLevel, options: BumpOptions = {}): Version {
  if (options.forceMajor === true) {
    // On a pre-release the deliberate step is the release it was heading for
    // (`1.0.0-alpha.3` → `1.0.0`), never the major after it.
    if (current.pre.length > 0) return { ...current, pre: [] }
    return { major: current.major + 1, minor: 0, patch: 0, pre: [] }
  }
  if (level === 'none') return current
  if (current.pre.length > 0) {
    const pre = [...current.pre]
    const last = pre[pre.length - 1]
    if (typeof last === 'number') pre[pre.length - 1] = last + 1
    else pre.push(1)
    return { ...current, pre }
  }
  const effective: BumpLevel = current.major === 0 && level === 'major' ? 'minor' : level
  switch (effective) {
    case 'major':
      return { major: current.major + 1, minor: 0, patch: 0, pre: [] }
    case 'minor':
      return { major: current.major, minor: current.minor + 1, patch: 0, pre: [] }
    default:
      return { major: current.major, minor: current.minor, patch: current.patch + 1, pre: [] }
  }
}
