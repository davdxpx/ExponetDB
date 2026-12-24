import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENT_DIR, eventually, hostScenario, LabUnavailable, run } from '../support/host-world.ts'
import { AGENT_UNIT, HELPER_STATE, installedAgent, STATE } from '../support/installed-agent.ts'

/**
 * Host scenario: the agent of the newest release is replaced by the one of this commit on the same
 * host, by hand and with everything it left there, and back again (node-runbook.md §2.2 and §8,
 * "Upgrade and downgrade"). Each time the earlier agent dies in the middle of a job, so the next
 * one has to finish what another version began: the change took effect and nobody was told, or the
 * signed statement lies on the disk and was never sent.
 *
 * The released agent is built from its tag, with the end-to-end seams, and installed as its runbook
 * says: programs and units file by file, or by its own root helper once a release brings the layout
 * for updates. Needs the release tags (`git fetch --tags`).
 */
const w = hostScenario({ scenario: 'agent-in-place', enroll: false, setup: () => setup() })
const host = installedAgent(w)

const APPLY = 'postgres.config.apply@2'
const NEW = '99.0.0'
/** What a node must never forget: the jobs it ran, their nonces, the effects of its helper. */
const JOURNAL = join(STATE, 'journal', 'journal.log')
const EFFECTS = join(HELPER_STATE, 'effects.log')
const RECORDS = [JOURNAL, join(STATE, 'journal', 'nonces.log'), EFFECTS]

/**
 * The records of such a file without its hash chain: an agent that starts writes the file anew
 * behind a checkpoint, with what it keeps.
 */
const recordsOf = (path: string): string[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record['kind'] !== 'checkpoint')
    .map(({ seq: _seq, prev: _prev, hash: _hash, ...record }) => JSON.stringify(record))

/** The newest release of the agent, without prereleases. */
function newestRelease(): string {
  const tags = execFileSync('git', ['tag', '--list', 'node-agent@*', '--sort=-version:refname'], {
    cwd: AGENT_DIR,
    encoding: 'utf8',
  })
  const tag = tags.split('\n').find((line) => /^node-agent@[0-9.]+$/.test(line))
  if (tag === undefined) {
    throw new LabUnavailable('environment', 'no release tag node-agent@*; are the tags fetched?')
  }
  return tag.slice('node-agent@'.length)
}

let released = ''
let toReleased: () => Promise<void>
const toNew = () => host.install('new', { enable: false })

async function setup(): Promise<void> {
  released = newestRelease()
  await host.prepare({ updateDeadlineSeconds: 60 })
  const source = join(w.dir, 'released')
  await mkdir(source)
  await run(
    'bash',
    [
      '-c',
      'set -o pipefail; git archive "$1" . | tar -x -C "$2"',
      '_',
      `node-agent@${released}`,
      source,
    ],
    { cwd: AGENT_DIR },
  )
  await host.packRelease('new', NEW)
  const systemd = join(source, 'packaging', 'systemd')
  if (existsSync(join(systemd, 'exponetdb-node-update-guard.service'))) {
    await host.packRelease('released', released, undefined, source)
    toReleased = () => host.install('released', { enable: true })
  } else {
    const programs = await host.build(released, source)
    toReleased = () => host.copy(programs, systemd)
  }
  await toReleased()
  await host.enroll()
}

/** The version the running process says it is, not only what lies on the disk. */
async function running(): Promise<string> {
  const { stdout } = await run('systemctl', ['show', '-p', 'MainPID', '--value', AGENT_UNIT])
  const program = await realpath(`/proc/${stdout.trim()}/exe`)
  return (await run(program, ['version'])).stdout
}

let memory = 4
/** A value PostgreSQL does not have yet: its effect cannot be one of an earlier change. */
const nextValue = () => {
  memory += 1
  return `${memory}MB`
}

async function works(): Promise<void> {
  await w.inspect('postgres.status@1')
  const value = nextValue()
  const done = await w.finished(await w.configChange(value))
  expect(done).toMatchObject({
    state: 'succeeded',
    applyOutcome: 'applied',
    verificationOutcome: 'passed',
  })
  expect(await w.psql('SHOW work_mem')).toBe(value)
}

