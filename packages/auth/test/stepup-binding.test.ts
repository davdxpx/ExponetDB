import { createHash } from 'node:crypto'
import { canonicalBytes } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import { type StepUpBinding, stepUpBindingDigest } from '../src/stepup.ts'

/** Maturation D-8: the step-up binding v2 binds a window's plan set; version 1 stays byte for byte. */
const BASE = {
  installationId: 'ins_01M46VP9A1J9EGS4ZYVCFC16NQ',
  identityId: 'idn_01M46VP9A1J9EGS4ZYVCFC16NQ',
  clientId: 'cli_01M47XTGSDXW4ASYC2ZX7YK0X0',
  grantId: 'grt_01M46VP9A1J9EGS4ZYVCFC16NQ',
} as const

function v1(binding: object): string {
  const bytes = canonicalBytes({ v: 'exponetdb/step-up/v1', ...binding })
  if (!bytes.ok) throw new Error('jcs')
  return `sha256:${createHash('sha256').update(bytes.value).digest('hex')}`
}

describe('step-up binding digests', () => {
  it('keeps version 1 exactly as before for plan.apply and token reveals', () => {
    const apply: StepUpBinding = {
      ...BASE,
      action: 'plan.apply',
      planId: 'pln_01M46VP9A1J9EGS4ZYVCFC16NQ',
      planHash: `sha256:${'a'.repeat(64)}`,
      tokenId: null,
    }
    expect(stepUpBindingDigest(apply)).toBe(v1(apply))
    // Literal vectors (REV-APR P3-5): stable whatever the formula's implementation.
    expect(stepUpBindingDigest(apply)).toBe(
      'sha256:146e10309c874cb69b522f50b3043bacd09e7a1222429c5af14531098ec43c3c',
    )
    const reveal: StepUpBinding = {
      ...BASE,
      action: 'node.enrollment_token.reveal',
      planId: null,
      planHash: null,
      tokenId: 'ent_01M46VP9A1J9EGS4ZYVCFC16NQ',
    }
    expect(stepUpBindingDigest(reveal)).toBe(v1(reveal))
    expect(stepUpBindingDigest(reveal)).toBe(
      'sha256:2b4bf85c2021327c2998d126ffd6559a478e3e0d4d62ef95c96a99540a3e121a',
    )
  })

  it('binds a window step-up to its plan set with version 2', () => {
    const window = (planSetDigest: string): StepUpBinding => ({
      ...BASE,
      action: 'authorization_window.create',
      planId: null,
      planHash: null,
      tokenId: null,
      planSetDigest,
    })
    const a = stepUpBindingDigest(window(`sha256:${'1'.repeat(64)}`))
    expect(a).not.toBe(stepUpBindingDigest(window(`sha256:${'2'.repeat(64)}`)))
    expect(a).not.toBe(v1(window(`sha256:${'1'.repeat(64)}`)))
  })
})
