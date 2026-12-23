import { describe, expect, it } from 'vitest'
import { secondLook } from '../src/composition/second-look.ts'

/** A process that comes back after an outage of the Control Store must not be told as lost. */
describe('the second look', () => {
  it('confirms once, and only after the gap', () => {
    const look = secondLook(10_000)
    expect(look(['a'], 0)).toEqual([])
    expect(look(['a'], 50)).toEqual([])
    expect(look(['a', 'b'], 15_000)).toEqual(['a'])
    expect(look(['a', 'b'], 30_000)).toEqual(['b'])
    expect(look(['a', 'b'], 45_000)).toEqual([])
  })

  it('starts again when a look in between missed it', () => {
    const look = secondLook(10_000)
    expect(look(['a'], 0)).toEqual([])
    expect(look([], 15_000)).toEqual([])
    expect(look(['a'], 300_000)).toEqual([])
    expect(look(['a'], 315_000)).toEqual(['a'])
  })
})
