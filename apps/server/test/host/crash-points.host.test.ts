import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hostScenario } from '../support/host-world.ts'

/**
 * Host scenario: the agent killed (SIGKILL) at every job boundary of a
 * configuration change (G5 item 4, control-plane.md §9.4, ADR-0025), on a
 * cluster of its own. systemd (or the world without it) restarts the process;
 * each case ends in the outcome the host proves, with one apply job and never
 * a second effect. The helper's effect points: helper-crash-points.host.test.ts.
 */
const w = hostScenario({ scenario: 'crash-points' })
const APPLY = 'postgres.config.apply@2'

describe('a crash at every job, statement and delivery point (host scenario)', () => {
  it('accepted: the job never runs; its one statement says so', async () => {
    await w.inject(APPLY, 'accepted', 'crash')
    const op = await w.finished(await w.configChange('9MB'), 300_000)
    expect([op.state, op.applyOutcome, op.errorCode], w.lines.join('')).toEqual([
      'failed',
      'not_applied',
      'JOB_EXPIRED',
    ])
    expect(existsSync(w.requireNode().faults)).toBe(false)
    expect(await w.psql('SHOW work_mem')).toBe('4MB')
  })

  it('effect, before the host changed: nothing is decided before the settle time, then not applied', async () => {
    await w.inject(APPLY, 'effect', 'crash')
    const op = await w.finished(await w.configChange('9MB'), 400_000)
    expect([op.state, op.applyOutcome], w.lines.join('')).toEqual(['failed', 'not_applied'])
    expect(await w.psql('SHOW work_mem')).toBe('4MB')
    expect((await w.applyJobs(op.id)).length).toBe(1)
  })

  it('executed, after the effect and before the statement: the journaled steps prove the reload (ADR-0025)', async () => {
    await w.inject(APPLY, 'executed', 'crash')
    const op = await w.finished(await w.configChange('9MB'), 400_000)
    expect([op.state, op.applyOutcome, op.verificationOutcome], w.lines.join('')).toEqual([
      'succeeded',
      'applied',
      'passed',
    ])
    expect(await w.psql('SHOW work_mem')).toBe('9MB')
    expect(await w.statementOf(op.id)).toEqual({
      outcome: 'failed',
      steps: [
        'check:succeeded',
        'write_fragment:running',
        'write_fragment:succeeded',
        'reload:succeeded',
      ],
    })
  })

  let value = '9MB'
  for (const point of ['stored', 'stated', 'closed', 'acknowledged', 'delivered'] as const) {
    it(`${point}: the one stored statement decides; one job, one effect, never signed again`, async () => {
      value = value === '9MB' ? '10MB' : '9MB'
      await w.inject(APPLY, point, 'crash')
      const op = await w.finished(await w.configChange(value), 400_000)
      expect([point, op.state, op.applyOutcome, op.verificationOutcome], w.lines.join('')).toEqual([
        point,
        'succeeded',
        'applied',
        'passed',
      ])
      expect(await w.psql('SHOW work_mem')).toBe(value)
      expect((await w.statementOf(op.id)).outcome).toBe('succeeded')
      expect(existsSync(w.requireNode().faults), point).toBe(false)
    })
  }

  it('nothing the agent or the helper logged, and no audit event, carries a secret', async () => {
    await w.expectNoSecretLogged()
  })
})
