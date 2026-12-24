import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enrollmentInstructions, setupInstructions } from '../src/commands/node.ts'
import { FakeApi, ok, ulid } from './fake-api.ts'

/**
 * On the way to a first backup (first-backup.md) an external cluster is handed to the node agent of
 * its server. The REST plan `POST /clusters/{id}/agent-adoption` had no command, and the enrollment
 * instructions ended before the agent runs.
 */
let api: FakeApi
const CLS = ulid('cls', 1)
const NOD = ulid('nod', 2)
const HASH = `sha256:${'a'.repeat(64)}`
const T = '2026-10-26T10:00:00.000Z'

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on(
    'POST',
    `/clusters/${CLS}/agent-adoption`,
    ok('planClusterAgentAdoption', {
      id: ulid('pln', 8),
      kind: 'registry.cluster.adopt_agent',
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
    }),
  )
})

afterEach(() => api.close())

describe('cluster adopt-agent', () => {
  it('plans the adoption, with the node when one is named', async () => {
    const r = await api.cli(['cluster', 'adopt-agent', CLS, '--one-way'])
    expect(r.code, r.stderr).toBe(0)
    expect(api.requests.at(-1)?.body).toEqual({ acknowledgeOneWay: true })
    const named = await api.cli(['cluster', 'adopt-agent', CLS, '--one-way', '--node', NOD])
    expect(named.code, named.stderr).toBe(0)
    expect(api.requests.at(-1)?.body).toEqual({ acknowledgeOneWay: true, nodeId: NOD })
  })

  it('asks for the acknowledgement that there is no way back, and sends nothing without it', async () => {
    for (const flags of [[], ['--no-one-way'], ['--one-way=false']]) {
      const r = await api.cli(['cluster', 'adopt-agent', CLS, ...flags])
      expect(r.code).toBe(2)
    }
    expect(api.requests.filter((q) => q.method === 'POST')).toEqual([])
  })
})

describe('node status', () => {
  const status = (seen: { duplicateIdentitySeenAt?: string }) =>
    ok('getNode', {
      id: NOD,
      serverId: ulid('srv', 3),
      state: 'active',
      agentVersion: '0.9.0',
      protocolMajor: 1,
      lastHeartbeatAt: T,
      clockSkewMs: 0,
      capabilities: [],
      ...seen,
      clusters: [],
      host: null,
      nodeCertificateExpiresAt: T,
      source: 'agent_reported',
      observedAt: T,
    })

  it('warns when the identity of the node was seen twice, and only then', async () => {
    api.on('GET', `/nodes/${NOD}`, status({}))
    expect((await api.cli(['node', 'status', NOD])).stdout).not.toContain('two hosts')
    api.on('GET', `/nodes/${NOD}`, status({ duplicateIdentitySeenAt: T }))
    const r = await api.cli(['node', 'status', NOD])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout.replace(/\s+/g, ' ')).toContain('may exist on two hosts')
    expect(r.stdout.replace(/\s+/g, ' ')).toContain('node-runbook.md, section 13')
  })
})

describe('the enrollment instructions', () => {
  it('lead to the running agent, with the job key the helper has to expect', () => {
    const text = enrollmentInstructions('/tmp/node.token', null, [
      { fingerprint: 'sha256:aa' },
      { fingerprint: 'sha256:bb' },
    ]).join('\n')
    expect(text).toContain(
      'exponetdb-node-helper trust --agent-state /var/lib/exponetdb-node --expect-key sha256:aa --expect-key sha256:bb',
    )
    expect(text).toContain(
      'systemctl enable --now exponetdb-node-helper.socket exponetdb-node.service',
    )
  })

  it('never leave out the comparison of the keys', () => {
    expect(enrollmentInstructions('/tmp/node.token', null, []).join('\n')).toContain(
      '--expect-key JOB_KEY_FINGERPRINT',
    )
  })

  it('are one line to paste when ExponetDB has it, and say why when it has not', () => {
    const command = "sudo sh -c 'x' setup"
    const lines = setupInstructions('/tmp/node.token', null, [], { state: 'available', command })
    expect(lines).toContain(command)
    expect(lines.join('\n')).not.toContain('--expect-key')
    for (const [setup, why] of [
      [{ state: 'no_release', command: null }, 'carries no signed release'],
      [{ state: 'too_old', command: null }, 'is too old'],
      [{ state: 'unreadable', command: null }, 'could not be read'],
      [undefined, 'did not say'],
    ] as const) {
      const text = setupInstructions('/tmp/node.token', null, [], setup).join('\n')
      expect(text).toContain(why)
      expect(text).toContain('--expect-key')
    }
  })
})
