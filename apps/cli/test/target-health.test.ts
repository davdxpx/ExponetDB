import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeApi, ok, ulid } from './fake-api.ts'

/** `health` against a fake API: a part of the answer that is missing prints why (health.md §9.1). */
let api: FakeApi
const TGT = ulid('tgt', 1)
const T = '2026-12-23T10:00:00.000Z'

const health = (over: object) => ({
  targetId: TGT,
  lifecycle: 'active',
  state: 'healthy',
  source: 'sampled',
  observedAt: T,
  conditions: [],
  unknownBecause: null,
  probes: [],
  node: null,
  backups: null,
  ...over,
})

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
})
afterEach(() => api.close())

async function print(over: object): Promise<string> {
  api.on('GET', `/targets/${TGT}/health`, ok('getTargetHealth', health(over)))
  const r = await api.cli(['health', TGT])
  expect(r.code, r.stderr).toBe(0)
  return r.stdout
}

describe('health', () => {
  it('prints why the node and the backups are missing', async () => {
    const withheld = await print({ missing: { node: 'not_permitted', backups: 'not_permitted' } })
    expect(withheld.match(/not shown to you/g)).toHaveLength(2)
    const failed = await print({ missing: { node: 'external', backups: 'read_failed' } })
    expect(failed).toContain('none (external cluster)')
    expect(failed).toContain('unknown (could not be read)')
  })

  it('tells that no backup is set up from a protection that is only unknown', async () => {
    const backups = { state: 'unknown', source: 'inferred', observedAt: T }
    expect(await print({ backups, missing: { backups: 'no_repository' } })).toContain(
      'no repository registered',
    )
    expect(await print({ backups })).not.toContain('no repository registered')
  })
})
