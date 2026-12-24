import {
  type ControlStore,
  claimDueTask,
  finishTask,
  makeTaskDue,
  registerTasks,
  taskStates,
} from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, systemClock } from '@exponetdb/kernel'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  appendAuditEvent,
  createCheckpoint,
  firstCheckpointMismatch,
  recordBreak,
  settleChainBreaks,
  settleCopiesBreaks,
  standingBreaks,
} from '../src/index.ts'
import { input } from './support.ts'

/** A break stands until a full check of its scope passes (audit.md §4.5). Real PostgreSQL 17. */
let db: MigratedTestDatabase
let worker: ControlStore
let serve: ControlStore

/**
 * The database's time, as a check takes it: a `Date`, so cut to milliseconds. Whatever was written
 * before the call is a full millisecond older, and so is before this time also after the cut.
 */
const now = async () => {
  await worker.query('test.wait', 'SELECT pg_sleep(0.001)')
  const { rows } = await worker.query('test.now', 'SELECT clock_timestamp() AS now')
  return rows[0]?.date('now') ?? new Date(Number.NaN)
}
const standing = async () =>
  (await standingBreaks(serve)).map((b) => [b.scope, b.foundBy, b.reason, b.seq].join(':'))

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_audit_standing')
  worker = db.store('exdb_worker')
  serve = db.store('exdb_serve')
  await worker.transaction('test.audit.append', (tx) =>
    appendAuditEvent(tx, input(), { clock: systemClock }),
  )
  await createCheckpoint(worker, 'manual')
})

beforeEach(async () => {
  await db.asSuperuser((c) =>
    c.query(`DELETE FROM control.maintenance_tasks;
      BEGIN; SET LOCAL session_replication_role = 'replica';
      DELETE FROM audit.checkpoint_exports;
      INSERT INTO audit.checkpoint_exports (checkpoint_seq, sink, location, exported_at)
      SELECT s, 'file', 'x', clock_timestamp() - interval '1 hour' FROM generate_series(1, 9) s;
      COMMIT`),
  )
})

afterAll(async () => {
  await db?.drop()
})

const chain = (
  foundBy: 'incremental' | 'full',
  reason: 'hash_mismatch' | 'sequence_gap',
  seq = 3,
) => recordBreak(worker, { scope: 'chain', foundBy, reason, seq })
const copy = (
  foundBy: 'incremental' | 'full',
  seq: number,
  reason: 'checkpoint_mismatch' | 'checkpoint_copy_missing' = 'checkpoint_mismatch',
) => recordBreak(worker, { scope: 'copies', foundBy, reason, seq })

const held = (place: (seq: number) => boolean) => ({
  sink: 'file',
  held: place,
  accepted: () => false,
})

