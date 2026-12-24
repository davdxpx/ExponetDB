import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { lagText } from '../../src/features/infrastructure/model.ts'
import {
  BIDI,
  CLUSTER,
  cluster,
  clusterServer,
  HOSTILE,
  mountApp,
  NODE,
  OP,
  SERVER,
  server,
  World,
} from './support.tsx'

/** The servers of a cluster side by side (ADR-0043 §8), and the server page of a standby. */
afterEach(cleanup)

const DETAIL = `/infrastructure/clusters/${CLUSTER}`
const SECOND = 'srv_01M4S9000000000000000000S2'
const SECOND_NODE = 'nod_01M4S9000000000000000000N2'
const AT = new Date(Date.now() - 60_000).toISOString()

const said = (over: object = {}) => ({
  observedAt: AT,
  role: 'standby' as const,
  timeline: 3,
  positionLsn: '0/5000000',
  replayPaused: false,
  lagBytes: null,
  lagMilliseconds: null,
  ...over,
})
const standby = (over: Parameters<typeof clusterServer>[0] = {}) =>
  clusterServer({
    serverId: SECOND,
    serverName: 'acme-db-02',
    heldAs: 'member',
    nodeId: SECOND_NODE,
    ...over,
  })

const compared = (over: object = {}) => ({
  follows: 'yes' as const,
  primaryObservedAt: AT,
  timeline: 'passed' as const,
  slot: 'passed' as const,
  replay: 'passed' as const,
  lowerSettings: [],
  ...over,
})

function worldOf(...servers: ReturnType<typeof clusterServer>[]): World {
  const world = new World()
  world.permissions = ['registry.manage', 'nodes.read', 'nodes.plan']
  world.replication = { clusterId: CLUSTER, servers, truncated: false }
  return world
}

async function rows(): Promise<(name: string) => string> {
  const table = await screen.findByRole('table', { name: 'Servers' })
  return (id) => table.querySelector(`[data-server="${id}"]`)?.textContent ?? ''
}

