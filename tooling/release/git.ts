import { execFileSync } from 'node:child_process'
import { type ComponentId, componentSpec, LOCK_PATH } from './components.ts'
import { compareFor, tagVersion } from './scheme.ts'
import type { Change } from './train.ts'

/** Read-only access to the local clone (the workflow checks out main with full history and tags). */
export class Git {
  readonly #root: string
  readonly #env: NodeJS.ProcessEnv

  constructor(root: string, env: NodeJS.ProcessEnv = process.env) {
    this.#root = root
    this.#env = env
  }

  run(args: readonly string[]): string {
    return execFileSync('git', args, {
      cwd: this.#root,
      env: this.#env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  tryRun(args: readonly string[]): string | undefined {
    try {
      return this.run(args)
    } catch {
      return undefined
    }
  }

  resolve(ref: string): string {
    const sha = this.tryRun(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim()
    if (sha === undefined || sha.length === 0) throw new Error(`git: ${ref} is not a commit`)
    return sha
  }

  /** Needs the full history: a shallow clone without the commits between the two says no. */
  isAncestor(ancestor: string, of: string): boolean {
    try {
      this.run(['merge-base', '--is-ancestor', ancestor, of])
      return true
    } catch (e) {
      // 1 is git's no; anything else (such as a missing commit) is no answer.
      if ((e as { status?: unknown }).status === 1) return false
      throw e
    }
  }

  /**
   * The paths a commit changed against its first parent; `bun.lock` becomes
   * one `bun.lock#<key>` per changed package entry, so a lockfile change counts
   * only for the components that ship one of those packages.
   */
  changedPaths(sha: string): string[] {
    const files = this.run(['diff', '--name-only', '--no-renames', `${sha}^1`, sha])
      .split('\n')
      .filter((f) => f.length > 0)
    if (!files.includes('bun.lock')) return files
    const diff = this.run(['diff', '--unified=0', `${sha}^1`, sha, '--', 'bun.lock'])
    return [
      ...files.filter((f) => f !== 'bun.lock'),
      ...lockKeys(diff).map((k) => `${LOCK_PATH}${k}`),
    ]
  }

  /** A file at a commit, or `undefined` when the commit does not have it. */
  show(commit: string, path: string): string | undefined {
    return this.tryRun(['show', `${commit}:${path}`])
  }

  /** Every tag `<component>@<version>` with the commit it points to. */
  componentTags(component: ComponentId): { tag: string; version: string; sha: string }[] {
    const out = this.run([
      'tag',
      '--list',
      `${component}@*`,
      '--format=%(refname:strip=2)%09%(*objectname)%09%(objectname)',
    ])
    return out
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => {
        const [tag = '', peeled = '', object = ''] = l.split('\t')
        // The version the tag stands for (a legacy base maps to its value).
        return {
          tag,
          version: tagVersion(component, tag.slice(component.length + 1)) ?? '',
          sha: peeled.length > 0 ? peeled : object,
        }
      })
      .filter((t) => t.version !== '')
  }

  /**
   * First-parent commits in `(base, head]`, oldest first, with the files each
   * changed against its first parent (a merge commit's diff is its pull request).
   * Labels are filled in by the caller from the pull requests.
   */
  changes(base: string, head: string): Change[] {
    const log = this.run([
      'log',
      '--first-parent',
      '--reverse',
      '--format=%H%x1f%s%x1e',
      `${base}..${head}`,
    ])
    return log
      .split('\x1e')
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .map((record) => {
        const [sha = '', subject = ''] = record.split('\x1f')
        return { sha, subject, files: this.changedPaths(sha), labels: [] }
      })
  }
}

export interface BaseTag {
  readonly tag: string
  readonly version: string
  readonly sha: string
}

export type BaseTagResult =
  | { readonly ok: true; readonly base: BaseTag }
  | { readonly ok: false; readonly problem: string }

/**
 * The newest tag of a component that is an ancestor of `head`. A missing base
 * is an explained failure, never a silent "nothing to release" (the REOSA
 * train stopped releasing without a red run when its base tag was gone).
 */
export function findBaseTag(git: Git, component: ComponentId, head: string): BaseTagResult {
  const tags = git.componentTags(component)
  const reachable = tags.filter((t) => git.isAncestor(t.sha, head))
  if (reachable.length === 0) {
    const elsewhere = tags.map((t) => t.tag).join(', ')
    return {
      ok: false,
      problem:
        `${component} has no base tag on main: no tag "${component}@<version>" is an ancestor of ${head.slice(0, 12)}` +
        (elsewhere.length > 0 ? ` (tags off main: ${elsewhere})` : '') +
        `. Create it deliberately with "bun run release bootstrap <commit>" (versioning.md §7); the train never guesses a base.`,
    }
  }
  const spec = componentSpec(component)
  reachable.sort((a, b) => compareFor(spec, b.version, a.version))
  const best = reachable[0]
  if (best === undefined) return { ok: false, problem: `${component}: no base tag` }
  return { ok: true, base: best }
}

/** The package keys whose entries a `bun.lock` diff adds, removes or changes. */
export function lockKeys(diff: string): string[] {
  const keys = new Set<string>()
  for (const line of diff.split('\n')) {
    const m = /^[+-] {4}"((?:@[^"/]+\/)?[^"]+)": \["/.exec(line)
    if (m?.[1] !== undefined) keys.add(m[1])
  }
  return [...keys].sort()
}
