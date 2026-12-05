import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The release components (decision D-14, versioning.md §2) and the paths that
 * belong to each.
 *
 * A component owns the directories of its workspace roots and of every
 * workspace package those roots depend on at run time (`dependencies` and
 * `peerDependencies`, transitively), plus a few extra paths that ship with
 * it. Internal packages are never versioned on their own: a change of
 * `packages/contracts` is a change of every component that ships it.
 */

export type ComponentId = 'exponetdb' | 'cli' | 'node-agent' | 'sdk'

export type VersionFile =
  | { readonly kind: 'package-json'; readonly path: string }
  | { readonly kind: 'ts-const'; readonly path: string; readonly name: string }
  | { readonly kind: 'dockerfile-arg'; readonly path: string; readonly name: string }
  | { readonly kind: 'plain'; readonly path: string }

export interface ComponentSpec {
  readonly id: ComponentId
  readonly title: string
  readonly description: string
  /** Workspace directories whose run-time dependency closure ships in the component. */
  readonly workspaceRoots: readonly string[]
  /** Further path prefixes (a trailing `/` marks a directory) or exact files. */
  readonly extraPaths: readonly string[]
  /** The first file is the version's source of truth; the others must agree with it. */
  readonly versionFiles: readonly [VersionFile, ...VersionFile[]]
  readonly changelog: string
  /** Cut by the daily schedule and `release: now`; otherwise only by hand. */
  readonly automatic: boolean
  /** Marked as the repository's "Latest" GitHub release. */
  readonly latest: boolean
}

export const COMPONENTS: readonly ComponentSpec[] = [
  {
    id: 'exponetdb',
    title: 'ExponetDB',
    description: 'the Control Plane image (serve, worker, gateway) with the Web App',
    workspaceRoots: ['apps/server', 'apps/web'],
    // The image bundles the notices and licenses (apps/server/scripts/bundle.ts).
    // Root `package.json` and `bun.lock` are not paths of a component: a
    // lockfile change counts through the packages it changes (lockPackages).
    extraPaths: ['Dockerfile', '.dockerignore', 'THIRD_PARTY_NOTICES.md', 'LICENSE', 'LICENSES/'],
    versionFiles: [
      { kind: 'package-json', path: 'apps/server/package.json' },
      { kind: 'dockerfile-arg', path: 'Dockerfile', name: 'EXPONETDB_VERSION' },
    ],
    changelog: 'apps/server/CHANGELOG.md',
    automatic: true,
    latest: true,
  },
  {
    id: 'cli',
    title: 'ExponetDB CLI',
    description: 'the `exponetdb` command-line client (packed tarball)',
    workspaceRoots: ['apps/cli'],
    extraPaths: ['LICENSE'],
    versionFiles: [
      { kind: 'package-json', path: 'apps/cli/package.json' },
      { kind: 'ts-const', path: 'apps/cli/src/version.ts', name: 'CLI_VERSION' },
    ],
    changelog: 'apps/cli/CHANGELOG.md',
    automatic: true,
    latest: false,
  },
  {
    id: 'node-agent',
    title: 'ExponetDB Node Agent',
    description: 'the node agent and its root helper (Go binaries, systemd units)',
    workspaceRoots: [],
    // The runbook ships inside the release archive (packaging/build.sh).
    extraPaths: ['agent/node/', 'exponetdb-docs/12-operations/node-runbook.md'],
    versionFiles: [{ kind: 'plain', path: 'agent/node/VERSION' }],
    changelog: 'agent/node/CHANGELOG.md',
    automatic: true,
    latest: false,
  },
  {
    id: 'sdk',
    title: 'ExponetDB SDK',
    description: 'the TypeScript SDK (pre-release, not published to a registry)',
    workspaceRoots: ['packages/sdk'],
    extraPaths: [],
    versionFiles: [
      { kind: 'package-json', path: 'packages/sdk/package.json' },
      { kind: 'ts-const', path: 'packages/sdk/src/client.ts', name: 'SDK_VERSION' },
    ],
    changelog: 'packages/sdk/CHANGELOG.md',
    automatic: false,
    latest: false,
  },
]

export const COMPONENT_IDS: readonly ComponentId[] = COMPONENTS.map((c) => c.id)

export function isComponentId(value: string): value is ComponentId {
  return (COMPONENT_IDS as readonly string[]).includes(value)
}

export function componentSpec(id: ComponentId): ComponentSpec {
  const spec = COMPONENTS.find((c) => c.id === id)
  if (spec === undefined) throw new Error(`unknown component ${id}`)
  return spec
}

/** A workspace package: its directory and its run-time dependencies. */
export interface Workspace {
  readonly dir: string
  readonly name: string
  /** Run-time workspace dependencies (package names). */
  readonly deps: readonly string[]
  /** Run-time registry dependencies (package names). */
  readonly external?: readonly string[]
}

