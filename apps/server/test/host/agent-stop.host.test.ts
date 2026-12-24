import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_DIR, eventually, hostScenario, run } from '../support/host-world.ts'
import {
  AGENT_UNIT,
  HELPER_SOCKET,
  HELPER_UNIT,
  installedAgent,
  STATE,
} from '../support/installed-agent.ts'

/**
 * Host scenario and fault drills (exponetdb-docs/14-roadmap/fault-drills.md): the shipped units are
 * stopped in good order in the middle of a configuration change, as an operator does for an update
 * by hand and as a host does when it restarts. A change that began is carried to its end and
 * reported before the agent is gone; one that did not begin never does (architecture.md §3).
 */
const w = hostScenario({ scenario: 'agent-stop', enroll: false, setup: () => setup() })
const host = installedAgent(w)
const APPLY = 'postgres.config.apply@2'
const ACCESS = 'postgres.hba.apply@2'
const PATCH = 'config.patch_fragment'
const JOURNAL = join(STATE, 'journal', 'journal.log')

async function setup(): Promise<void> {
  await host.prepare()
  await host.copy(await host.build('0.0.0-drill'), join(AGENT_DIR, 'packaging/systemd'))
  await host.enroll()
}

const property = async (unit: string, name: string) =>
  (await run('systemctl', ['show', '-p', name, '--value', unit])).stdout.trim()
