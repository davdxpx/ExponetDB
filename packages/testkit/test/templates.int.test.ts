import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ensureTemplate,
  type Fixture,
  serverFor,
  uniqueDatabaseName,
  withSuperuser,
} from '../src/index.ts'

const server = serverFor(17)

describe('building a template on a shared server', () => {
  const name = uniqueDatabaseName('hang').slice(-12)
  const hanging: Fixture = { name, cluster: [], database: ['SELECT pg_sleep(600)'] }
  const databases = () =>
    withSuperuser(server, 'postgres', async (c) => {
      const { rows } = await c.query<{ datname: string }>(
        'SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname',
        [`exdb_tpl_${name}`],
      )
      return rows.map((r) => r.datname)
    })
  let failure: unknown
  let begun: readonly string[] = []
  let next = ''

  // Both builds wait for their turn behind other suites, so they are in the hook.
  beforeAll(async () => {
    failure = await ensureTemplate(server, hanging, 10_000).then(
      () => undefined,
      (error: unknown) => error,
    )
    begun = await databases()
    next = await ensureTemplate(server, { ...hanging, database: ['SELECT 1'] })
  })

  afterAll(async () => {
    const left = await databases()
    await withSuperuser(server, 'postgres', async (c) => {
      for (const database of left) {
        await c.query(`ALTER DATABASE "${database}" WITH IS_TEMPLATE false`)
        await c.query(`DROP DATABASE "${database}" WITH (FORCE)`)
      }
    })
  })

  it('fails on a statement that hangs, by its own error', () => {
    expect(failure).toMatchObject({ code: '57014' })
    // It got as far as the fixture's own statement: the database it was building is there.
    expect(begun).toEqual([expect.stringMatching(/_b$/)])
  })

  it('gives the turn back, so the next template is built', () => {
    expect(next).toMatch(new RegExp(`^exdb_tpl_${name}_`))
  })
})
