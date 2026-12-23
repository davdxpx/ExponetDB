import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'
import type { Person } from './support/node-world.ts'

/**
 * The audit list of somebody whose `audit.read` covers some databases only
 * (authorization.md §1), over the real program and a real PostgreSQL 17
 * Control Store: they get the events of those databases and nothing else.
 */
let w: McpWorld

interface Event {
  readonly id: string
  readonly action: string
  readonly subject: { readonly targetId: string | null }
}

beforeAll(async () => {
  w = await mcpWorld('exdb_it_http_audit_scope')
}, 300_000)

afterAll(async () => {
  await w?.stop()
})

async function audit(person: Person, query = ''): Promise<Event[]> {
  const items: Event[] = []
  let cursor: string | null = null
  do {
    const page = await person.browser.call(
      'GET',
      `/api/v1/audit-events?limit=500${query}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
    )
    expect(page.status, page.text).toBe(200)
    items.push(...page.body.items)
    cursor = page.body.nextCursor
  } while (cursor !== null)
  return items
}

const targetsOf = (events: readonly Event[]) => new Set(events.map((e) => e.subject.targetId))

describe('the audit of some databases', () => {
  it('lists the events of the databases a role covers, and none of the installation', async () => {
    const everything = await audit(w.owner)
    expect(targetsOf(everything)).toEqual(
      new Set([null, w.ids.stagingTarget, w.ids.productionTarget]),
    )
    for (const [email, scope, targets] of [
      [
        'one.environment@example.test',
        { kind: 'environment', environmentId: w.ids.staging },
        [w.ids.stagingTarget],
      ],
      [
        'one.product@example.test',
        { kind: 'product', productId: w.ids.product },
        [w.ids.stagingTarget, w.ids.productionTarget],
      ],
    ] as const) {
      const person = await w.invitePerson(email, 'auditor', scope)
      const seen = await audit(person)
      const expected = (await audit(w.owner)).filter(
        (e) => e.subject.targetId !== null && targets.includes(e.subject.targetId),
      )
      expect(seen.map((e) => e.id)).toEqual(expected.map((e) => e.id))
      expect(targetsOf(seen)).toEqual(new Set(targets))
      // Page by page it is the same list.
      const first = await person.browser.call('GET', '/api/v1/audit-events?limit=1')
      expect(first.body.items.map((e: Event) => e.id)).toEqual([expected[0]?.id])
      // The last page has no cursor: one would say that hidden events follow.
      const whole = await person.browser.call('GET', `/api/v1/audit-events?limit=${seen.length}`)
      expect(whole.body.items).toHaveLength(seen.length)
      expect(whole.body.nextCursor).toBeNull()
      // Their own sign-in is an event of the installation.
      expect(targetsOf(await audit(person, '&actor=self'))).not.toContain(null)
      // Everything about the whole log stays for the global permission.
      for (const path of ['/api/v1/audit-events/chain', '/api/v1/audit-events/export']) {
        const refused = await person.browser.call('GET', path)
        expect(refused.status, path).toBe(403)
      }
    }
  })

  it('stays refused for a database outside the role, and for a role without the audit', async () => {
    const person = await w.invitePerson('staging.auditor@example.test', 'auditor', {
      kind: 'environment',
      environmentId: w.ids.staging,
    })
    const other = await person.browser.call(
      'GET',
      `/api/v1/audit-events?target=${w.ids.productionTarget}`,
    )
    expect([403, 404]).toContain(other.status)
    const developer = await w.invitePerson('staging.developer@example.test', 'developer', {
      kind: 'environment',
      environmentId: w.ids.staging,
    })
    const refused = await developer.browser.call('GET', '/api/v1/audit-events')
    expect([refused.status, refused.body?.code]).toEqual([403, 'PERMISSION_DENIED'])
  })

  it('still shows everything to a global auditor', async () => {
    const auditor = await w.invitePerson('global.auditor@example.test', 'auditor', {
      kind: 'global',
    })
    expect(targetsOf(await audit(auditor))).toContain(null)
  })
})