const goOn = async () => {
  const { faults, helperFaults } = w.requireNode()
  await rm(faults, { force: true })
  await rm(helperFaults, { force: true })
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Stops the units while the change is held, lets it go on, and waits until the agent is gone. */
async function stopInTheMiddle(units: readonly string[]): Promise<void> {
  const since = Date.now()
  await run('systemctl', ['stop', '--no-block', ...units])
  await eventually(
    'the agent to be asked to stop',
    () => property(AGENT_UNIT, 'ActiveState'),
    (state) => state === 'deactivating',
  )
  // Asked, and it still waits for its job.
  await sleep(2_000)
  await goOn()
  await eventually(
    'the agent to be gone',
    () => property(AGENT_UNIT, 'ActiveState'),
    (state) => state !== 'deactivating',
    60_000,
  )
  // In good order, not killed by systemd after its 30 s.
  expect(await property(AGENT_UNIT, 'Result')).toBe('success')
  expect(Date.now() - since).toBeLessThan(28_000)
}

/** Starts a change and returns once its job is held at the armed point. */
async function held(value: string, arm: () => Promise<void>, step: string | undefined) {
  await arm()
  const operationId = await w.configChange(value)
  await reaches(operationId, step)
  return operationId
}

/** Waits until the operation's job is held at the armed point, with this step begun. */
async function reaches(operationId: string, step: string | undefined, capability = APPLY) {
  await eventually(
    `the job to be held ${step === undefined ? 'before it starts' : `at ${step}`}`,
    async () => {
      const journal = await readFile(JOURNAL, 'utf8')
      const job = String((await w.applyJobs(operationId, capability))[0]?.['job_id'])
      return journal.split('\n').filter((line) => line.includes(job))
    },
    (records) =>
      step === undefined ? records.length > 0 : records.some((r) => r.includes(`"${step}"`)),
    60_000,
  )
  await sleep(500)
}

/**
 * Starts a change of the access rules while the root helper does not run, as after a start of the
 * host: its socket is open, and nothing in the job asks it before the change. Held where it begins.
 */
async function accessChangeWithoutHelper(address: string): Promise<string> {
  await w.inspect('postgres.hba.inspect@2')
  await w.inject(ACCESS, 'accepted', 'hold')
  const operationId = await w.apply({
    kind: 'postgres.hba.apply',
    managedRules: [
      {
        type: 'hostssl',
        database: ['app'],
        user: ['app_user'],
        address,
        method: 'scram-sha-256',
        map: null,
      },
    ],
    protectedAccess: [],
  })
  await reaches(operationId, undefined, ACCESS)
  await stopHelper()
  await w.inject(ACCESS, 'effect', 'hold')
  await reaches(operationId, 'write_file', ACCESS)
  return operationId
}

/** The root helper is gone; its socket stays open and starts it at the next request. */
async function stopHelper(): Promise<void> {
  await run('systemctl', ['stop', HELPER_UNIT])
  expect(await property(HELPER_SOCKET, 'ActiveState')).toBe('active')
}

const accessRules = () => readFile(w.instance.hbaFile, 'utf8')
/** The change is complete and was reported before the agent was gone. */
async function accessChanged(operationId: string, address: string): Promise<void> {
  expect(await accessRules()).toContain(address)
  expect(await w.statementOf(operationId, ACCESS)).toEqual({
    outcome: 'succeeded',
    steps: [
      'check:succeeded',
      'write_file:running',
      'write_file:succeeded',
      'check_rules:succeeded',
      'reload:succeeded',
      'probe:succeeded',
    ],
  })
  await host.start()
  await w.nodeOnline()
  expect(await w.finished(operationId, 400_000)).toMatchObject({
    state: 'succeeded',
    applyOutcome: 'applied',
    verificationOutcome: 'passed',
  })
}

/** The change is complete and ExponetDB knows it, although no agent runs. */
async function doneWithoutAnAgent(operationId: string, value: string): Promise<void> {
  expect(await w.psql('SHOW work_mem')).toBe(value)
  expect(await w.statementOf(operationId)).toEqual({
    outcome: 'succeeded',
    steps: [
      'check:succeeded',
      'write_fragment:running',
      'write_fragment:succeeded',
      'reload:succeeded',
    ],
  })
}

async function succeeds(operationId: string, value: string): Promise<void> {
  await host.start()
  await w.nodeOnline()
  expect(await w.finished(operationId, 400_000)).toMatchObject({
    state: 'succeeded',
    applyOutcome: 'applied',
    verificationOutcome: 'passed',
  })
  expect(await w.psql('SHOW work_mem')).toBe(value)
  expect((await w.applyJobs(operationId)).length).toBe(1)
}

afterEach(goOn)

describe('an agent that is stopped in the middle of a change', () => {
  it('before the job started: it never runs, and shows as not applied', async () => {
    const id = await held('5MB', () => w.inject(APPLY, 'accepted', 'hold'), undefined)
    await stopInTheMiddle([AGENT_UNIT])
    expect(await w.psql('SHOW work_mem')).toBe('4MB')
    await host.start()
    await w.nodeOnline()
    expect(await w.finished(id)).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await w.psql('SHOW work_mem')).toBe('4MB')
    // Nothing is blocked.
    await succeeds(await w.configChange('5MB'), '5MB')
  })

  it('while its root helper writes the file: the new value is also loaded, and reported at once', async () => {
    const id = await held('6MB', () => w.injectHelper(PATCH, 'admitted', 'hold'), 'write_fragment')
    await stopInTheMiddle([AGENT_UNIT])
    await doneWithoutAnAgent(id, '6MB')
    await succeeds(id, '6MB')
  })

  it('together with its root helper, as before an update by hand: the change is complete', async () => {
    const id = await held('7MB', () => w.injectHelper(PATCH, 'performed', 'hold'), 'write_fragment')
    await stopInTheMiddle([AGENT_UNIT, HELPER_SOCKET, HELPER_UNIT])
    await doneWithoutAnAgent(id, '7MB')
    await succeeds(id, '7MB')
  })

  it('together with its root helper, right before it needs it: the change is complete', async () => {
    const id = await held('10MB', () => w.inject(APPLY, 'effect', 'hold'), 'write_fragment')
    await stopInTheMiddle([AGENT_UNIT, HELPER_SOCKET, HELPER_UNIT])
    await doneWithoutAnAgent(id, '10MB')
    await succeeds(id, '10MB')
  })

  it('after the change, before its report: the report still arrives', async () => {
    const id = await held('8MB', () => w.inject(APPLY, 'executed', 'hold'), 'reload')
    await stopInTheMiddle([AGENT_UNIT])
    await doneWithoutAnAgent(id, '8MB')
    await succeeds(id, '8MB')
  })

  it('while ExponetDB cannot be reached: it stops in time, and the report comes after the start', async () => {
    const id = await held('9MB', () => w.injectHelper(PATCH, 'admitted', 'hold'), 'write_fragment')
    await w.stopGateway()
    await stopInTheMiddle([AGENT_UNIT])
    expect(await w.psql('SHOW work_mem')).toBe('9MB')
    w.startGateway()
    await succeeds(id, '9MB')
  })

  it('while its root helper does not run yet: the change is complete', async () => {
    const id = await accessChangeWithoutHelper('10.2.0.0/16')
    await stopInTheMiddle([AGENT_UNIT])
    await accessChanged(id, '10.2.0.0/16')
  })

  it('together with a root helper that does not run yet: the change is complete', async () => {
    const id = await accessChangeWithoutHelper('10.3.0.0/16')
    await stopInTheMiddle([AGENT_UNIT, HELPER_SOCKET, HELPER_UNIT])
    await accessChanged(id, '10.3.0.0/16')
  })

  it('after its root helper went away: nothing changes once the agent is gone', async () => {
    const id = await accessChangeWithoutHelper('10.4.0.0/16')
    await stopHelper()
    const before = await accessRules()
    // systemd starts the helper only when the agent is gone, and its request still waits there.
    await stopInTheMiddle([AGENT_UNIT])
    await eventually(
      'the root helper to run',
      () => property(HELPER_UNIT, 'ActiveState'),
      (state) => state === 'active',
    )
    await sleep(3_000)
    expect(await accessRules()).toBe(before)
    await host.start()
    await w.nodeOnline()
    const done = await w.finished(id, 400_000)
    expect(done).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await accessRules()).toBe(before)
  })
})
