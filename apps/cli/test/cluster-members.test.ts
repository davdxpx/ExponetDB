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
