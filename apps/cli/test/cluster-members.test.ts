import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeApi, ok, ulid } from './fake-api.ts'

/** The members of a cluster (ADR-0043 §1): the servers that hold a standby. */
let api: FakeApi
const CLS = ulid('cls', 1)
const SRV = ulid('srv', 2)
const HASH = `sha256:${'a'.repeat(64)}`
const T = '2026-12-24T10:00:00.000Z'

const planned = (kind: string) => ({
  id: ulid('pln', 8),
  kind,
  kindVersion: 1,
  class: 'high',
  state: 'active',
  planHash: HASH,
  createdAt: T,
  expiresAt: T,
  actor: { identityId: ulid('idn', 7), kind: 'human', via: 'cli' },
  clientId: null,
  subject: { targetId: null, targetPath: null, clusterId: CLS, nodeId: null, tier: 'nonprod' },
  contentChecksum: HASH,
  decision: 'allow',
  requirements: [],
  overriddenRules: [],
  approvals: { required: 0, given: 0 },
})

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
})

afterEach(() => api.close())

describe('cluster members', () => {
  const member = (state: string, checkedAt: string | null) => ({
    clusterId: CLS,
    serverId: SRV,
    serverName: 'second host',
    addedAt: T,
    addedByOperationId: ulid('op', 3),
    nodeId: null,
    replication: { state, checkedAt },
  })

  it('says that nobody asked a member yet, and when it was asked', async () => {
    api.on(
      'GET',
      `/clusters/${CLS}/members`,
      ok('listClusterMembers', { items: [member('not_checked', null)], truncated: false }),
    )
    const r = await api.cli(['cluster', 'members', CLS])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('second host')
    expect(r.stdout).toContain('not_checked')
  })

  it('plans adding and removing one', async () => {
    api.on(
      'POST',
      `/clusters/${CLS}/members`,
      ok('planClusterMember', planned('registry.cluster.member.add')),
    )
    api.on(
      'POST',
      `/clusters/${CLS}/members/${SRV}/remove`,
      ok('planClusterMemberRemoval', planned('registry.cluster.member.remove')),
    )
    const added = await api.cli(['cluster', 'member-add', CLS, SRV])
    expect(added.code, added.stderr).toBe(0)
    expect(api.requests.at(-1)?.body).toEqual({ serverId: SRV })
    const removed = await api.cli(['cluster', 'member-remove', CLS, SRV])
    expect(removed.code, removed.stderr).toBe(0)
    expect((await api.cli(['cluster', 'member-add', CLS])).code).toBe(2)
  })
})

describe('cluster replication', () => {
  const side = (over: object) => ({
    serverId: SRV,
    readable: true,
    serverName: 'first host',
    heldAs: 'primary',
    nodeId: ulid('nod', 4),
    state: 'not_checked',
    comparison: null,
    observation: null,
    ...over,
  })
  const said = (over: object) => ({
    observedAt: T,
    role: 'standby',
    timeline: 3,
    positionLsn: '0/5000000',
    replayPaused: false,
    lagBytes: null,
    lagMilliseconds: null,
    ...over,
  })
  const compared = (over: object) => ({
    follows: 'unknown',
    primaryObservedAt: T,
    timeline: 'passed',
    slot: 'passed',
    replay: 'passed',
    lowerSettings: [],
    ...over,
  })
  const show = async (servers: object[]) => {
    api.on(
      'GET',
      `/clusters/${CLS}/replication`,
      ok('getClusterReplication', { clusterId: CLS, servers, truncated: false } as never),
    )
    const r = await api.cli(['cluster', 'replication', CLS])
    expect(r.code, r.stderr).toBe(0)
    return r.stdout
  }
  const row = (text: string, name: string) =>
    text.split('\n').find((line) => line.includes(name)) ?? ''

  it('shows both servers, and an unknown lag never as 0', async () => {
    const text = await show([
      side({ state: 'primary', observation: said({ role: 'primary' }) }),
      side({
        serverName: 'second host',
        heldAs: 'member',
        state: 'streaming',
        comparison: compared({ follows: 'yes' }),
        observation: said({ lagBytes: 2048, lagMilliseconds: 1500 }),
      }),
      side({
        serverName: 'third host',
        heldAs: 'member',
        state: 'not_streaming',
        comparison: compared({
          follows: 'no',
          slot: 'failed',
          lowerSettings: ['max_connections', 'max_wal_senders'],
        }),
        observation: said({}),
      }),
    ])
    expect(row(text, 'second host')).toMatch(
      /standby\s+streaming\s+yes\s+2\.0 KiB, 1\.5s\s+3\s+0\/5000000/,
    )
    expect(row(text, 'third host')).toMatch(/not_streaming\s+no: slot\s+unknown\s+3/)
    expect(text.replace(/\s+/g, ' ')).toContain(
      'third host has lower settings than the primary: max_connections, max_wal_senders.',
    )
    expect(text).toContain('--capability replication.inspect@1')
  })

  it('shows a paused replay, another timeline, and a server the caller may not read', async () => {
    const text = await show([
      side({ state: 'primary', observation: said({ role: 'primary' }) }),
      side({
        readable: false,
        serverName: null,
        nodeId: null,
        heldAs: 'member',
        state: 'other_timeline',
        comparison: compared({}),
        observation: said({ timeline: 2, replayPaused: true }),
      }),
    ])
    expect(row(text, '(not visible)')).toMatch(
      /other_timeline, replay paused\s+unknown\s+unknown\s+2/,
    )
    expect(text).not.toContain('no node agent')
  })

  it('says it when a standby on record calls itself a primary', async () => {
    const text = await show([
      side({ heldAs: 'member', state: 'unexpected_role', observation: said({ role: 'primary' }) }),
      side({ serverName: 'silent host', nodeId: null }),
    ])
    expect(row(text, 'first host')).toContain('unexpected_role: says primary')
    expect(row(text, 'silent host')).toContain('no node agent')
  })
})