describe('a break found by a worker check', () => {
  it('keeps when it was first found, and takes the newest reason and time', async () => {
    expect(await standingBreaks(serve)).toEqual([])
    const foundAt = await chain('full', 'hash_mismatch')
    const [first] = await standingBreaks(serve)
    expect(first).toEqual({
      scope: 'chain',
      foundBy: 'full',
      reason: 'hash_mismatch',
      seq: 3,
      foundAt,
      confirmedAt: foundAt,
    })
    await now()
    expect(await chain('full', 'sequence_gap')).toEqual(foundAt)
    const [again] = await standingBreaks(serve)
    expect(again).toMatchObject({ reason: 'sequence_gap', foundAt })
    expect(again?.confirmedAt.getTime()).toBeGreaterThan(foundAt.getTime())
  })

  it('of the chain is settled whichever check found it, and can be found anew', async () => {
    await chain('full', 'hash_mismatch')
    await chain('incremental', 'hash_mismatch')
    await copy('incremental', 7)
    expect(await settleChainBreaks(worker, 9, await now())).toBe(2)
    expect(await standing()).toEqual(['copies:incremental:checkpoint_mismatch:7'])
    const before = await now()
    const anew = await chain('full', 'sequence_gap')
    expect(anew.getTime()).toBeGreaterThanOrEqual(before.getTime())
  })

  it('of the chain stays when the chain ends before its place', async () => {
    await chain('full', 'hash_mismatch', 3)
    await chain('full', 'sequence_gap', 5)
    expect(await settleChainBreaks(worker, 4, await now())).toBe(1)
    expect(await standing()).toEqual(['chain:full:sequence_gap:5'])
  })

  it('of the copies is settled only when its own place held', async () => {
    await copy('full', 7)
    await copy('incremental', 9, 'checkpoint_copy_missing')
    expect(
      await settleCopiesBreaks(
        worker,
        held((seq) => seq > 9),
        await now(),
      ),
    ).toBe(0)
    expect(
      await settleCopiesBreaks(
        worker,
        held((seq) => seq === 9),
        await now(),
      ),
    ).toBe(1)
    expect(await standing()).toEqual(['copies:full:checkpoint_mismatch:7'])
    expect(await settleChainBreaks(worker, 9, await now())).toBe(0)
    expect(
      await settleCopiesBreaks(
        worker,
        held(() => true),
        await now(),
      ),
    ).toBe(1)
    expect(await standing()).toEqual([])
  })

  it('of the copies keeps its first place, and a missing copy never replaces a mismatch', async () => {
    const foundAt = await copy('incremental', 7)
    expect(await copy('incremental', 8)).toEqual(foundAt)
    await copy('incremental', 9, 'checkpoint_copy_missing')
    expect(await standing()).toEqual([
      'copies:incremental:checkpoint_mismatch:7',
      'copies:incremental:checkpoint_copy_missing:9',
    ])
  })

  it('of a full check names each copy that differs', async () => {
    await copy('full', 7)
    await copy('full', 9)
    await copy('full', 9)
    expect(await standing()).toEqual([
      'copies:full:checkpoint_mismatch:7',
      'copies:full:checkpoint_mismatch:9',
    ])
    expect(
      await settleCopiesBreaks(
        worker,
        held((seq) => seq === 7),
        await now(),
      ),
    ).toBe(1)
    expect(await standing()).toEqual(['copies:full:checkpoint_mismatch:9'])
  })

  it('is not settled by a copy exported after it was found, unless its place was accepted', async () => {
    const exported = (at: string) =>
      db.asSuperuser((c) =>
        c.query(`BEGIN; SET LOCAL session_replication_role = 'replica';
          DELETE FROM audit.checkpoint_exports;
          INSERT INTO audit.checkpoint_exports (checkpoint_seq, sink, location, exported_at)
          VALUES (1, 'file', 'x', ${at}), (1, 's3.elsewhere', 'x', clock_timestamp()); COMMIT`),
      )
    await exported("clock_timestamp() - interval '1 hour'")
    await copy('full', 1)
    await copy('full', 1, 'checkpoint_copy_missing')
    await exported('clock_timestamp()')
    expect(
      await settleCopiesBreaks(
        worker,
        held(() => true),
        await now(),
      ),
    ).toBe(0)
    await exported("clock_timestamp() - interval '1 hour'")
    expect(
      await settleCopiesBreaks(
        worker,
        held(() => true),
        await now(),
      ),
    ).toBe(2)
    await copy('full', 1)
    await exported('clock_timestamp()')
    const accepted = { sink: 'file', held: () => false, accepted: (seq: number) => seq === 1 }
    expect(await settleCopiesBreaks(worker, accepted, await now())).toBe(1)
  })

  it('stays when it was found after the passing check had started', async () => {
    const started = await now()
    await chain('incremental', 'hash_mismatch')
    await copy('full', 7)
    expect(await settleChainBreaks(worker, 9, started)).toBe(0)
    expect(
      await settleCopiesBreaks(
        worker,
        held(() => true),
        started,
      ),
    ).toBe(0)
    expect(await standing()).toHaveLength(2)
  })

  it('found in the millisecond a passing check started is never settled by that check', async () => {
    const at = (time: string) =>
      db.asSuperuser((c) =>
        c.query('UPDATE control.maintenance_tasks SET last_finished_at = $1::timestamptz', [time]),
      )
    const started = async (time: string) => {
      const { rows } = await worker.query('test.started', 'SELECT $1::timestamptz AS at', [time])
      return rows[0]?.date('at') ?? new Date(Number.NaN)
    }
    await chain('full', 'hash_mismatch')
    // The start loses its microseconds. Rounded up, it would settle what was found after it.
    await at('2026-12-24T12:00:00.123950Z')
    expect(await settleChainBreaks(worker, 9, await started('2026-12-24T12:00:00.123900Z'))).toBe(0)
    // Found just before the start it stays too: too long is safe, and the next check settles it.
    await at('2026-12-24T12:00:00.123400Z')
    expect(await settleChainBreaks(worker, 9, await started('2026-12-24T12:00:00.123900Z'))).toBe(0)
    expect(await settleChainBreaks(worker, 9, await started('2026-12-24T12:00:00.124000Z'))).toBe(1)
  })

  it('names the first stored checkpoint that disagrees with its event', async () => {
    const set = (hash: string) =>
      db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query("SET LOCAL session_replication_role = 'replica'")
        const { rows } = await c.query('SELECT hash FROM audit.audit_chain_checkpoints LIMIT 1')
        await c.query('UPDATE audit.audit_chain_checkpoints SET hash = $1', [hash])
        await c.query('COMMIT')
        return String(rows[0]?.['hash'])
      })
    expect(await firstCheckpointMismatch(worker)).toBeUndefined()
    const right = await set(`sha256:ac1:${'0'.repeat(64)}`)
    expect(await firstCheckpointMismatch(worker)).toBe(1)
    await set(right)
    expect(await firstCheckpointMismatch(worker)).toBeUndefined()
  })

  it('is no task: not listed, never due, and apart from the outcome of the check', async () => {
    const owner = newId('prc', Date.now())
    await registerTasks(worker, ['audit.verify_full'])
    await claimDueTask(worker, owner, ['audit.verify_full'], 300)
    await recordBreak(worker, { scope: 'chain', foundBy: 'full', reason: 'hash_mismatch', seq: 3 })
    await finishTask(worker, 'audit.verify_full', owner, 'failed', 'task_failed', 0)
    expect((await taskStates(serve)).map((t) => `${t.task}:${t.lastReason}`)).toEqual([
      'audit.verify_full:task_failed',
    ])
    expect(await standing()).toEqual(['chain:full:hash_mismatch:3'])
    // A release that does not know marks lists the row: it must not read as overdue.
    const { rows } = await serve.query(
      'test.due',
      `SELECT bool_and(next_run_at > clock_timestamp() + interval '50 years') AS far,
              bool_and(consecutive_failures = 0 AND lease_owner IS NULL) AS quiet
         FROM control.maintenance_tasks WHERE task LIKE 'mark.%'`,
    )
    expect([rows[0]?.bool('far'), rows[0]?.bool('quiet')]).toEqual([true, true])
  })

  it('makes a task due until a run of it started after the time asked for', async () => {
    const owner = newId('prc', Date.now())
    const due = async () =>
      ((await taskStates(serve))[0]?.nextRunAt.getTime() ?? 0) <= (await now()).getTime()
    await registerTasks(worker, ['audit.verify_full'])
    await claimDueTask(worker, owner, ['audit.verify_full'], 300)
    const since = await now()
    // A run that starts in the same millisecond counts as before it.
    await now()
    // Asked during a run that started before: its end sets the next run, so asking again helps.
    await makeTaskDue(worker, 'audit.verify_full', since)
    await finishTask(worker, 'audit.verify_full', owner, 'succeeded', null, 3600)
    expect(await due()).toBe(false)
    await makeTaskDue(worker, 'audit.verify_full', since)
    expect(await due()).toBe(true)
    await claimDueTask(worker, owner, ['audit.verify_full'], 300)
    await finishTask(worker, 'audit.verify_full', owner, 'succeeded', null, 3600)
    await makeTaskDue(worker, 'audit.verify_full', since)
    expect(await due()).toBe(false)
  })

  it('can be recorded and settled by the worker only', async () => {
    const found = { scope: 'chain', foundBy: 'full', reason: 'hash_mismatch', seq: 3 } as const
    await recordBreak(worker, found)
    await expect(recordBreak(serve, found)).rejects.toThrow()
    await expect(settleChainBreaks(serve, 9, await now())).rejects.toThrow()
    expect(await standing()).toEqual(['chain:full:hash_mismatch:3'])
  })
})
