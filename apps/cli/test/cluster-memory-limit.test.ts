import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeApi, ok, ulid } from './fake-api.ts'

/**
 * OD-68 (b): an agent reads no rows of a target whose cluster declares no memory limit. The REST
 * plan `POST /clusters/{id}/memory-limit` existed, but the CLI had no command for it, so a lab set
 * up with the installed CLI (the quickstart) left every cluster undeclared and the lab's MCP
 * `sql_query` on staging answered `DATA_READ_NOT_PERMITTED` (CI image job, quickstart acceptance
 * run). `cluster declare-memory-limit` plans the declaration as the Web App and REST do.
 */
let api: FakeApi
const CLS = ulid('cls', 1)
const HASH = `sha256:${'a'.repeat(64)}`
const T = '2026-10-26T10:00:00.000Z'

const plan = ok('planClusterMemoryLimit', {
  id: ulid('pln', 8),
  kind: 'registry.cluster.declare_memory_limit',
  kindVersion: 1,
  class: 'high',
  state: 'active',
  planHash: HASH,
  createdAt: T,
  expiresAt: T,
  actor: { identityId: ulid('idn', 7), kind: 'human', via: 'cli' },
  clientId: null,
  subject: { targetId: null, targetPath: null, clusterId: CLS, nodeId: null, tier: 'prod' },
  contentChecksum: HASH,
  decision: 'allow',
  requirements: [],
  overriddenRules: [],
  approvals: { required: 0, given: 0 },
})

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on('POST', `/clusters/${CLS}/memory-limit`, plan)
})

afterEach(() => api.close())

describe('cluster declare-memory-limit (OD-68 (b))', () => {
  it('plans the declaration through the REST plan of the cluster', async () => {
    const r = await api.cli(['cluster', 'declare-memory-limit', CLS, '--limit', 'cgroup'])
    expect(r.code, r.stderr).toBe(0)
    const sent = api.requests.filter((q) => q.method === 'POST')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.path).toBe(`/clusters/${CLS}/memory-limit`)
    expect(sent[0]?.body).toEqual({ memoryLimit: 'cgroup' })
  })

  it('takes every declared value of the contract and nothing else', async () => {
    for (const limit of ['overcommit', 'none']) {
      const r = await api.cli(['cluster', 'declare-memory-limit', CLS, '--limit', limit])
      expect(r.code, r.stderr).toBe(0)
      expect(api.requests.at(-1)?.body).toEqual({ memoryLimit: limit })
    }
    const before = api.requests.length
    const wrong = await api.cli(['cluster', 'declare-memory-limit', CLS, '--limit', 'unlimited'])
    expect(wrong.code).not.toBe(0)
    const missing = await api.cli(['cluster', 'declare-memory-limit', CLS])
    expect(missing.code).not.toBe(0)
    expect(api.requests.length).toBe(before)
  })
})

describe('the lab’s managed-target containers (OD-68 (b))', () => {
  it('run under a cgroup memory limit without swap, so the lab may declare cgroup', async () => {
    const { LAB_TARGET_MEMORY, memoryLimitArgs } = await import('../src/lab/stack.ts')
    for (const role of ['staging', 'production'] as const) {
      expect(memoryLimitArgs(role)).toEqual([
        '--memory',
        LAB_TARGET_MEMORY,
        '--memory-swap',
        LAB_TARGET_MEMORY,
      ])
    }
    expect(memoryLimitArgs('control')).toEqual([])
  })
})
