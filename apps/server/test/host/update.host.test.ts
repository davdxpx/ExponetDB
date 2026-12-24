import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type AgentPackage, loadAgentPackage } from '@exponetdb/nodes'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  AGENT_DIR,
  eventually,
  hostScenario,
  LabUnavailable,
  run,
  SYSTEMD,
} from '../support/host-world.ts'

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

const w = hostScenario({ scenario: 'update', enroll: false })

const LIB = '/usr/lib/exponetdb-node'
const STATE = '/var/lib/exponetdb-node'
const ETC = '/etc/exponetdb-node'
const UPDATE = '/var/lib/exponetdb-node-update'
const HELPER_STATE = '/var/lib/exponetdb-node-helper'
const LAB = '/etc/exponetdb-update-lab.json'
const AGENT_UNIT = 'exponetdb-node.service'
const UNITS = [
  AGENT_UNIT,
  'exponetdb-node-helper.socket',
  'exponetdb-node-helper.service',
  'exponetdb-node-update-guard.service',
  'exponetdb-node-update-settle.service',
]
/** What an installed and enrolled agent has on a host; all of it is this test's to remove. */
const DOC = '/usr/share/doc/exponetdb-node'
const PATHS = [LIB, STATE, ETC, UPDATE, HELPER_STATE, LAB, DOC]
const PROGRAMS = ['/usr/bin/exponetdb-node', '/usr/sbin/exponetdb-node-helper']
const DROP_IN = '10-exponetdb-lab.conf'
/** How long the host waits for a confirmation before it goes back; a release build waits 15 minutes. */
const DEADLINE_SECONDS = 60

let pack = ''
/** What this test put on the machine; removed afterwards. */
let installed = false

const release = (name: string) => join(w.dir, 'releases', name)

/** Builds the agent and the root helper of one version; end-to-end builds append `-e2e` to it. */
async function build(version: string): Promise<{ agent: string; helper: string }> {
  const out = (binary: string) => join(w.dir, `${binary}-${version}`)
  await Promise.all(
    ['exponetdb-node', 'exponetdb-node-helper'].map((binary) =>
      run(
        'go',
        [
          'build',
          '-tags',
          'e2e',
          '-ldflags',
          `-X main.version=${version}`,
          '-o',
          out(binary),
          `./cmd/${binary}`,
        ],
        { cwd: AGENT_DIR },
      ),
    ),
  )
  return { agent: out('exponetdb-node'), helper: out('exponetdb-node-helper') }
}

async function packRelease(name: string, version: string, agent?: string): Promise<void> {
  const programs = await build(version)
  await run(
    pack,
    ['-version', `${version}-e2e`, '-out', release(name)].concat([
      '-helper',
      programs.helper,
      '-agent',
      agent ?? programs.agent,
    ]),
    { cwd: AGENT_DIR },
  )
}

interface Manifest {
  readonly architectures: Record<
    string,
    { readonly files: readonly { readonly path: string; readonly sha256: string }[] }
  >
}