/** The agent stops for good at this point of a change that PostgreSQL already has. */
async function dieAt(point: 'executed' | 'stored') {
  const { faults } = w.requireNode()
  const value = nextValue()
  // The basis is read before the fault is armed; only the change itself meets it.
  await w.inject(APPLY, point, 'hold')
  const operationId = await w.configChange(value)
  await eventually(
    'the change to take effect',
    () => w.psql('SHOW work_mem'),
    (now) => now === value,
  )
  const stored = () => readdirSync(join(STATE, 'buffer')).filter((f) => f.endsWith('.json'))
  // PostgreSQL has the change a moment before the agent has noted it.
  const jobId = String((await w.applyJobs(operationId))[0]?.['job_id'])
  await eventually(
    'the agent to note the change',
    async () => recordsOf(JOURNAL).filter((r) => r.includes(jobId) && r.includes('"reload"')),
    (steps) => steps.some((step) => step.includes('"succeeded"')),
  )
  if (point === 'stored') {
    await eventually(
      'the statement on the disk',
      async () => stored(),
      (f) => f.length === 1,
    )
  }
  await run('systemctl', ['kill', '--signal=KILL', AGENT_UNIT])
  await host.stop()
  await rm(faults)
  const files = stored()
  expect(files).toEqual(point === 'stored' ? [`${jobId}.json`] : [])
  const statement: unknown =
    files.length === 0
      ? undefined
      : JSON.parse(readFileSync(join(STATE, 'buffer', `${jobId}.json`), 'utf8'))
  return { operationId, jobId, value, statement }
}

/** Replaces the agent in the middle of a change; the next one ends it, once and truthfully. */
async function replace(
  point: 'executed' | 'stored',
  version: string,
  install: () => Promise<void>,
): Promise<void> {
  const nodes = await w.sql('SELECT node_id, state FROM nodes.nodes ORDER BY node_id')
  const { operationId, jobId, value, statement } = await dieAt(point)
  const before = RECORDS.map(recordsOf)
  await install()
  await host.start()
  await w.nodeOnline()
  await host.shows(`${version}-e2e`)
  expect(await running()).toContain(`${version}-e2e`)

  const done = await w.finished(operationId, 400_000)
  expect(done).toMatchObject({
    state: 'succeeded',
    applyOutcome: 'applied',
    verificationOutcome: 'passed',
  })
  if (statement === undefined) {
    // Nobody signed that it succeeded; the steps the earlier version noted prove it (ADR-0025).
    expect(await w.statementOf(operationId)).toEqual({
      outcome: 'failed',
      steps: [
        'check:succeeded',
        'write_fragment:running',
        'write_fragment:succeeded',
        'reload:succeeded',
      ],
    })
  } else {
    // The very statement the earlier version signed, not a new one.
    const rows = await w.sql('SELECT completion FROM nodes.jobs WHERE job_id = $1', [jobId])
    expect(rows[0]?.['completion']).toEqual(statement)
  }
  // The root helper did for this job what it had done when the agent died, and nothing after it.
  const effectsOf = (records: readonly string[]) => records.filter((r) => r.includes(jobId))
  const effects = effectsOf(before[RECORDS.indexOf(EFFECTS)] ?? [])
  expect(effects.length).toBeGreaterThan(0)
  expect(effectsOf(recordsOf(EFFECTS))).toEqual(effects)
  expect(await w.psql('SHOW work_mem')).toBe(value)

  await works()
  // The same node, and it forgot nothing.
  expect(await w.sql('SELECT node_id, state FROM nodes.nodes ORDER BY node_id')).toEqual(nodes)
  RECORDS.forEach((path, i) => {
    const kept = before[i] ?? []
    const now = recordsOf(path)
    expect(kept.length, path).toBeGreaterThan(0)
    expect(now.length, path).toBeGreaterThan(kept.length)
    expect(now.slice(0, kept.length), path).toEqual(kept)
  })
}

describe('another version of the agent on the same host (host scenario)', () => {
  it('the released agent works, installed as its runbook says', async () => {
    expect(await running()).toContain(`${released}-e2e`)
    await works()
  })

  it('the new agent takes over a change the released one made and did not report', async () => {
    await replace('executed', NEW, toNew)
  })

  it('the released agent takes over a statement the new one stored and did not send', async () => {
    await replace('stored', released, () => toReleased())
  })

  it('the new agent takes over a statement the released one stored and did not send', async () => {
    await replace('stored', NEW, toNew)
  })

  it('the released agent takes over a change the new one made and did not report', async () => {
    await replace('executed', released, () => toReleased())
  })

  it('nothing the agents or their helpers logged carries the enrollment token', async () => {
    const text = await host.logs()
    expect(text).toContain(`${released}-e2e`)
    expect(text).toContain(`${NEW}-e2e`)
    expect(text).not.toContain(w.requireNode().token.slice(7, 47))
    expect(existsSync(w.requireNode().faults)).toBe(false)
  })
})
