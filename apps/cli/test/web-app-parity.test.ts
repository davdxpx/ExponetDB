import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actionDefinition, isActionId, ROUTE_LIST } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { commandName } from '../src/cli/spec.ts'
import { COMMANDS } from '../src/commands/index.ts'
import {
  CLI_ONLY,
  DATABASE_PAGES,
  type Difference,
  PAGES,
  WEB_APP_ONLY,
} from './web-app-parity/registry.ts'

/**
 * The CLI and the Web App offer the same things, or `web-app-parity/registry.ts` says why not.
 * Both name the operation they call as a quoted string (`'listTargets'`), typed by the SDK's
 * operations table (or, for a few, its address), so reading the two sources as text is enough: no server, no browser.
 */
const apps = fileURLToPath(new URL('../..', import.meta.url))

function sourceOf(app: 'web' | 'cli'): string {
  const dir = join(apps, app, 'src')
  return (
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n')
      // A type that names an operation does not call it.
      .replace(/ResponseOf<'\w+'>/g, '')
  )
}

const operations = (used: (r: (typeof ROUTE_LIST)[number]) => boolean) =>
  new Set(ROUTE_LIST.filter(used).map((r) => r.operationId as string))

const webSource = sourceOf('web')
const cliSource = sourceOf('cli')
// The Web App calls the own profile and picture by address, not by name.
const web = operations(
  (r) => webSource.includes(`'${r.operationId}'`) || webSource.includes(`'/api/v1${r.path}'`),
)
const cli = operations((r) => cliSource.includes(`'${r.operationId}'`))

/** The server refuses the action to the CLI, whatever the CLI does. */
const browserOnly = new Set(
  ROUTE_LIST.filter(
    (r) => isActionId(r.action) && !actionDefinition(r.action).clientKinds.includes('cli'),
  ).map((r) => r.operationId as string),
)

const WHERE = 'apps/cli/test/web-app-parity/registry.ts'

describe('the CLI and the Web App (15-cli/README.md §11)', () => {
  it('reads the operations of both sources', () => {
    expect(web.size).toBeGreaterThan(150)
    expect(cli.size).toBeGreaterThan(100)
  })

  it('offers in the CLI what the Web App offers, or says why not', () => {
    const missing = [...web].filter(
      (id) => !cli.has(id) && !browserOnly.has(id) && !Object.hasOwn(WEB_APP_ONLY, id),
    )
    expect(missing, `add a CLI command, or a reason to WEB_APP_ONLY in ${WHERE}`).toEqual([])
  })

  it('offers in the Web App what the CLI offers, or says why not', () => {
    const missing = [...cli].filter((id) => !web.has(id) && !Object.hasOwn(CLI_ONLY, id))
    expect(missing, `add it to the Web App, or a reason to CLI_ONLY in ${WHERE}`).toEqual([])
  })

  it('keeps no difference that is none', () => {
    const stale = [
      ...Object.keys(WEB_APP_ONLY).filter((id) => !web.has(id) || cli.has(id)),
      ...Object.keys(WEB_APP_ONLY).filter((id) => browserOnly.has(id)),
      ...Object.keys(CLI_ONLY).filter((id) => !cli.has(id) || web.has(id)),
    ]
    expect(stale, `remove these from ${WHERE}`).toEqual([])
  })
})

/** The pages one list of `navigation.ts` declares, as `<path> <label>`. */
function pagesOf(list: 'GLOBAL_NAV' | 'TARGET_NAV', field: 'path' | 'suffix'): string[] {
  const text = readFileSync(join(apps, 'web/src/shell/navigation.ts'), 'utf8')
  const start = text.indexOf(`export const ${list}`)
  const body = text.slice(start, text.indexOf('\n]\n', start))
  const entry = new RegExp(`label: '([^']+)',\\s*${field}: '([^']*)'`, 'g')
  const pages = [...body.matchAll(entry)].map(([, label, path]) => `${path} ${label}`)
  // Every entry was read, whatever the order of its fields.
  expect(pages).toHaveLength(body.match(/\bid: '/g)?.length ?? 0)
  return pages
}

describe('the pages of the Web App', () => {
  const names = new Set(COMMANDS.map(commandName))
  const lists = [
    ['the navigation', pagesOf('GLOBAL_NAV', 'path'), PAGES],
    ['a database', pagesOf('TARGET_NAV', 'suffix'), DATABASE_PAGES],
  ] as const

  for (const [what, pages, entries] of lists) {
    it(`have their commands: ${what}`, () => {
      expect(Object.keys(entries).sort(), `update the pages in ${WHERE}`).toEqual([...pages].sort())
      const unknown = Object.values(entries)
        .filter((v): v is readonly string[] => Array.isArray(v))
        .flat()
        .filter((name) => !names.has(name))
      expect(unknown, 'commands by their canonical names').toEqual([])
    })
  }
})

describe('every difference', () => {
  it('has a reason a person can read', () => {
    const all: readonly Difference[] = [
      ...Object.values(WEB_APP_ONLY),
      ...Object.values(CLI_ONLY),
      ...[...Object.values(PAGES), ...Object.values(DATABASE_PAGES)].filter(
        (v): v is Difference => !Array.isArray(v),
      ),
    ]
    expect(all.filter((d) => !/^.{20,}\.$/.test(d.reason))).toEqual([])
  })
})
