import { type MigrationId, systemClock } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { TargetError } from '@exponetdb/postgres'
import type { Connector } from '@exponetdb/registry'
import { serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationKinds, planMigrationRollback, planMigrationVerify } from '../src/index.ts'
import { migrationWorld, type Target, type World } from './world.ts'

/**
 * The binding checks of the migration kinds when a database cannot be read: the check names why
 * (`unread`), so the refusal is not called a stale plan; any other error stays a stale binding.
 */
let w: World
let staging: Target
let production: Target
let id = '' as MigrationId

/** The connector with every session to one target failing the same way. */
const failing = (to: Target, error: TargetError): Connector =>
  new Proxy(w.h.workerConnector, {
    get(real, prop) {
      const value = Reflect.get(real, prop, real)
      if (typeof value !== 'function') return value
      if (prop !== 'forTarget') return value.bind(real)
      return (target: Target['record'], ...rest: unknown[]) =>
        target.targetId === to.record.targetId
          ? Promise.reject(error)
          : value.call(real, target, ...rest)
    },
  })

const check = (plan: PlanRecord, connector: Connector) => {
  const kind = migrationKinds({
    store: w.h.worker,
    keyring: w.h.keyring,
    clock: systemClock,
    connector,
    installationId: w.h.db.installationId,
    engineVersion: '0.1.0+test',
  }).find((k) => k.kind === plan.kind)
  if (kind === undefined) throw new Error(plan.kind)
  return kind.checkBindings(plan, {})
}

const expired = new TargetError('TARGET_TLS_FAILED', 'tls_expired')
const otherDatabase = new TargetError('TARGET_IDENTITY_MISMATCH', 'marker_mismatch')

beforeAll(async () => {
  w = await migrationWorld('exdb_it_unread', serverFor(17))
  // Approvals are policy, not this suite's subject.
  w.setRules('registry-only')
  staging = await w.registerTarget('staging', 'nonprod')
  production = await w.registerTarget('production', 'prod', 'staging')
  id = w.ulid()
  const change = w.bundle({
    id,
    up: 'CREATE TABLE public.unread (id int);\n',
    down: 'DROP TABLE public.unread;\n',
  })
  expect(await w.apply(await w.plan(staging, { bundles: [change] }))).toMatchObject({
    state: 'succeeded',
  })
}, 120_000)

afterAll(async () => {
  await w?.close()
})

describe('a database the binding check cannot read', () => {
  it.each(['migration.apply', 'migration.rollback', 'migration.verify'])(
    '%s names why',
    async (kind) => {
      const planned = {
        'migration.apply': () =>
          w.plan(staging, {
            bundles: [w.bundle({ up: 'CREATE TABLE public.unread_2 (id int);\n' })],
          }),
        'migration.rollback': () =>
          w.h.serve.transaction('test.unread.rollback', (tx) =>
            planMigrationRollback(tx, w.ctx, w.a, staging.record.targetId, id),
          ),
        'migration.verify': () =>
          w.h.serve.transaction('test.unread.verify', (tx) =>
            planMigrationVerify(tx, w.ctx, w.a, staging.record.targetId, id, {}),
          ),
      }[kind]
      const plan = await planned?.()
      if (plan === undefined) throw new Error(kind)
      expect(plan.kind).toBe(kind)
      expect(await check(plan, w.h.workerConnector)).toEqual([])
      expect(await check(plan, failing(staging, expired))).toEqual([
        { binding: 'target', actual: 'unreachable', unread: 'TARGET_TLS_FAILED' },
      ])
      expect(await check(plan, failing(staging, otherDatabase))).toEqual([
        { binding: 'target', actual: 'target_identity_mismatch' },
      ])
    },
  )

  it('a production plan names the evidence target when only that one is away', async () => {
    const plan = await w.plan(production, { migrationIds: [id] })
    expect(await check(plan, w.h.workerConnector)).toEqual([])
    expect(await check(plan, failing(staging, expired))).toEqual([
      { binding: 'evidence', actual: 'unreachable', unread: 'STAGING_EVIDENCE_UNREACHABLE' },
    ])
    expect(await check(plan, failing(staging, otherDatabase))).toEqual([
      { binding: 'evidence', actual: 'target_identity_mismatch' },
    ])
    expect(await check(plan, failing(production, expired))).toEqual([
      { binding: 'target', actual: 'unreachable', unread: 'TARGET_TLS_FAILED' },
    ])
  })
})
