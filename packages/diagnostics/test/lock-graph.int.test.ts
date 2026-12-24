import type { TargetRecord } from '@exponetdb/registry'
import { runAsSuperuser, serverFor, withHealthCondition, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import { lockGraph, sampleActivity } from '../src/index.ts'
import { statementTarget } from './statement-target.ts'

/**
 * The lock graph (health.md §9) on PostgreSQL 16, 17 and 18, with real waits: when a wait began,
 * and a wait behind a prepared transaction, which belongs to no session.
 */
describe.each([16, 17, 18] as const)('the lock graph on PostgreSQL %i', (major) => {
  const server = serverFor(major)
  let h: Harness
  let target: TargetRecord
  let db: string

  beforeAll(async () => {
    const made = await statementTarget(`exdb_it_lock_graph_${major}`, server, 'lockgraph', [
      'CREATE TABLE public.items (id int PRIMARY KEY, v int)',
      'INSERT INTO public.items VALUES (1, 1)',
    ])
    h = made.h
    target = made.target
    db = made.databaseName
  }, 300_000)

  afterAll(async () => {
    await h?.close()
  })

  const read = () =>
    lockGraph(
      { store: h.worker, connector: h.workerConnector, installationId: h.db.installationId },
      target,
    )

  it(
    'reports when the wait began, not when its statement began',
    () =>
      withHealthCondition(server, async () => {
        await withSuperuser(server, db, async (holder) => {
          await holder.query('BEGIN')
          await holder.query('LOCK TABLE public.items IN ACCESS EXCLUSIVE MODE')
          const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0]?.['pid']
          await withSuperuser(server, db, async (waiter) => {
            const waiting = waiter.query(
              'DO $$ BEGIN PERFORM pg_sleep(2); LOCK TABLE public.items IN SHARE MODE; END $$',
            )
            try {
              await expect
                .poll(async () => (await read()).waits[0]?.waitingSince, { timeout: 20_000 })
                .toEqual(expect.any(String))
              const wait = (await read()).waits[0]
              expect(wait).toMatchObject({
                blockingPids: [holderPid],
                lockMode: 'ShareLock',
                relation: 'public.items',
              })
              const { rows } = await holder.query(
                `SELECT extract(epoch FROM ($1::timestamptz - a.query_start))::float8 AS ran
               FROM pg_stat_activity a WHERE a.pid = $2`,
                [wait?.waitingSince, wait?.waitingPid],
              )
              expect(rows[0]?.['ran']).toBeGreaterThanOrEqual(1.9)
            } finally {
              await holder.query('ROLLBACK')
              await waiting
            }
          })
        })
      }),
    240_000,
  )

  it(
    'keeps a wait whose only blocker is a prepared transaction',
    () =>
      withHealthCondition(server, async () => {
        const gid = `exdb_lock_graph_${major}`
        await withSuperuser(server, db, async (c) => {
          await c.query('BEGIN')
          await c.query('UPDATE public.items SET v = 2 WHERE id = 1')
          await c.query(`PREPARE TRANSACTION '${gid}'`)
        })
        await withSuperuser(server, db, async (first) => {
          await withSuperuser(server, db, async (second) => {
            const row = first.query('UPDATE public.items SET v = 3 WHERE id = 1')
            let table: Promise<unknown> = Promise.resolve()
            try {
              await expect
                .poll(async () => (await read()).preparedTransactionWaits?.length, {
                  timeout: 20_000,
                })
                .toBe(1)
              // blockingPids holds processes only, and there is none.
              expect((await read()).waits).toEqual([])
              // The sampled history counts the same wait.
              const deps = {
                store: h.worker,
                connector: h.workerConnector,
                installationId: h.db.installationId,
              }
              expect(await sampleActivity(deps, target)).toMatchObject({
                outcome: 'ok',
                value: { lockWaits: 1, longestLockWaitMs: expect.any(Number) },
              })
              await second.query('BEGIN')
              table = second.query('LOCK TABLE public.items IN ACCESS EXCLUSIVE MODE')
              await expect
                .poll(async () => (await read()).preparedTransactionWaits?.length, {
                  timeout: 20_000,
                })
                .toBe(2)
              const { waits, preparedTransactionWaits: prepared = [] } = await read()
              const behindOne = prepared.find((w) => w.lockMode !== 'AccessExclusiveLock')
              const behindBoth = prepared.find((w) => w.lockMode === 'AccessExclusiveLock')
              // The second waits for the first as well, so it is in both lists.
              expect(waits).toEqual([{ ...behindBoth, blockingPids: [behindOne?.waitingPid] }])
            } finally {
              await runAsSuperuser(server, db, [`ROLLBACK PREPARED '${gid}'`])
              await row
              await table
            }
          })
        })
        const after = await read()
        expect(after.waits).toEqual([])
        expect(after).not.toHaveProperty('preparedTransactionWaits')
      }),
    240_000,
  )
})
