import '@testing-library/jest-dom/vitest'
import type { NodeStatus } from '@exponetdb/sdk/operations'
import type { Readable } from '@exponetdb/ui-patterns'
import type { QueryClient } from '@tanstack/react-query'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { infraKeys } from '../../src/features/infrastructure/keys.ts'
import {
  expectedClusters,
  hostValues,
  nodeOfServer,
  serverAnswer,
} from '../../src/features/infrastructure/server-answer-model.ts'
import {
  CLUSTER,
  cluster,
  mountApp,
  NODE,
  node,
  nodeStatus,
  SERVER,
  server,
  World,
} from './support.tsx'

afterEach(cleanup)

const PAGE = `/infrastructure/servers/${SERVER}`
const NOW = Date.now()
const AT = new Date(NOW).toISOString()

function ready<T>(value: T): Readable<T> {
  return { state: 'ready', value, source: 'live', observedAt: AT }
}
const FAILED = { state: 'failed', error: { code: 'X', message: 'Down.' } } as const

function judged(over: Partial<NodeStatus> = {}, expected: string[] = []) {
  const clusters = ready({ items: expected.map((id) => cluster({ id })) })
  return serverAnswer(ready({ items: [node()] }), ready(nodeStatus(over)), clusters, SERVER, NOW)
}
const host = (diskUsedPercent: number, memoryUsedBytes = 1024) => ({
  loadAverage1m: 0,
  memoryUsedBytes,
  diskUsedPercent,
})
describe('the answer about a server', () => {
  it('is good only for an active agent read now, with every disk below 80 %', () => {
    expect(judged()).toMatchObject({ level: 'ok', causes: [] })
    expect(judged({ host: host(79.9) }).level).toBe('ok')
    expect(judged({ host: host(80) })).toMatchObject({
      level: 'attention',
      causes: [{ text: 'infra.server.cause.diskHigh' }],
    })
    expect(judged({ host: host(90) })).toMatchObject({
      level: 'problem',
      causes: [{ text: 'infra.server.cause.diskCritical' }],
    })
  })

  it('takes a missing host value for missing, never for zero', () => {
    expect(judged({ host: null }).text).toBe('infra.server.answer.noDisk')
    expect(judged({ host: host(0) })).toMatchObject({
      level: 'unknown',
      text: 'infra.server.answer.noDisk',
    })
    expect(hostValues(host(0, 0))).toEqual({
      load: undefined,
      memoryBytes: undefined,
      diskPercent: undefined,
    })
    expect(hostValues(host(12)).load).toBe(0)
  })

  it('names every cause, the worst first', () => {
    const answer = judged(
      {
        state: 'degraded',
        clockSkewMs: -31_000,
        host: host(97),
        clusters: [],
        nodeCertificateExpiresAt: new Date(NOW + 3_600_000).toISOString(),
      },
      [CLUSTER],
    )
    expect(answer.level).toBe('problem')
    expect(answer.causes.map((cause) => cause.text)).toEqual([
      'infra.server.cause.diskCritical',
      'infra.server.cause.clusterNotReached',
      'infra.server.cause.degraded',
      'infra.server.cause.clock',
      'infra.server.cause.certificate',
    ])
  })

  it('misses a registered cluster the agent did not reach, and only one it should reach', () => {
    expect(judged({}, [CLUSTER]).level).toBe('ok')
    expect(judged({ clusters: [] }, [CLUSTER]).causes).toEqual([
      { level: 'attention', text: 'infra.server.cause.clusterNotReached' },
    ])
    const listed = [
      cluster({ id: 'kept' }),
      cluster({ id: 'external', managementMode: 'external' }),
      cluster({ id: 'pending', state: 'pending' }),
      cluster({ id: 'elsewhere', serverId: 'srv_other' }),
    ]
    expect(expectedClusters(listed, SERVER)).toEqual(['kept'])
  })

  it('stays silent about a regular renewal of the certificate, and names a missed one', () => {
    const until = (hours: number) =>
      judged({ nodeCertificateExpiresAt: new Date(NOW + hours * 3_600_000).toISOString() })
    expect(until(23.9).level).toBe('ok')
    expect(until(22.9).causes[0]?.text).toBe('infra.server.cause.certificate')
    expect(until(-1).causes[0]?.text).toBe('infra.server.cause.certificateExpired')
  })

  it.each([
    ['offline', 'problem', 'infra.server.answer.offline'],
    ['pending_enrollment', 'unknown', 'infra.server.answer.pending'],
    ['unknown', 'unknown', 'infra.server.answer.unknown'],
  ] as const)('never calls a server with a node %s fine', (state, level, text) => {
    expect(judged({ state })).toMatchObject({ level, text })
  })

  it('knows nothing from a read that failed, is old or does not hold every node', () => {
    const list = ready({ items: [node()] })
    const partial: Readable<{ items: [] }> = {
      state: 'partial',
      value: { items: [] },
      source: 'live',
      observedAt: AT,
      missing: ['more'],
    }
    const old: Readable<NodeStatus> = {
      state: 'stale',
      value: nodeStatus(),
      source: 'cached',
      observedAt: AT,
    }
    const loading = { state: 'loading' } as const
    const text = (...reads: [Parameters<typeof serverAnswer>[0], Readable<NodeStatus>]) =>
      serverAnswer(...reads, ready({ items: [] }), SERVER, NOW).text
    expect(text(FAILED, loading)).toBe('infra.server.answer.failed')
    expect(text(partial, loading)).toBe('infra.server.answer.failed')
    expect(text(ready({ items: [] }), loading)).toBe('infra.server.answer.noAgent')
    expect(text(loading, loading)).toBe('infra.server.answer.loading')
    expect(text(list, loading)).toBe('infra.server.answer.loading')
    expect(text(list, FAILED)).toBe('infra.server.answer.failed')
    expect(text(list, old)).toBe('infra.server.answer.stale')
    // Read as silent once, and every later read failed: the agent may be back.
    const silent = { ...old, value: nodeStatus({ state: 'offline' }) }
    expect(text(list, silent)).toBe('infra.server.answer.offline')
    expect(text(list, { ...silent, error: FAILED.error })).toBe('infra.server.answer.failed')
  })

  it('is not good before the registered clusters were read in full', () => {
    const answer = (clusters: Parameters<typeof serverAnswer>[2], over: Partial<NodeStatus> = {}) =>
      serverAnswer(ready({ items: [node()] }), ready(nodeStatus(over)), clusters, SERVER, NOW)
    expect(answer({ state: 'loading' }).level).toBe('loading')
    expect(answer(FAILED)).toMatchObject({
      level: 'unknown',
      text: 'infra.server.answer.clustersUnread',
    })
    // What is known to be wrong is said all the same.
    expect(answer(FAILED, { host: host(95) }).level).toBe('problem')
  })

  it('asks the live node of the server, not a revoked one or one still being bound', () => {
    const revoked = node({ id: 'a', state: 'revoked' })
    const pending = node({ id: 'b', state: 'pending_enrollment' })
    const silent = node({ id: 'c', state: 'offline' })
    const other = node({ id: 'd', serverId: 'srv_other' })
    expect(nodeOfServer([other, revoked, pending, silent], SERVER)?.id).toBe('c')
    expect(nodeOfServer([other, revoked, pending], SERVER)?.id).toBe('b')
    expect(nodeOfServer([other, revoked], SERVER)).toBeUndefined()
    expect(nodeOfServer([node({ state: 'binding_failed' })], SERVER)).toBeUndefined()
  })
})

