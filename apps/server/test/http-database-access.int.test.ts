import type { Scope } from '@exponetdb/contracts'
import { runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'

/**
 * Who may do what, over the real program and a PostgreSQL 17 target
 * (database-access.md §4): both permissions are asked for, a target the
 * caller may not see reads as not found, and an unknown role or table is a
 * refusal, never an empty answer. What the answers say is held against
 * PostgreSQL in `packages/diagnostics/test/access.int.test.ts`.
 */
const pg17 = serverFor(17)
let w: McpWorld
const role = `exdb_http_access_${Date.now().toString(36)}`

beforeAll(async () => {
  w = await mcpWorld('exdb_it_http_access')
  await runAsSuperuser(pg17, w.ids.stagingDatabase, [
    `CREATE ROLE ${role}`,
    'CREATE TABLE public.ledger (id bigint, office integer)',
    'ALTER TABLE public.ledger ENABLE ROW LEVEL SECURITY',
    `GRANT SELECT ON public.ledger TO ${role}`,
  ])
}, 600_000)

afterAll(async () => {
  if (w === undefined) return
  await runAsSuperuser(pg17, w.ids.stagingDatabase, [
    `DROP OWNED BY ${role}`,
    `DROP ROLE ${role}`,
  ]).finally(() => w.stop())
})

const base = () => `/api/v1/targets/${w.ids.stagingTarget}/access`
const paths = () => [base(), `${base()}/roles/${role}`, `${base()}/relations/public.ledger`]
const get = async (scopes: readonly Scope[], path: string) =>
  w.rest(await w.apiToken(scopes, ['nonprod']), 'GET', path)

describe('access to a target database over REST', () => {
  it('answers the three questions with both permissions', async () => {
    const [all, one, table] = await Promise.all(
      paths().map((p) => get(['schema.read', 'diagnostics.read'], p)),
    )
    expect(all?.status, all?.text).toBe(200)
    expect(all?.body.roles.find((r: { name: string }) => r.name === role)).toMatchObject({
      login: false,
      reads: 1,
      changes: 0,
      readsPastPolicies: 0,
      readsPastPoliciesElsewhere: 0,
      standouts: [],
    })
    expect(one?.status, one?.text).toBe(200)
    expect(one?.body.relations).toMatchObject({
      total: 1,
      items: [
        {
          name: 'ledger',
          asItself: {
            privileges: ['SELECT'],
            rows: { state: 'policies', commands: [{ command: 'SELECT', noRows: true }] },
          },
        },
      ],
    })
    expect(table?.status, table?.text).toBe(200)
    expect(table?.body.relation).toMatchObject({ name: 'ledger', rowSecurity: true, forced: false })
    expect(table?.body.roles.items.map((r: { role: string }) => r.role)).toContain(role)
  })

  it.each(['schema.read', 'diagnostics.read'] as const)(
    'refuses a grant that holds only %s',
    async (held) => {
      for (const path of paths()) {
        const r = await get([held], path)
        expect(r.status, `${path}: ${r.text}`).toBe(403)
        expect(r.text).not.toContain('ledger')
      }
    },
  )

  it('shows a person nothing of a target outside what they may read', async () => {
    const auditor = await w.invitePerson(`access-${Date.now()}@example.test`, 'viewer', {
      kind: 'target',
      targetId: w.ids.productionTarget,
    })
    for (const path of paths()) {
      const r = await auditor.browser.call('GET', path)
      expect([r.status, r.body.code], r.text).toEqual([404, 'TARGET_NOT_FOUND'])
    }
  })

  it('follows a role that somebody gave in one project only', async () => {
    await w.planAndApply('/api/v1/projects', {
      product: w.ids.slug,
      slug: 'elsewhere',
      displayName: 'Elsewhere',
    })
    const projects = await w.owner.browser.call('GET', `/api/v1/projects?product=${w.ids.slug}`)
    const other = projects.body.items.find((p: { slug: string }) => p.slug === 'elsewhere').id
    const here = await w.invitePerson(`here-${Date.now()}@example.test`, 'viewer', {
      kind: 'project',
      projectId: w.ids.project,
    })
    const elsewhere = await w.invitePerson(`elsewhere-${Date.now()}@example.test`, 'admin', {
      kind: 'project',
      projectId: other,
    })
    for (const path of paths()) {
      const read = await here.browser.call('GET', path)
      expect(read.status, `${path}: ${read.text}`).toBe(200)
      const refused = await elsewhere.browser.call('GET', path)
      expect([refused.status, refused.body.code], refused.text).toEqual([404, 'TARGET_NOT_FOUND'])
      expect(refused.text).not.toContain(role)
    }
    const sides = {
      left: { target: w.ids.stagingTarget },
      right: { target: w.ids.productionTarget },
    }
    const compare = '/api/v1/access-comparisons'
    const compared = await here.browser.call('POST', compare, sides)
    expect(compared.status, compared.text).toBe(200)
    const refused = await elsewhere.browser.call('POST', compare, sides)
    expect([refused.status, refused.body.code], refused.text).toEqual([404, 'TARGET_NOT_FOUND'])
  })

  describe('the comparison of two databases', () => {
    const path = '/api/v1/access-comparisons'
    const sides = () => ({
      left: { target: w.ids.stagingTarget },
      right: { target: w.ids.productionTarget },
    })
    const both = ['schema.read', 'diagnostics.read'] as const

    it('names what one side has and the other has not', async () => {
      const r = await w.rest(await w.apiToken(both, ['nonprod', 'prod']), 'POST', path, sides())
      expect(r.status, r.text).toBe(200)
      expect(r.body).toMatchObject({
        left: { targetId: w.ids.stagingTarget, pgMajor: 17 },
        right: { targetId: w.ids.productionTarget, pgMajor: 17 },
        same: false,
      })
      expect(r.body.relationsOnOneSide.left.items).toContainEqual({
        schema: 'public',
        name: 'ledger',
      })
    })

    it('needs both permissions on both sides, and shows nothing without them', async () => {
      const refused = async (scopes: readonly Scope[], environments: ('nonprod' | 'prod')[]) => {
        const r = await w.rest(await w.apiToken(scopes, environments), 'POST', path, sides())
        expect(r.text).not.toContain('ledger')
        return r.status
      }
      expect(await refused(['schema.read'], ['nonprod', 'prod'])).toBe(403)
      expect(await refused(['diagnostics.read'], ['nonprod', 'prod'])).toBe(403)
      expect([403, 404]).toContain(await refused(both, ['nonprod']))
      expect([403, 404]).toContain(await refused(both, ['prod']))
    })

    it('reads as not found for a person who may see one side only', async () => {
      const auditor = await w.invitePerson(`compare-${Date.now()}@example.test`, 'viewer', {
        kind: 'target',
        targetId: w.ids.productionTarget,
      })
      const { left, right } = sides()
      for (const body of [
        { left, right },
        { left: right, right: left },
      ]) {
        const r = await auditor.browser.call('POST', path, body)
        expect([r.status, r.body.code], r.text).toEqual([404, 'TARGET_NOT_FOUND'])
      }
    })

    it('refuses the same target twice and a pair with a role that is not there', async () => {
      const token = await w.apiToken(both, ['nonprod', 'prod'])
      const { left } = sides()
      const twice = await w.rest(token, 'POST', path, { left, right: left })
      expect([twice.status, twice.body.code], twice.text).toEqual([422, 'VALIDATION_FAILED'])
      const pair = await w.rest(token, 'POST', path, {
        ...sides(),
        rolePairs: [{ left: role, right: 'nobody_here' }],
      })
      expect([pair.status, pair.body.code], pair.text).toEqual([422, 'VALIDATION_FAILED'])
      expect(pair.text).toContain('/rolePairs/0/right')
    })
  })

  it('refuses an unknown role and an unknown table', async () => {
    for (const path of ['/roles/nobody_here', '/relations/public.nothing', '/relations/nothing']) {
      const r = await get(['schema.read', 'diagnostics.read'], `${base()}${path}`)
      expect([r.status, r.body.code], `${path}: ${r.text}`).toEqual([404, 'NOT_FOUND'])
    }
  })
})
