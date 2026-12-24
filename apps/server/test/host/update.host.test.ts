import { readFileSync } from 'node:fs'
import { copyFile, mkdir, readlink, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type AgentPackage, loadAgentPackage } from '@exponetdb/nodes'
import { describe, expect, it, vi } from 'vitest'
import { eventually, hostScenario, run } from '../support/host-world.ts'
import { AGENT_UNIT, installedAgent, LIB, UPDATE } from '../support/installed-agent.ts'

/**
 * Host scenario: a node agent updated through ExponetDB (ADR-0042), from the
 * plan to the verified outcome and both ways, with the real agent, the real
 * root helper and guard, and the shipped units at the places a host has them.
 * Unlike the other scenarios it installs the agent the way an operator does
 * (`exponetdb-node-helper install`, node-runbook.md §2), so it needs a real
 * systemd and refuses a machine that already has an agent.
 *
 * The releases are signed with the update lab's key, which only end-to-end
 * builds trust. "The image" is the directory the test offers; its loader is
 * the one of the shipped program.
 */
const image = vi.hoisted(() => ({ directory: '' }))
vi.mock('../../src/composition/agent-release.ts', () => ({
  imageAgentPackage: (): Promise<AgentPackage | undefined> => loadAgentPackage(image.directory),
}))

const w = hostScenario({ scenario: 'update', enroll: false, setup: () => setup() })
const host = installedAgent(w)

/** How long the host waits for a confirmation before it goes back; a release build waits 15 minutes. */
const DEADLINE_SECONDS = 60

interface Manifest {
  readonly architectures: Record<
    string,
    { readonly files: readonly { readonly path: string; readonly sha256: string }[] }
  >
}

/** ExponetDB comes up again with an image that carries this release. */
async function offer(name: string): Promise<void> {
  const from = host.release(name)
  const directory = join(w.dir, 'image', name)
  await mkdir(join(directory, 'files'), { recursive: true })
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8')) as Manifest
  for (const { files } of Object.values(manifest.architectures)) {
    for (const file of files) {
      await copyFile(join(from, file.path), join(directory, 'files', file.sha256))
    }
  }
  for (const file of ['manifest.json', 'manifest.json.sig']) {
    await copyFile(join(from, file), join(directory, file))
  }
  await w.stopGateway()
  image.directory = directory
  w.startGateway()
  await w.nodeOnline()
}

const record = (): { state: string; reason: string } =>
  JSON.parse(readFileSync(join(UPDATE, 'record.json'), 'utf8'))

/** The version whose program the agent's process runs, not only the one a link names. */
async function runningVersion(): Promise<string> {
  const { stdout } = await run('systemctl', ['show', '-p', 'MainPID', '--value', AGENT_UNIT])
  const program = await realpath(`/proc/${stdout.trim()}/exe`)
  expect(await readlink(join(LIB, 'current'))).toBe(`versions/${dirname(program).split('/').pop()}`)
  return dirname(program).split('/').pop() ?? ''
}

/** Waits for it: the units start a moment after the host's record says so. */
const runs = (version: string) =>
  eventually(
    `${version} to run`,
    () => runningVersion().catch(() => ''),
    (now) => now === version,
    30_000,
  )

const plan = () => w.call('POST', `/api/v1/nodes/${w.requireNode().nodeId}/agent-updates`, {})

/** Plans the update as a person, applies it with a fresh sign-in; the operation's id. */
async function update(from: string, to: string): Promise<string> {
  const planned = await plan()
  expect([planned.status, planned.body?.code], JSON.stringify(planned.body)).toEqual([
    201,
    undefined,
  ])
  expect(JSON.stringify(planned.body)).toContain(from)
  expect(JSON.stringify(planned.body)).toContain(to)
  await w.reauth()
  const applied = await w.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, JSON.stringify(applied.body)).toBe(202)
  return applied.body.id
}

const starts = (operationId: string) =>
  w.sql(
    `SELECT count(*)::int AS n FROM nodes.jobs
      WHERE operation_id = $1 AND capability = 'agent.update.start@1'`,
    [operationId],
  )

async function setup(): Promise<void> {
  await host.prepare({ updateDeadlineSeconds: DEADLINE_SECONDS })
  await host.packRelease('installed', '1.0.0')
  await host.packRelease('good', '1.1.0')
  await host.packRelease('crashing', '1.2.0', 'crash')
  await host.packRelease('silent', '1.3.0')
  await host.install('installed', { enable: true })
  await host.enroll()
}

describe('updating a real node agent through ExponetDB (host scenario)', () => {
  it('without a release in the image nothing can be planned', async () => {
    expect(await runningVersion()).toBe('1.0.0-e2e')
    image.directory = join(w.dir, 'no-release')
    const refused = await plan()
    expect([refused.status, refused.body.details?.reason]).toEqual([409, 'agent_release_missing'])
  })

  it('a good release: ordered once, switched, confirmed and verified; the node goes on working', async () => {
    await offer('good')
    const operationId = await update('1.0.0-e2e', '1.1.0-e2e')
    const done = await w.finished(operationId, 300_000)
    expect(done).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
      errorCode: null,
    })
    expect(record().state).toBe('confirmed')
    expect(await runningVersion()).toBe('1.1.0-e2e')
    expect(await host.shownVersion()).toBe('1.1.0-e2e')
    expect(await starts(operationId)).toEqual([{ n: 1 }])
    // The agent and the root helper of the new version both work.
    await w.inspect('postgres.status@1')
    await w.inspect('postgres.config.inspect@2')
    const again = await plan()
    expect([again.status, again.body.details?.reason]).toEqual([409, 'agent_release_not_newer'])
  })

  it('a release whose agent does not run: the host goes back by itself, and the operation says so', async () => {
    await offer('crashing')
    const operationId = await update('1.1.0-e2e', '1.2.0-e2e')
    const done = await w.finished(operationId, 300_000)
    expect(done).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'NODE_AGENT_UPDATE_NOT_KEPT',
    })
    expect(record()).toMatchObject({ state: 'returned', reason: 'agent_restarts' })
    expect(await runningVersion()).toBe('1.1.0-e2e')
    await w.nodeOnline()
    expect(await host.shownVersion()).toBe('1.1.0-e2e')
    await w.inspect('postgres.config.inspect@2')
  })

  it('a release that runs but does not reach ExponetDB: nobody confirms, and the host goes back', async () => {
    await offer('silent')
    const operationId = await update('1.1.0-e2e', '1.3.0-e2e')
    await eventually(
      'the switch',
      async () => record().state,
      (state) => state === 'watching',
      120_000,
    )
    await w.stopGateway()
    await runs('1.3.0-e2e')
    await eventually(
      'the way back',
      async () => record().state,
      (state) => state === 'returned',
      180_000,
    )
    await runs('1.1.0-e2e')
    w.startGateway()
    await w.nodeOnline()
    const done = await w.finished(operationId, 600_000)
    expect(done).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'NODE_AGENT_UPDATE_NOT_KEPT',
    })
    expect(await starts(operationId)).toEqual([{ n: 1 }])
    await w.inspect('postgres.config.inspect@2')
  })
})