/** ExponetDB comes up again with an image that carries this release. */
async function offer(name: string): Promise<void> {
  const from = release(name)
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

async function dropIn(unit: string, lines: readonly string[]): Promise<void> {
  const path = `/etc/systemd/system/${unit}.d/${DROP_IN}`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${lines.join('\n')}\n`, { mode: 0o644 })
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

async function shownVersion(): Promise<string> {
  const r = await w.call('GET', `/api/v1/nodes/${w.requireNode().nodeId}`)
  expect(r.status).toBe(200)
  return r.body.agentVersion
}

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

beforeAll(async () => {
  if (!SYSTEMD) throw new LabUnavailable('platform', 'the update scenario needs systemd as PID 1')
  const units = ['', '.d'].flatMap((end) => UNITS.map((u) => `/etc/systemd/system/${u}${end}`))
  const present = [...PATHS, ...PROGRAMS, ...units].filter((path) => existsSync(path))
  if (present.length > 0) {
    throw new LabUnavailable('environment', `this machine has a node agent: ${present.join(', ')}`)
  }
  pack = join(w.dir, 'pack')
  await run('go', ['build', '-o', pack, './packaging/update-lab/pack'], { cwd: AGENT_DIR })
  await packRelease('installed', '1.0.0')
  await packRelease('good', '1.1.0')
  await packRelease('crashing', '1.2.0', 'crash')
  await packRelease('silent', '1.3.0')

  installed = true
  const lab = await run(pack, ['-settings', String(DEADLINE_SECONDS)])
  await writeFile(LAB, lab.stdout)
  const group = (await run('id', ['-gn', w.agentUser])).stdout.trim()
  const clock = 'Environment=EXPONETDB_NODE_E2E_CLOCK=synchronized'
  await dropIn(AGENT_UNIT, [
    '[Service]',
    `User=${w.agentUser}`,
    `Group=${group}`,
    clock,
    `Environment=EXPONETDB_NODE_E2E_UPDATE=${LAB}`,
  ])
  await dropIn('exponetdb-node-helper.socket', ['[Socket]', `SocketGroup=${group}`])
  const helperKey = `Environment=EXPONETDB_NODE_HELPER_E2E_UPDATE=${LAB}`
  await dropIn('exponetdb-node-helper.service', ['[Service]', clock, helperKey])
  await dropIn('exponetdb-node-update-guard.service', ['[Service]', helperKey])
  await dropIn('exponetdb-node-update-settle.service', ['[Service]', helperKey])

  const from = release('installed')
  await run(
    join(w.dir, 'exponetdb-node-helper-1.0.0'),
    ['install', '--enable', '--from', from, '--manifest', join(from, 'manifest.json')].concat([
      '--signature',
      join(from, 'manifest.json.sig'),
    ]),
    { env: { ...process.env, EXPONETDB_NODE_HELPER_E2E_UPDATE: LAB } },
  )

  const uid = Number((await run('id', ['-u', w.agentUser])).stdout.trim())
  const gid = Number((await run('id', ['-g', w.agentUser])).stdout.trim())
  await run('install', ['-d', '-m', '0700', '-o', String(uid), '-g', String(gid), STATE])
  await mkdir(ETC, { mode: 0o755 })
  const configPath = join(ETC, 'config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      schema: 'exponetdb.node-config/v1',
      stateDirectory: STATE,
      helperSocket: '/run/exponetdb-node/helper.sock',
      agentUser: w.agentUser,
      disabledCapabilities: [],
      instances: [w.instance],
    }),
    { mode: 0o644 },
  )
  const prepared = {
    uid,
    gid,
    state: STATE,
    helperDir: HELPER_STATE,
    configPath,
    trustPath: join(ETC, 'helper-trust.json'),
    faults: join(STATE, 'faults'),
    helperFaults: join(HELPER_STATE, 'faults'),
  }
  const token = await w.enrollmentToken()
  // The program the installation linked, as the operator runs it (node-runbook.md §3).
  await copyFile('/usr/bin/exponetdb-node', join(w.dir, 'exponetdb-node'))
  const enrolled = await w.runEnroll(prepared, token)
  expect(enrolled.ok, enrolled.stderr).toBe(true)
  const nodeId = /enrolled as (nod_[0-9A-Z]{26})/.exec(enrolled.stdout)?.[1] ?? ''
  await run('/usr/sbin/exponetdb-node-helper', ['trust', '--agent-state', STATE])
  w.node = { ...prepared, nodeId, token }
  await run('systemctl', ['start', 'exponetdb-node-helper.socket', AGENT_UNIT])
  await w.nodeOnline()
}, 600_000)

afterEach(async (context) => {
  if (context.task.result?.state !== 'fail') return
  const units = UNITS.flatMap((unit) => ['-u', unit])
  const { stdout } = await run('journalctl', ['--no-pager', '-n', '200', ...units])
  console.error(stdout)
})

afterAll(async () => {
  if (!installed) return
  await run('systemctl', ['stop', ...UNITS]).catch(() => undefined)
  for (const unit of UNITS) {
    await rm(`/etc/systemd/system/${unit}.d`, { recursive: true, force: true })
  }
  const wants = ['multi-user.target.wants', 'sockets.target.wants']
  const links = ['', ...wants].flatMap((dir) =>
    UNITS.map((unit) => join('/etc/systemd/system', dir, unit)),
  )
  for (const path of [...PROGRAMS, ...links, ...PATHS]) {
    await rm(path, { recursive: true, force: true })
  }
  await run('systemctl', ['daemon-reload'])
}, 120_000)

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
    expect(await shownVersion()).toBe('1.1.0-e2e')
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
    expect(await shownVersion()).toBe('1.1.0-e2e')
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
