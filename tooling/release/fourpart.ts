/**
 * The four-part version of the main application `exponetdb`
 * (MAJOR.MAJORFEATURE.FEATURE.PATCH; owner decision of 2026-12-06,
 * versioning.md §3a). The other components keep SemVer (`semver.ts`).
 *
 * Unlike SemVer, the version is counted per pull request in first-parent
 * merge order: each merge applies its own step, so three features are three
 * steps (0.9.5.1 → 0.9.6.0 → 0.9.7.0 → 0.9.8.0), not one bundled maximum.
 */

export interface FourPart {
  readonly major: number
  readonly majorFeature: number
  readonly feature: number
  readonly patch: number
}

/** What one merge does to a four-part version, from strongest to weakest. */
export type FourStep = 'major' | 'major-feature' | 'feature' | 'patch' | 'none'

const ORDER: Record<FourStep, number> = {
  none: 0,
  patch: 1,
  feature: 2,
  'major-feature': 3,
  major: 4,
}

/** Exactly four non-negative integers without leading zeros. */
export const FOUR_PART = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function parseFourPart(text: string): FourPart | undefined {
  const m = FOUR_PART.exec(text)
  if (m === null) return undefined
  const [major, majorFeature, feature, patch] = [m[1], m[2], m[3], m[4]].map(Number)
  if (
    [major, majorFeature, feature, patch].some((n) => n === undefined || !Number.isSafeInteger(n))
  ) {
    return undefined
  }
  return {
    major: major ?? 0,
    majorFeature: majorFeature ?? 0,
    feature: feature ?? 0,
    patch: patch ?? 0,
  }
}

export function mustParseFourPart(text: string, where: string): FourPart {
  const v = parseFourPart(text)
  if (v === undefined) {
    throw new Error(
      `${where}: "${text}" is not a four-part version MAJOR.MAJORFEATURE.FEATURE.PATCH (four non-negative integers, no leading zeros)`,
    )
  }
  return v
}

export function formatFourPart(v: FourPart): string {
  return `${v.major}.${v.majorFeature}.${v.feature}.${v.patch}`
}

export function compareFourPart(a: FourPart, b: FourPart): number {
  for (const k of ['major', 'majorFeature', 'feature', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] - b[k]
  }
  return 0
}

export function maxStep(steps: Iterable<FourStep>): FourStep {
  let best: FourStep = 'none'
  for (const s of steps) if (ORDER[s] > ORDER[best]) best = s
  return best
}

/** One merge's step. */
export function applyStep(v: FourPart, step: FourStep): FourPart {
  switch (step) {
    case 'major':
      return { major: v.major + 1, majorFeature: 0, feature: 0, patch: 0 }
    case 'major-feature':
      return { ...v, majorFeature: v.majorFeature + 1, feature: 0, patch: 0 }
    case 'feature':
      return { ...v, feature: v.feature + 1, patch: 0 }
    case 'patch':
      return { ...v, patch: v.patch + 1 }
    case 'none':
      return v
  }
}

/** The steps of the pending merges, applied one by one in merge order. */
export function applySteps(start: FourPart, steps: readonly FourStep[]): FourPart {
  return steps.reduce(applyStep, start)
}
