import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { agentLacks, hostScenario, run } from '../support/host-world.ts'

/**
 * Host scenario: the root helper killed (SIGKILL) at its effect points during
 * a configuration change (G5 item 4, control-plane.md §9.4, ADR-0025), on a
 * cluster of its own. systemd (or the world without it) restarts the process;
 * each case ends in the outcome the host proves, with one apply job and never
 * a second effect. The agent's job boundaries: crash-points.host.test.ts.
 */
const w = hostScenario({ scenario: 'helper-crash-points' })
const HBA = 'postgres.hba.apply@2'

const shown = async (operationId: string) =>
  (await w.call('GET', `/api/v1/operations/${operationId}`)).body

/** The person who has to decide reads what is the matter, and ends the operation. */
async function release(operationId: string): Promise<void> {
  expect((await shown(operationId)).failure.remediation).toMatch(
    /may not be in effect.*force-release.*reload/,
  )
  const plan = await w.call('POST', `/api/v1/operations/${operationId}/force-release`, {
    outcome: 'applied',
    reason: 'The file has the new content; loading it follows.',
  })
  expect(plan.status, plan.text).toBe(201)
  await w.reauth()
  const applied = await w.call('POST', `/api/v1/plans/${plan.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  expect((await w.finished(applied.body.id)).state).toBe('succeeded')
}

describe('a crash of the helper at every effect point (host scenario)', () => {
  it('helper admitted: the helper recorded the effect and died before it: not applied, and the job is spent', async () => {
    const before = await w.psql('SHOW work_mem')
    await w.injectHelper('config.patch_fragment', 'admitted', 'crash')
    const op = await w.finished(await w.configChange('12MB'), 400_000)
    expect([op.state, op.applyOutcome], w.lines.join('')).toEqual(['failed', 'not_applied'])
    expect(await w.psql('SHOW work_mem')).toBe(before)
    expect(existsSync(w.requireNode().helperFaults)).toBe(false)
    expect((await w.applyJobs(op.id)).length).toBe(1)
    // A new plan is a new job: it runs.
    const next = await w.finished(await w.configChange('12MB'))
    expect([next.state, next.verificationOutcome]).toEqual(['succeeded', 'passed'])
    expect(await w.psql('SHOW work_mem')).toBe('12MB')
  })

  it('helper performed: the fragment was written and the agent never heard; applied, not proven, never run again', async () => {
    const before = await w.psql('SHOW work_mem')
    await w.injectHelper('config.patch_fragment', 'performed', 'crash')
    const op = await w.finished(await w.configChange('13MB'), 400_000)
    expect(existsSync(w.requireNode().helperFaults)).toBe(false)
    // The host shows the write (reconciled: applied), but no statement of the
    // job proves a reload, so nothing claims the value is in effect: the
    // operation stops for a person, and the job never runs again.
    expect(
      [op.state, op.applyOutcome, op.verificationOutcome, op.errorCode],
      w.lines.join(''),
    ).toEqual(['needs_attention', 'applied', 'error', 'VERIFICATION_ERROR'])
    expect(await w.statementOf(op.id)).toEqual({
      outcome: 'failed',
      steps: ['check:succeeded', 'write_fragment:running'],
    })
    expect(readFileSync(w.instance.managedInclude, 'utf8')).toContain("work_mem = '13MB'")
    expect(await w.psql('SHOW work_mem')).toBe(before)

    // The way out that ExponetDB names works.
    await release(op.id)
    expect((await shown(op.id)).failure.remediation).toContain('Plan a reload')
    await w.inspect('postgres.status@1')
    expect((await w.planAndApply({ kind: 'postgres.reload' })).state).toBe('succeeded')
    expect(await w.psql('SHOW work_mem')).toBe('13MB')
  })

  it('access rules count as verified only once they are proven to be loaded, also the second time', async () => {
    await w.psql("CREATE ROLE exdb_drill LOGIN PASSWORD 'drill'")
    const lets = () =>
      run('env', [
        'PGPASSWORD=drill',
        'PGSSLMODE=require',
        ...['psql', '-h', '127.0.0.1', '-p', String(w.instance.port), '-U', 'exdb_drill'],
        ...['-d', 'postgres', '-Atc', 'SELECT 1'],
      ]).then(
        () => true,
        () => false,
      )
    const reject = async () => {
      await w.inspect('postgres.hba.inspect@2')
      return w.planAndApply({
        kind: 'postgres.hba.apply',
        managedRules: [
          {
            type: 'hostssl',
            database: ['postgres'],
            user: ['exdb_drill'],
            address: '127.0.0.1/32',
            method: 'reject',
            map: null,
          },
        ],
        protectedAccess: [],
      })
    }
    expect(await lets()).toBe(true)
    const takesBack = !agentLacks('takes-rules-back')
    const lost = [
      'check:succeeded',
      'write_file:running',
      ...(takesBack ? ['restore:running'] : []),
    ]

    // The answer to the write is lost: the agent puts the previous file back, and so it is reported.
    // An older one does not: that is the first time below.
    if (takesBack) {
      const original = readFileSync(w.instance.hbaFile, 'utf8')
      await w.injectHelper('hba.write', 'performed', 'crash')
      const back = await reject()
      expect(existsSync(w.requireNode().helperFaults)).toBe(false)
      expect(readFileSync(w.instance.hbaFile, 'utf8')).toBe(original)
      expect(await lets()).toBe(true)
      expect([back.state, back.applyOutcome]).toEqual(['failed', 'not_applied'])
      expect(await w.statementOf(back.id, HBA)).toEqual({
        outcome: 'failed',
        steps: [...lost, 'restore:succeeded'],
      })
    }

    // The helper dies again before it puts the file back: the file keeps the new rules. The second
    // time it has them already.
    const again = { op: 'hba.restore', point: 'admitted' }
    for (const time of ['first', 'second']) {
      await w.injectHelper('hba.write', 'performed', 'crash', takesBack ? again : undefined)
      const op = await reject()
      expect(existsSync(w.requireNode().helperFaults), time).toBe(false)
      expect(readFileSync(w.instance.hbaFile, 'utf8')).toContain('exdb_drill')
      expect(await lets(), time).toBe(true)
      expect([op.state, op.applyOutcome, op.verificationOutcome, op.errorCode], time).toEqual([
        'needs_attention',
        'applied',
        'error',
        'VERIFICATION_ERROR',
      ])
      expect(await w.statementOf(op.id, HBA), time).toEqual({ outcome: 'failed', steps: lost })
      await release(op.id)
    }
    // Nothing fails: the agent loads the rules and says so.
    expect(await reject()).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect(await lets()).toBe(false)
  })

  it('nothing the agent or the helper logged, and no audit event, carries a secret', async () => {
    await w.expectNoSecretLogged()
  })
})
