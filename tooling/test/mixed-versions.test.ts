import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * `mixed-versions.sh old-server` puts a few test files of this commit into the newest release of the
 * server. The files of `apps/server` they import have to be there or come along, and the scenarios of
 * the release have to find in them what they import. What the packages of the release export, only the
 * drill shows.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const script = readFileSync(`${ROOT}tooling/dev/mixed-versions.sh`, 'utf8')
const SUPPORT = 'apps/server/test/support'
const copied = new Map(
  (
    /^for world in (.+); do\n {2}world="apps\/server\/test\/support\/\$world\.ts"$/m.exec(
      script,
    )?.[1] ?? ''
  )
    .split(' ')
    .map((name) => `${SUPPORT}/${name}.ts`)
    .map((path) => [path, readFileSync(`${ROOT}${path}`, 'utf8')]),
)

/** The files of the repository a source imports or exports from, each with the names it takes. */
function taken(path: string, source: string): { path: string; names: string[] }[] {
  const from = /^(?:import|export)\s(?:([^'"]*?)\sfrom\s)?['"](\.[^'"]+)['"]/gm
  return [...source.matchAll(from)].map((m) => ({
    path: posix.join(posix.dirname(path), m[2] ?? ''),
    names: (/\{([^}]*)\}/.exec(m[1] ?? '')?.[1] ?? '')
      .split(',')
      .map((name) =>
        name
          .trim()
          .replace(/^type /, '')
          .replace(/ as .*$/s, ''),
      )
      .filter((name) => name !== ''),
  }))
}

/** Whether a source exports a name, by a declaration or in a list. */
function gives(source: string, name: string): boolean {
  const declared = `^export (?:declare |abstract |async )*(?:function\\*?|const|let|class|interface|type|enum) ${name}\\b`
  const inList = `^export (?:type )?\\{[^}]*\\b${name}\\b[^}]*\\}`
  return new RegExp(`${declared}|${inList}`, 'm').test(source)
}

function missing(
  importer: string,
  source: string,
  read: (path: string) => string | undefined,
): string[] {
  return taken(importer, source).flatMap(({ path, names }) => {
    const target = read(path)
    if (target === undefined) return [`${importer}: ${path}`]
    return names.filter((n) => !gives(target, n)).map((n) => `${importer}: ${n} of ${path}`)
  })
}

describe('the old server with the test world of this commit', () => {
  const tag = git('tag', '--list', 'exponetdb@*', '--sort=-version:refname')
    .split('\n')
    .find((t) => /@[0-9.]+$/.test(t))
  if (tag === undefined) throw new Error('no release exponetdb@*: git fetch --tags')
  const old = new Set(git('ls-tree', '-r', '--name-only', tag, 'apps/server').split('\n'))
  const known = new Map<string, string>(copied)
  const mixed = (path: string) => {
    if (!known.has(path) && old.has(path)) known.set(path, git('show', `${tag}:${path}`))
    return known.get(path)
  }

  it('has everything the copied files import', () => {
    expect([...copied.keys()]).toContain(`${SUPPORT}/host-world.ts`)
    expect([...copied].flatMap(([path, source]) => missing(path, source, mixed))).toEqual([])
  })

  it('finds in the copied files everything its scenarios import', () => {
    const scenarios = [...old].filter((p) =>
      /^apps\/server\/test\/(?:host|support)\/.+\.ts$/.test(p),
    )
    expect(scenarios.length).toBeGreaterThan(5)
    expect(scenarios.flatMap((path) => missing(path, mixed(path) ?? '', mixed))).toEqual([])
  })

  it('would notice a file and a name that are missing', () => {
    const source = "import { a, type B, c as d } from './x.ts'\nimport {\n  e,\n} from '../y.ts'\n"
    const files: Record<string, string> = { 'p/q/x.ts': 'export const a = 1\nexport { c }\n' }
    expect(missing('p/q/z.ts', source, (path) => files[path])).toEqual([
      'p/q/z.ts: B of p/q/x.ts',
      'p/q/z.ts: p/y.ts',
    ])
  })
})
