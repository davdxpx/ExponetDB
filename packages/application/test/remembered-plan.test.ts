import type { PlanView } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { rememberedPlan } from '../src/application.ts'

/** A stand-in: only the id and the size count. */
const plan = (text: string) => ({ id: 'pln_1', text }) as unknown as PlanView
const OVERHEAD = JSON.stringify(plan('')).length

describe('rememberedPlan', () => {
  it('keeps a plan of up to 32 KiB whole, and only the id of a larger one', () => {
    const fits = plan('x'.repeat(32_768 - OVERHEAD))
    expect(rememberedPlan(fits)).toEqual(fits)
    expect(rememberedPlan(plan('x'.repeat(32_769 - OVERHEAD)))).toEqual({ id: 'pln_1' })
  })

  it('counts bytes, not characters', () => {
    expect(rememberedPlan(plan('ä'.repeat(20_000)))).toEqual({ id: 'pln_1' })
  })
})
