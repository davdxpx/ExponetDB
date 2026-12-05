import { createTestDatabase, type TestDatabase } from '@exponetdb/control-store/testing'
import type { Clock } from '@exponetdb/kernel'
import { KindRegistry, type PlanRecord } from '@exponetdb/operations'
import { RuleRegistry } from '@exponetdb/policy'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type RegistryAcceptContext, registryAcceptDependencies } from '../src/apply.ts'

/**
 * SEC-04 (maturation security discovery): the re-authentication a registry or
 * node plan requires at acceptance (`node.lifecycle-reauth`, 300 s) is
 * measured on the database clock, as `freshProof` and the approvals measure
 * theirs. A serve host whose clock lags the Control Store must not accept a
 * re-authentication older than the window; one that runs ahead must not
 * refuse a fresh one. Real PostgreSQL decides the time.
 */
let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase('exdb_it_reauth')
}, 120_000)

afterAll(async () => {
  await db?.drop()
})

const MINUTE = 60_000
const requirement = { kind: 'reauth', withinSeconds: 300 } as const
const plan = { body: {} } as unknown as PlanRecord

/** A serve clock `offsetMs` away from the database clock. */
function skewed(offsetMs: number): Clock {
  return { nowMs: () => Date.now() + offsetMs } as unknown as Clock
}

function context(clock: Clock): RegistryAcceptContext {
  return {
    policy: { registry: new RuleRegistry([]), codeVersion: 'test', clock },
    kinds: new KindRegistry([]),
    systemActor: {
      kind: 'system',
      identityId: null,
      label: 'system:serve',
      client: 'system',
      clientId: null,
    } as never,
  }
}

/** Whether a re-authentication `ageMs` old by the database clock meets the requirement. */
async function met(clock: Clock, ageMs: number): Promise<boolean | undefined> {
  return db.store('exdb_serve').transaction('test.reauth', async (tx) => {
    const { rows } = await tx.query(
      'test.reauth.at',
      `SELECT pg_catalog.to_char((pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs => $1))
                                 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      [ageMs / 1000],
    )
    const person = {
      identityId: 'idn_01M49F3N8XAQXXKA8BW1X8Q2H8',
      label: 'human #1',
      reauthAt: rows[0]?.text('at'),
      client: 'web',
      clientId: null,
    } as never
    return registryAcceptDependencies(tx, context(clock), person).requirementMet?.(
      requirement,
      plan,
    )
  })
}

describe('the re-authentication window of a registry or node plan (SEC-04)', () => {
  it('refuses a re-authentication older than the window when the serve clock lags', async () => {
    // 8 minutes old by the database; 3 minutes by a serve clock 5 minutes behind.
    expect(await met(skewed(-5 * MINUTE), 8 * MINUTE)).toBe(false)
  })

  it('accepts a fresh re-authentication when the serve clock runs ahead', async () => {
    // 1 minute old by the database; 11 minutes by a serve clock 10 minutes ahead.
    expect(await met(skewed(10 * MINUTE), 1 * MINUTE)).toBe(true)
  })

  it('decides by the window on a correct clock, and never for a time in the future', async () => {
    expect(await met(skewed(0), 4 * MINUTE)).toBe(true)
    expect(await met(skewed(0), 6 * MINUTE)).toBe(false)
    expect(await met(skewed(0), -2 * MINUTE)).toBe(false)
  })
})
