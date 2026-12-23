import { ControlStoreError } from '@exponetdb/control-store'
import { describe, expect, it } from 'vitest'
import { healthCompanions } from '../src/health-companions.ts'

/** Against a stand-in for the store; the real one is in apps/server/test/http-wave8.int.test.ts. */
const placement = (managementMode: 'agent' | 'external') =>
  ({ clusterId: 'cls_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', managementMode }) as never

function host(options: { fails?: Error; allowed?: boolean }) {
  const asked: string[] = []
  return {
    asked,
    clock: { nowMs: () => 0 },
    allowed: async (_q: unknown, action: string) => {
      asked.push(action)
      return options.allowed ?? true
    },
    store: {
      query: async () => {
        if (options.fails !== undefined) throw options.fails
        return { rows: [] }
      },
    },
  }
}

describe('the node and the backups beside the health of a target', () => {
  it('are not read for a target without a placement', async () => {
    const h = host({ fails: new Error('not to be asked') })
    expect(await healthCompanions(h as never, {} as never, null)).toEqual({
      node: null,
      backups: null,
      missing: { node: 'not_placed', backups: 'not_placed' },
    })
    expect(h.asked).toEqual([])
  })

  it('say that an external cluster has no agent and what may not be seen', async () => {
    const h = host({ allowed: false })
    expect(await healthCompanions(h as never, {} as never, placement('external'))).toEqual({
      node: null,
      backups: null,
      missing: { node: 'external', backups: 'not_permitted' },
    })
  })

  it('are missing with a reason when the store does not answer, and never hide a defect', async () => {
    const down = host({ fails: new ControlStoreError('control_store_unavailable') })
    expect(await healthCompanions(down as never, {} as never, placement('agent'))).toEqual({
      node: null,
      backups: null,
      missing: { node: 'read_failed', backups: 'read_failed' },
    })
    for (const error of [
      new ControlStoreError('control_store_permission_denied'),
      new ControlStoreError('control_store_invalid_result'),
      new TypeError('a defect'),
    ]) {
      const defect = host({ fails: error })
      await expect(healthCompanions(defect as never, {} as never, placement('agent'))).rejects.toBe(
        error,
      )
    }
  })
})
