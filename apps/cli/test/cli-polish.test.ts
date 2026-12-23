import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { countLine } from '../src/output/format.ts'
import { FakeApi, ok, ulid } from './fake-api.ts'

/**
 * TC-064 (CLI read polish): `--limit 0` and `--limit -1` answered one item plus a `Next:` cursor,
 * `--limit 10001` was accepted although the help says "1 to 10000", and the count line said
 * "2 identitys".
 */
let api: FakeApi

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on('GET', '/servers', ok('listServers', { items: [], nextCursor: null }))
})
afterEach(() => api.close())

describe('--limit (TC-064)', () => {
  it.each(['0', '-1', '10001', '1.5'])(
    'refuses %s as a usage error and asks nothing',
    async (limit) => {
      const r = await api.cli(['server', 'list', '--limit', limit])
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/--limit/)
      expect(api.requests.filter((q) => q.path === '/servers')).toEqual([])
    },
  )

  it.each(['1', '50', '10000'])('takes %s', async (limit) => {
    expect((await api.cli(['server', 'list', '--limit', limit])).code).toBe(0)
  })
})

describe('a list the CLI narrows itself', () => {
  it('goes on behind the last node shown, although the page held more', async () => {
    const [mine, other] = [ulid('srv', 1), ulid('srv', 2)]
    const nodes = [other, mine, other, mine, mine, other].map((serverId, n) => ({
      id: ulid('nod', n + 1),
      serverId,
      state: 'active',
      agentVersion: null,
      protocolMajor: null,
      lastHeartbeatAt: null,
      clockSkewMs: null,
      capabilities: [],
    }))
    const server = {
      id: mine,
      displayName: 'db-01',
      provider: 'other',
      location: null,
      derivedTier: null,
      observedFacts: null,
      state: 'active',
      retiredAt: null,
    }
    api.on('GET', `/servers/${mine}`, ok('getServer', server))
    api.on('GET', '/nodes', (req) => {
      const from = Number(req.query.get('cursor') ?? 0)
      const to = from + Number(req.query.get('limit'))
      return ok('listNodes', {
        items: nodes.slice(from, to),
        nextCursor: to < nodes.length ? String(to) : null,
      })
    })
    const shown: string[] = []
    let next: string[] = []
    for (let page = 0; page < 5; page++) {
      const r = await api.cli([
        ...['node', 'list', '--server', mine, '--limit', '1', '--output', 'json'],
        ...next,
      ])
      expect(r.code, r.stderr).toBe(0)
      const doc = JSON.parse(r.stdout)
      shown.push(...doc.data.items.map((n: { id: string }) => n.id))
      const cursor = / --cursor (\S+)$/.exec(doc.next?.[0] ?? '')?.[1]
      if (cursor === undefined) break
      next = ['--cursor', cursor]
    }
    expect(shown).toEqual([ulid('nod', 2), ulid('nod', 4), ulid('nod', 5)])
  })
})

describe('the count line (TC-064)', () => {
  it.each([
    [1, 'identity', '1 identity'],
    [2, 'identity', '2 identities'],
    [2, 'target', '2 targets'],
    [2, 'index', '2 indexes'],
    [0, 'match', '0 matches'],
    [2, 'key', '2 keys'],
  ])('%i %s reads %s', (n, noun, text) => {
    expect(countLine(n, noun, false)).toMatchObject({ lines: [text] })
  })
})