describe('the top of the server page', () => {
  const block = () => screen.findByRole('region', { name: 'State of this server' })
  const tile = (root: HTMLElement, id: string) =>
    root.querySelector(`[data-host-value="${id}"]`) as HTMLElement

  it('answers first, with the values the agent reported, and passes axe', async () => {
    const { container } = mountApp(PAGE, new World())
    const root = await block()
    expect(await within(root).findByText(/^The agent reports, and the disks/)).toBeInTheDocument()
    // What the good answer does not cover is said with it.
    expect(within(root).getByText(/does not say whether the databases run/)).toBeInTheDocument()
    expect(tile(root, 'load')).toHaveTextContent('0.42(8 CPUs)')
    expect(tile(root, 'memory')).toHaveTextContent('4.0 GiB(of 32.0 GiB)')
    expect(tile(root, 'disk')).toHaveTextContent('37 % full')
    expect(within(root).getByText(/^Reported by the agent/)).toBeInTheDocument()
    expect(within(root).getByRole('link', { name: 'Open the agent' })).toHaveAttribute(
      'href',
      `/infrastructure/nodes/${NODE}`,
    )
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings.slice(0, 2)).toEqual(['State of this server', 'Clusters on this server'])
    expect(await axeViolations(container)).toEqual([])
  })

  it('says that a disk is almost full', async () => {
    const world = new World()
    world.status = nodeStatus({ host: host(94) })
    mountApp(PAGE, world)
    const root = await block()
    expect(await within(root).findByText('This server needs help now.')).toBeInTheDocument()
    expect(within(root).getByText(/^A disk is almost full/)).toBeInTheDocument()
    expect(tile(root, 'disk')).toHaveAttribute('data-level', 'problem')
  })

  it('names a registered cluster the agent did not reach', async () => {
    const world = new World()
    world.status = nodeStatus({ clusters: [] })
    mountApp(PAGE, world)
    const root = await block()
    expect(await within(root).findByText(/needs a look/)).toBeInTheDocument()
    expect(within(root).getByText(/did not answer the agent/)).toBeInTheDocument()
  })

  it('is not good while the list of clusters is cut or cannot be read', async () => {
    const cut = new World()
    cut.clustersNextCursor = 'more'
    mountApp(PAGE, cut)
    expect(await within(await block()).findByText(/could not all be read/)).toBeInTheDocument()
    cleanup()
    const failed = new World()
    failed.failures.set('GET /api/v1/clusters', { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    mountApp(PAGE, failed)
    expect(
      await within(await block()).findByText(/could not all be read/, {}, { timeout: 15_000 }),
    ).toBeInTheDocument()
  })

  it('never shows a disk at a limit it has not reached', async () => {
    const world = new World()
    world.status = nodeStatus({ host: host(79.6) })
    mountApp(PAGE, world)
    const root = await block()
    expect(await within(root).findByText('79 % full')).toBeInTheDocument()
    expect(tile(root, 'disk')).toHaveAttribute('data-level', 'ok')
  })

  it('starts anew with another node: a failed read of the old one says nothing about it', async () => {
    const next = 'nod_01M4S9000000000000000000N2'
    const world = new World()
    world.failures.set(`GET /api/v1/nodes/${NODE}`, { status: 404, code: 'NOT_FOUND' })
    let cache: QueryClient | undefined
    mountApp(PAGE, world, (queryClient) => {
      cache = queryClient
    })
    expect(await within(await block()).findByText(/could not be read/)).toBeInTheDocument()
    world.hang.add(`GET /api/v1/nodes/${next}`)
    world.nodes = [node({ id: next })]
    await cache?.invalidateQueries({ queryKey: infraKeys.nodes(), exact: true })
    expect(await within(await block()).findByText('Checking this server.')).toBeInTheDocument()
  })

  it('shows the values of a silent agent as the last ones, without a verdict on them', async () => {
    const world = new World()
    const then = new Date(Date.now() - 3 * 3_600_000).toISOString()
    world.nodes = [node({ state: 'offline', lastHeartbeatAt: then })]
    world.status = nodeStatus({ state: 'offline', host: host(94), observedAt: then })
    mountApp(PAGE, world)
    const root = await block()
    expect(await within(root).findByText(/is silent/)).toBeInTheDocument()
    expect(within(root).getByText(/^Last reported by the agent/)).toBeInTheDocument()
    expect(tile(root, 'disk')).toHaveAttribute('data-level', 'ok')
  })

  it('draws no zero for a value that was not reported', async () => {
    const world = new World()
    world.status = nodeStatus({ host: host(0, 0) })
    mountApp(PAGE, world)
    const root = await block()
    expect(await within(root).findByText(/not how full the disks are/)).toBeInTheDocument()
    for (const id of ['load', 'memory', 'disk']) {
      expect(tile(root, id)).toHaveTextContent('Not reported')
    }
    expect(within(root).queryByRole('progressbar')).toBeNull()
  })

  it('says that no agent runs there, and leads to the enrollment', async () => {
    const world = new World()
    world.nodes = []
    mountApp(PAGE, world)
    const root = await block()
    expect(
      await within(root).findByText(/^No agent is connected for this server/),
    ).toBeInTheDocument()
    expect(within(root).getByRole('link', { name: 'Enroll a node' })).toHaveAttribute(
      'href',
      '#server-enroll',
    )
    expect(document.getElementById('server-enroll')).not.toBeNull()
  })

  it('does not take a failed or partial read of the nodes for a server without an agent', async () => {
    const failed = new World()
    failed.failures.set('GET /api/v1/nodes', { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    mountApp(PAGE, failed)
    expect(
      await within(await block()).findByText(/could not be read/, {}, { timeout: 15_000 }),
    ).toBeInTheDocument()
    cleanup()
    const partial = new World()
    partial.nodes = []
    partial.nodesNextCursor = 'more'
    mountApp(PAGE, partial)
    expect(await within(await block()).findByText(/could not be read/)).toBeInTheDocument()
  })

  it('stays checking while the read runs, and does not judge an old one', async () => {
    const world = new World()
    world.hang.add(`GET /api/v1/nodes/${NODE}`)
    mountApp(PAGE, world)
    expect(await within(await block()).findByText('Checking this server.')).toBeInTheDocument()
    cleanup()
    const then = Date.now() - 5 * 60_000
    mountApp(PAGE, world, (queryClient) =>
      queryClient.setQueryData(
        infraKeys.node(NODE),
        nodeStatus({ observedAt: new Date(then).toISOString() }),
        { updatedAt: then },
      ),
    )
    expect(await within(await block()).findByText(/too old to say/)).toBeInTheDocument()
  })

  it('says nothing about a retired server, and names a cluster by its name', async () => {
    const world = new World()
    world.servers = [server({ state: 'retired', retiredAt: AT })]
    world.clusters = [cluster({ displayName: 'shop-main' })]
    mountApp(PAGE, world)
    const link = await screen.findByRole('link', { name: /shop-main/ })
    expect(link).toHaveAttribute('href', `/infrastructure/clusters/${CLUSTER}`)
    await waitFor(() => expect(screen.getByText('PostgreSQL 17.6')).toBeInTheDocument())
    expect(screen.queryByRole('region', { name: 'State of this server' })).toBeNull()
  })
})
