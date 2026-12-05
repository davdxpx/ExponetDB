import type { BumpLevel } from './semver.ts'

/**
 * Conventional Commit titles (pull-requests.md §2). A pull request title is
 * its changelog entry: the merge commit on main is `<title> (#<number>)`.
 */

/** Types and what they do to a component's version. */
export const TYPES = {
  feat: 'minor',
  fix: 'patch',
  perf: 'patch',
  security: 'patch',
  revert: 'patch',
  refactor: 'none',
  docs: 'none',
  test: 'none',
  ci: 'none',
  build: 'none',
  chore: 'none',
  style: 'none',
} as const satisfies Record<string, BumpLevel>

export type TitleType = keyof typeof TYPES

export const MAX_TITLE_LENGTH = 100

export interface Title {
  readonly type: TitleType
  readonly scope: string | undefined
  readonly breaking: boolean
  readonly description: string
  /** The pull request number of a merge subject `… (#78)`. */
  readonly pr: number | undefined
}

export type TitleResult =
  | { readonly ok: true; readonly title: Title }
  | { readonly ok: false; readonly problem: string }

const SHAPE = /^([a-z]+)(?:\(([^()]*)\))?(!)?: (.*)$/
const SCOPE = /^[a-z0-9][a-z0-9./-]*(?:,[a-z0-9][a-z0-9./-]*)*$/
const PR_SUFFIX = / \(#(\d+)\)$/

export function isTitleType(value: string): value is TitleType {
  return Object.hasOwn(TYPES, value)
}

/**
 * Parses a title. `merge: true` accepts (and strips) the `(#N)` suffix of a
 * merge subject on main; a pull request title must not carry one.
 */
export function parseTitle(text: string, options: { merge?: boolean } = {}): TitleResult {
  let rest = text
  let pr: number | undefined
  const suffix = PR_SUFFIX.exec(rest)
  if (suffix !== null) {
    if (options.merge !== true) {
      return { ok: false, problem: 'the title carries a "(#N)" suffix; GitHub adds it on merge' }
    }
    pr = Number(suffix[1])
    rest = rest.slice(0, suffix.index)
  }
  const m = SHAPE.exec(rest)
  if (m === null) {
    return {
      ok: false,
      problem: 'the title is not "<type>(<scope>)!: <description>" (scope and "!" are optional)',
    }
  }
  const [, type = '', scope, bang, description = ''] = m
  if (!isTitleType(type)) {
    return {
      ok: false,
      problem: `"${type}" is not a known type (${Object.keys(TYPES).join(', ')})`,
    }
  }
  if (scope !== undefined && !SCOPE.test(scope)) {
    return {
      ok: false,
      problem: `the scope "${scope}" is not lowercase words separated by "-", "/", "." or ","`,
    }
  }
  if (description.trim() !== description || description.length === 0) {
    return { ok: false, problem: 'the description is empty or has surrounding spaces' }
  }
  if (options.merge !== true) {
    if (/[.!?]$/.test(description)) {
      return { ok: false, problem: 'the description ends with punctuation' }
    }
    if (/^(?:wip|draft)\b/i.test(description)) {
      return { ok: false, problem: 'a "WIP" title is a draft pull request instead' }
    }
    if (rest.length > MAX_TITLE_LENGTH) {
      return {
        ok: false,
        problem: `the title is ${rest.length} characters long; at most ${MAX_TITLE_LENGTH}`,
      }
    }
  }
  return {
    ok: true,
    title: { type, scope, breaking: bang === '!', description, pr },
  }
}

/** A release commit of the train; never a changelog entry itself. */
export function isReleaseSubject(subject: string): boolean {
  return /^chore\(release\)(?:!)?: /.test(subject)
}