describe('the servers of a cluster', () => {
  it('shows both with what each said, and an unknown lag as not known', async () => {
    const { container } = mountApp(
      DETAIL,
      worldOf(
        clusterServer({ state: 'primary', observation: said({ role: 'primary' }) }),
        standby({
          state: 'streaming',
          observation: said({ lagBytes: 2048, lagMilliseconds: 1_500 }),
        }),
        standby({ serverId: `${SECOND.slice(0, -1)}3`, state: 'streaming', observation: said() }),
      ),
    )
    const row = await rows()
    expect(row(SERVER)).toContain('Is the primary')
    expect(row(SECOND)).toMatch(/Standby.*Streaming.*2\.0 KiB, 2 s.*0\/5000000 Timeline 3/)
    expect(row(`${SECOND.slice(0, -1)}3`)).toContain('Not known')
    expect(screen.queryByText('A server is not what it is registered as')).toBeNull()
    expect(screen.queryByText('This cluster has no standby.')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('says that a standby follows this primary only when both answers prove it', async () => {
    const id = (n: number) => `${SECOND.slice(0, -1)}${n}`
    const streaming = (n: number, comparison: ReturnType<typeof compared> | null) =>
      standby({ serverId: id(n), state: 'streaming', observation: said(), comparison })
    mountApp(
      DETAIL,
      worldOf(
        clusterServer({ state: 'primary', observation: said({ role: 'primary' }) }),
        streaming(3, compared()),
        streaming(4, compared({ follows: 'unknown', slot: 'unknown' })),
        streaming(5, compared({ follows: 'no', slot: 'failed' })),
        streaming(
          6,
          compared({ follows: 'no', replay: 'failed', lowerSettings: ['max_connections'] }),
        ),
      ),
    )
    const row = await rows()
    expect(row(id(3))).toContain('Follows the primary')
    expect(row(id(4))).toContain('Streaming, source not proven')
    expect(row(id(5))).toContain('Streaming, does not match this primary')
    expect(row(id(6))).toContain('Streaming, does not match this primary')
    expect(screen.getByText(/Raise max_connections on the standby\./)).toBeInTheDocument()
    expect(screen.getByText('A standby does not follow this primary')).toBeInTheDocument()
  })

  it.each([
    [
      'is not proven to follow',
      { state: 'streaming', comparison: compared({ follows: 'unknown' }) },
    ],
    ['does not stream', { state: 'not_streaming', comparison: compared({ follows: 'no' }) }],
  ] as const)('does not warn of another source when the standby %s', async (_, over) => {
    mountApp(DETAIL, worldOf(clusterServer(), standby({ observation: said(), ...over })))
    await rows()
    expect(screen.queryByText('A standby does not follow this primary')).toBeNull()
  })

  it('asks the standby only after the primary answered', async () => {
    const world = worldOf(clusterServer(), standby())
    world.operations.set(OP, { id: OP, state: 'running' })
    mountApp(DETAIL, world)
    await rows()
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(world.changes).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(world.changes.map((sent) => sent.path)).toEqual([`/api/v1/nodes/${NODE}/inspections`])
    world.operations.set(OP, { id: OP, state: 'succeeded' })
    await screen.findByText('2 of 2 servers answered.', undefined, { timeout: 5_000 })
  })

  it('warns when a standby on record says it is a primary', async () => {
    mountApp(
      DETAIL,
      worldOf(
        clusterServer({ state: 'primary', observation: said({ role: 'primary' }) }),
        standby({ state: 'unexpected_role', observation: said({ role: 'primary' }) }),
      ),
    )
    const row = await rows()
    expect(row(SECOND)).toContain('Says it is a primary')
    expect(screen.getByText('A server is not what it is registered as')).toBeInTheDocument()
  })

  it('asks every server that has a node, and says which one could not be asked', async () => {
    const world = worldOf(
      clusterServer(),
      standby({ serverName: HOSTILE }),
      standby({ serverId: `${SECOND.slice(0, -1)}3`, nodeId: null }),
    )
    world.failures.set(`/nodes/${SECOND_NODE}/inspections`, {
      status: 409,
      code: 'NODE_OFFLINE',
      message: 'The node is offline.',
    })
    const { container } = mountApp(DETAIL, world)
    const row = await rows()
    expect(row(SERVER)).toContain('Not checked yet')
    expect(row(`${SECOND.slice(0, -1)}3`)).toContain('No node agent')
    world.operations.set(OP, { id: OP, state: 'succeeded' })
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await screen.findByText('1 of 2 servers answered.', undefined, { timeout: 5_000 })
    expect(world.changes.map((sent) => [sent.path, sent.body])).toEqual(
      [NODE, SECOND_NODE].map((id) => [
        `/api/v1/nodes/${id}/inspections`,
        { capability: 'replication.inspect@1', clusterId: CLUSTER, args: {} },
      ]),
    )
    expect(await screen.findByText(/No new answer: The node is offline\./)).toBeInTheDocument()
    expect(container.textContent).not.toContain(BIDI)
  })

  it('does not take an accepted question for an answer: a failed check is named', async () => {
    const world = worldOf(
      clusterServer({ state: 'primary', observation: said({ role: 'primary' }) }),
    )
    world.operations.set(OP, { id: OP, state: 'failed' })
    mountApp(DETAIL, world)
    await rows()
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await screen.findByText('0 of 1 servers answered.', undefined, { timeout: 5_000 })
    expect(
      screen.getByText(/The check did not succeed\. The table may still show the one before\./),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the operation' })).toHaveAttribute(
      'href',
      `/changes/operations/${OP}`,
    )
  })

  it('keeps nothing of a check when another cluster is opened', async () => {
    const world = worldOf(clusterServer())
    const other = `${CLUSTER.slice(0, -1)}2`
    world.clusters = [cluster(), cluster({ id: other as never, displayName: 'shop-other' })]
    world.operations.set(OP, { id: OP, state: 'succeeded' })
    // Seen before, so the page opens from what is already read and is not built anew.
    const { router } = mountApp(`/infrastructure/clusters/${other}`, world)
    await rows()
    await router.navigate({ href: DETAIL })
    await screen.findByRole('heading', { name: /shop-main/ })
    await rows()
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await screen.findByText('1 of 1 servers answered.', undefined, { timeout: 5_000 })
    await router.navigate({ href: `/infrastructure/clusters/${other}` })
    await screen.findByRole('heading', { name: /shop-other/ })
    await rows()
    expect(screen.queryByText('1 of 1 servers answered.')).toBeNull()
  })

  it('warns about another timeline, names a paused replay, and a server the reader may not see', async () => {
    const { container } = mountApp(
      DETAIL,
      worldOf(
        clusterServer({ state: 'primary', observation: said({ role: 'primary', timeline: 4 }) }),
        standby({
          readable: false,
          serverName: null,
          nodeId: null,
          state: 'other_timeline',
          observation: said({ replayPaused: true }),
        }),
      ),
    )
    const row = await rows()
    expect(row(SECOND)).toContain('Streaming on another timeline, replay paused')
    expect(row(SECOND)).toContain(`${SECOND} (not visible to you)`)
    expect(
      screen.getByText('A standby is on another timeline than the primary'),
    ).toBeInTheDocument()
    expect(container.querySelector(`a[href$="${SECOND}"]`)).toBeNull()
  })

  it('offers no check without the permission, and says when there is no standby', async () => {
    const world = worldOf(clusterServer())
    world.permissions = ['nodes.read']
    mountApp(DETAIL, world)
    expect(await screen.findByText('This cluster has no standby.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull()
  })

  it('is not there for an external cluster, which has no agent to ask', async () => {
    const world = worldOf(clusterServer())
    world.clusters = [cluster({ managementMode: 'external' })]
    mountApp(DETAIL, world)
    await waitFor(() => expect(document.getElementById('cluster-placements')).not.toBeNull())
    expect(document.getElementById('cluster-servers')).toBeNull()
    expect(world.sent.some((sent) => sent.path.includes('/replication'))).toBe(false)
  })
})

it('the server page names the clusters of which the server holds a standby', async () => {
  const world = new World()
  world.servers = [server({ id: SECOND, displayName: 'acme-db-02', memberOf: [CLUSTER] })]
  mountApp(`/infrastructure/servers/${SECOND}`, world)
  const link = await screen.findByRole('link', { name: /shop-main/ })
  expect(link).toHaveAttribute('href', DETAIL)
  expect(within(link.closest('li') as HTMLElement).getByText('Standby')).toBeInTheDocument()
  expect(screen.queryByText('This server holds no cluster.')).toBeNull()
})

it('a lag is bytes, time or both, and nothing when neither is known', () => {
  const lag = (lagBytes: number | null, lagMilliseconds: number | null) =>
    lagText({ lagBytes, lagMilliseconds }, (n) => `${n} B`)
  expect(lag(null, null)).toBeUndefined()
  expect(lag(0, 0)).toBe('0 B, 0 ms')
  expect(lag(null, 999)).toBe('999 ms')
  expect(lag(5, 59_600)).toBe('5 B, 1 min 0 s')
  expect(lag(null, 3_720_000)).toBe('1 h 2 min')
})