/** Reads `apps/*` and `packages/*` (the workspaces of the root package.json besides tooling). */
export function readWorkspaces(root: string): Workspace[] {
  const out: Workspace[] = []
  for (const group of ['apps', 'packages']) {
    const base = join(root, group)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base).sort()) {
      const file = join(base, entry, 'package.json')
      if (!existsSync(file)) continue
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
        name?: string
        dependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
      }
      const all = Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
      const deps = all.filter(([, spec]) => spec.startsWith('workspace:')).map(([name]) => name)
      const external = all
        .filter(([, spec]) => !spec.startsWith('workspace:'))
        .map(([name]) => name)
      out.push({ dir: `${group}/${entry}`, name: manifest.name ?? entry, deps, external })
    }
  }
  return out
}

/** The `packages` section of `bun.lock`: key → run-time dependency names. */
export type LockPackages = ReadonlyMap<string, readonly string[]>

/** Parses `bun.lock` (JSON with trailing commas). */
export function parseLock(text: string): LockPackages {
  const json = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as {
    packages?: Record<string, unknown[]>
  }
  const out = new Map<string, readonly string[]>()
  for (const [key, entry] of Object.entries(json.packages ?? {})) {
    const meta = entry.find((e) => typeof e === 'object' && e !== null && !Array.isArray(e)) as
      | {
          dependencies?: Record<string, string>
          optionalDependencies?: Record<string, string>
          peerDependencies?: Record<string, string>
        }
      | undefined
    out.set(
      key,
      Object.keys({
        ...meta?.dependencies,
        ...meta?.optionalDependencies,
        ...meta?.peerDependencies,
      }),
    )
  }
  return out
}

/**
 * The lockfile keys a component ships: its run-time registry dependencies and
 * everything they need, resolved the way Bun nests keys (`parent/child` before
 * `child`). Dev-only packages (test runners, linters, build tools) are not in it.
 */
export function lockClosure(lock: LockPackages, roots: readonly string[]): Set<string> {
  const seen = new Set<string>()
  const queue: string[] = roots.filter((r) => lock.has(r))
  while (queue.length > 0) {
    const key = queue.shift() ?? ''
    if (seen.has(key)) continue
    seen.add(key)
    for (const dep of lock.get(key) ?? []) {
      const nested = `${key}/${dep}`
      if (lock.has(nested)) queue.push(nested)
      else if (lock.has(dep)) queue.push(dep)
    }
  }
  return seen
}

/** The directories of `roots` and of their transitive run-time workspace dependencies. */
export function closure(workspaces: readonly Workspace[], roots: readonly string[]): string[] {
  const byName = new Map(workspaces.map((w) => [w.name, w]))
  const byDir = new Map(workspaces.map((w) => [w.dir, w]))
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const dir = queue.shift() ?? ''
    if (seen.has(dir)) continue
    const ws = byDir.get(dir)
    if (ws === undefined) throw new Error(`workspace root ${dir} has no package.json`)
    seen.add(dir)
    for (const dep of ws.deps) {
      const target = byName.get(dep)
      if (target !== undefined) queue.push(target.dir)
    }
  }
  return [...seen].sort()
}

export interface PathRules {
  readonly id: ComponentId
  /** Prefixes ending in `/` or exact paths. */
  readonly paths: readonly string[]
  /** `bun.lock` keys of the packages the component ships (see `lockClosure`). */
  readonly lockPackages?: ReadonlySet<string>
}

export function pathRules(workspaces: readonly Workspace[], lock?: LockPackages): PathRules[] {
  return COMPONENTS.map((c) => {
    const dirs = closure(workspaces, c.workspaceRoots)
    const external = workspaces.filter((w) => dirs.includes(w.dir)).flatMap((w) => w.external ?? [])
    return {
      id: c.id,
      paths: [...dirs.map((d) => `${d}/`), ...c.extraPaths],
      lockPackages: lock === undefined ? new Set<string>() : lockClosure(lock, external),
    }
  })
}

/** The rules of a checkout: workspaces and the lockfile of `root`. */
export function readPathRules(root: string): PathRules[] {
  const lockFile = join(root, 'bun.lock')
  const lock = existsSync(lockFile) ? parseLock(readFileSync(lockFile, 'utf8')) : undefined
  return pathRules(readWorkspaces(root), lock)
}

/** A lockfile change as paths: one `bun.lock#<key>` per changed package entry. */
export const LOCK_PATH = 'bun.lock#'

/**
 * Files that never ship and so never make a release on their own: tests,
 * test fixtures, and the changelog the train itself writes.
 */
export function isShippedPath(path: string): boolean {
  if (/(?:^|\/)(?:test|tests|__tests__|testdata|fixtures)\//.test(path)) return false
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) return false
  if (/_test\.go$/.test(path)) return false
  if (/(?:^|\/)CHANGELOG\.md$/.test(path)) return false
  return true
}

function matches(path: string, rule: string): boolean {
  return rule.endsWith('/') ? path.startsWith(rule) : path === rule
}

function ruleMatches(r: PathRules, path: string): boolean {
  if (path.startsWith(LOCK_PATH)) return r.lockPackages?.has(path.slice(LOCK_PATH.length)) ?? false
  return r.paths.some((rule) => matches(path, rule))
}

/** The components whose shipped paths a change touches. */
export function componentsForPaths(
  rules: readonly PathRules[],
  paths: readonly string[],
): ComponentId[] {
  const shipped = paths.filter(isShippedPath)
  return rules.filter((r) => shipped.some((p) => ruleMatches(r, p))).map((r) => r.id)
}
