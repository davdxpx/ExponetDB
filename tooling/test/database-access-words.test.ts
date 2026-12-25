import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * `exponetdb schema access` and the page "Database access" say the same thing in the same words:
 * what stands out about a role, and what is not known. A sentence changed on one side only would
 * let two people talk about one answer in two ways.
 */
const source = (path: string): string =>
  readFileSync(new URL(`../../apps/${path}`, import.meta.url), 'utf8')
const cli = source('cli/src/commands/database-access.ts')

/** The messages of the page, which start with a capital letter; the command writes them in lines. */
const messages = Object.fromEntries(
  [
    ...source('web/src/lib/i18n/messages/database-access.ts').matchAll(
      /'(dbAccess\.[\w.]+)':\s*'([^'\n]+)'/g,
    ),
  ].map((m) => [m[1] ?? '', `${(m[2] ?? '').charAt(0).toLowerCase()}${(m[2] ?? '').slice(1)}`]),
)

/** The entries of `const <name> … = { … }` in the source of the command. */
function table(name: string): Record<string, string> {
  const body = new RegExp(`const ${name}\\b[^=]*= \\{\\n(.*?)\\n\\}`, 's').exec(cli)?.[1] ?? ''
  return Object.fromEntries(
    [...body.matchAll(/(\w+):\s*'([^'\n]+)'/g)].map((m) => [m[1] ?? '', m[2] ?? '']),
  )
}

const page = (prefix: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(messages)
      .filter(([key]) => key.startsWith(prefix) && /^[a-z_]+$/.test(key.slice(prefix.length)))
      .map(([key, text]) => [key.slice(prefix.length), text]),
  )

/** Words of the page around the ones it shares with the command. */
const PAGE_ONLY = new Set([
  'title',
  'description',
  'more',
  'after',
  'through',
  'noLogin',
  'oneStep',
])
const shared = (all: Record<string, string>) =>
  Object.fromEntries(Object.entries(all).filter(([key]) => !PAGE_ONLY.has(key)))

describe('the words of the page "Database access" are those of the command', () => {
  it('says the same about what stands out', () => {
    const command = table('STANDOUT')
    expect(Object.keys(command)).toHaveLength(10)
    expect(shared(page('dbAccess.standouts.'))).toEqual(command)
  })

  it('says the same about what is not known', () => {
    const command = table('LIMIT')
    expect(Object.keys(command)).toHaveLength(11)
    expect(shared(page('dbAccess.limits.'))).toEqual(command)
  })

  it.each([
    'dbAccess.rows.not_applicable',
    'dbAccess.rows.off',
    'dbAccess.rows.bypassedOwner',
    'dbAccess.rows.bypassed',
    'dbAccess.rows.notByName',
    'dbAccess.rows.canSwitchOff',
    'dbAccess.rows.nothing',
    'dbAccess.rows.untilOwner',
    'dbAccess.rows.noRight',
    'dbAccess.way.public',
    'dbAccess.way.ownerRights',
    'dbAccess.ownerOnly',
    'dbAccess.answer.none',
    'dbAccess.role.functions.attach',
    'dbAccess.role.functions.notAttach',
    'dbAccess.relation.views.copyRows',
    'dbAccess.relation.views.callerRows',
    'dbAccess.relation.views.policed',
  ])('%s is a sentence of the command', (key) => {
    expect(messages[key]).toBeDefined()
    expect(cli.toLowerCase()).toContain(messages[key]?.toLowerCase())
  })
})
