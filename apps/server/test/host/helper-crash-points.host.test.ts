import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hostScenario } from '../support/host-world.ts'

/**
 * Host scenario: the root helper killed (SIGKILL) at its effect points during
 * a configuration change (G5 item 4, control-plane.md §9.4, ADR-0025), on a
 * cluster of its own. systemd (or the world without it) restarts the process;
 * each case ends in the outcome the host proves, with one apply job and never
 * a second effect. The agent's job boundaries: crash-points.host.test.ts.
 */
const w = hostScenario({ scenario: 'helper-crash-points' })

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
  })

  it('nothing the agent or the helper logged, and no audit event, carries a secret', async () => {
    await w.expectNoSecretLogged()
  })
})
