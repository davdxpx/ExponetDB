import type { OperationRecord } from '@exponetdb/operations'
import {
  readLedgerRows,
  readMigrationEvents,
  sql,
  TargetError,
  type TrustedSql,
  takeTargetLock,
} from '@exponetdb/postgres'
import { type Connector, RegistryError } from '@exponetdb/registry'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { planMigrationGiveUp, planMigrationResume, readProgress } from '../src/index.ts'
import { type DriveOptions, migrationWorld, OWNER, type Target, type World } from './world.ts'

/**
 * A data change in pieces (ADR-0049) on real PostgreSQL. Every table counts in `touched` how often a
 * row was changed, so a row that was changed twice or left out shows.
 */
const pg = serverFor(17)
let w: World
let t: Target

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_pieces_run', pg)
  t = await w.registerTarget('pieces-run', 'nonprod')
}, 240_000)
afterAll(async () => {
  await w?.close()
})

type Admin = Awaited<ReturnType<typeof superuserClient>>
async function admin<T>(fn: (c: Admin) => Promise<T>): Promise<T> {
  const c = await superuserClient(pg, t.database)
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}

/** A table with `rows` old rows; `extra` runs before it becomes part of the schema of the plan. */
const table = (name: string, rows: number, extra = '', type = 'bigint') =>
  admin(async (c) => {
    await c.query(`
      CREATE TABLE ${name} (id ${type} PRIMARY KEY, total numeric, cents bigint, touched int NOT NULL DEFAULT 0);
      INSERT INTO ${name} SELECT ${type === 'uuid' ? 'gen_random_uuid()' : 'g'}, g / 100.0 FROM generate_series(1, ${rows}) g;
      CREATE FUNCTION ${name}_touched() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN NEW.touched := OLD.touched + 1; RETURN NEW; END $$;
      CREATE TRIGGER a_touched BEFORE UPDATE ON ${name} FOR EACH ROW EXECUTE FUNCTION ${name}_touched();
      ${extra}
      ALTER TABLE ${name} OWNER TO ${OWNER};
      ANALYZE ${name};`)
  })

const fill = (name: string, type = 'bigint') =>
  `PREPARE exponetdb_pieces (${type}, ${type}) AS UPDATE public.${name} SET cents = round(total * 100) WHERE id > $1 AND id <= $2 AND cents IS NULL AND total IS NOT NULL;\n`
const checked = (name: string) =>
  `-- check: every row has its cents\nSELECT count(*) = 0 AS ok FROM public.${name} WHERE cents IS DISTINCT FROM round(total * 100);\n`

const bundle = (name: string, up = fill(name)) =>
  w.bundle({
    name: `fill-${name.replaceAll('_', '-')}`,
    up,
    verify: checked(name),
    declared: 'data_rewrite',
    transactional: false,
  })
const idOf = (b: ReturnType<typeof bundle>) => b.directory.slice(0, 26)

/** Rows by how often they were changed, and how many are still in the old form. */
const state = (name: string) =>
  admin(async (c) => {
    const { rows } = await c.query(
      `SELECT count(*)::int AS rows, count(*) FILTER (WHERE cents IS NULL)::int AS old,
              max(touched)::int AS most, sum(touched)::int AS touched FROM ${name}`,
    )
    return rows[0] as { rows: number; old: number; most: number; touched: number }
  })

async function read<T>(
  fn: (
    tx: Parameters<
      Parameters<
        Awaited<ReturnType<World['h']['workerConnector']['forTarget']>>['session']['readOnly']
      >[0]
    >[0],
  ) => Promise<T>,
): Promise<T> {
  const opened = await w.h.workerConnector.forTarget(t.record, 'observer', 'test')
  try {
    return await opened.session.readOnly(fn)
  } finally {
    await opened.session.close()
  }
}
const events = (migrationId: string) => read((tx) => readMigrationEvents(tx, { migrationId }))
const last = async (migrationId: string) => {
  const all = await events(migrationId)
  return all.at(-1)?.detail['pieces'] as Record<string, unknown> | undefined
}
const inLedger = async (migrationId: string) =>
  (await read((tx) => readLedgerRows(tx))).some((r) => r.migrationId === migrationId)

const SMALL = { sliceMs: 150, largest: 100 }

/** Polls the worker until the run is no longer `running`, or until `until` says so. */
async function toEnd(
  id: string,
  options: DriveOptions = {},
  until: () => Promise<boolean> = async () => false,
): Promise<OperationRecord> {
  const end = Date.now() + 60_000
  for (;;) {
    await w.drive({ polls: 1, ...options })
    const op = await w.operation(id)
    if (op.state !== 'running' && op.state !== 'queued') return op
    if (await until()) return op
    if (Date.now() > end) throw new Error(`still ${op.state}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
const slices = (id: string, set: string) =>
  w.h.serve.query(
    'test.pieces.ask',
    `UPDATE operations.operation_slices SET ${set} WHERE operation_id = $1`,
    [id],
  )

async function start(b: ReturnType<typeof bundle>): Promise<string> {
  return (await w.accept(await w.plan(t, { bundles: [b] }))).operationId
}

async function resumed(migrationId: string, options?: DriveOptions): Promise<OperationRecord> {
  const p = await w.h.serve.transaction('test.pieces.resume', (tx) =>
    planMigrationResume(tx, w.ctx, w.a, t.record.targetId, migrationId, {}),
  )
  return toEnd((await w.accept(p)).operationId, options)
}
async function givenUp(migrationId: string): Promise<OperationRecord> {
  const p = await w.h.serve.transaction('test.pieces.give_up', (tx) =>
    planMigrationGiveUp(tx, w.ctx, w.a, t.record.targetId, migrationId, {}),
  )
  return toEnd((await w.accept(p)).operationId)
}

/** Runs `fault` instead of the n-th statement of a migrator session that `is` it. */
function instead(
  is: (text: string) => boolean,
  n: number,
  fault: (run: () => Promise<unknown>, rollback: () => Promise<unknown>) => Promise<unknown>,
): (c: Connector) => Connector {
  let seen = 0
  return (connector) =>
    new Proxy(connector, {
      get(real, prop) {
        const value = Reflect.get(real, prop, real)
        if (prop !== 'forTarget' || typeof value !== 'function') {
          return typeof value === 'function' ? value.bind(real) : value
        }
        return async (...args: Parameters<Connector['forTarget']>) => {
          const opened = await real.forTarget(...args)
          if (args[1] !== 'migrator') return opened
          const session = new Proxy(opened.session, {
            get(s, p) {
              const v = Reflect.get(s, p, s)
              if ((p !== 'query' && p !== 'affected') || typeof v !== 'function') {
                return typeof v === 'function' ? v.bind(s) : v
              }
              return async (statement: TrustedSql, ...rest: unknown[]) => {
                const run = () =>
                  (v.bind(s) as (...a: unknown[]) => Promise<unknown>)(statement, ...rest)
                if (!is(statement.text) || ++seen !== n) return run()
                return fault(run, () => s.query(sql`ROLLBACK`))
              }
            },
          })
          return { ...opened, session }
        }
      },
    })
}
const lost = () => {
  throw new TargetError('TARGET_UNAVAILABLE', 'connection_lost')
}

describe('a data change in pieces', () => {
  it('changes every row once, over several slices, and is applied only at the end', async () => {
    await table('orders', 3000)
    const b = bundle('orders')
    const id = await start(b)
    const half = await toEnd(id, { pace: SMALL }, async () => (await state('orders')).old < 2000)
    expect(half).toMatchObject({ state: 'running', applyOutcome: 'not_started' })
    expect(await inLedger(idOf(b))).toBe(false)
    const shown = await w.h.worker.query(
      'test.pieces.progress',
      'SELECT progress FROM operations.operation_slices WHERE operation_id = $1',
      [id],
    )
    expect(shown.rows[0]?.json('progress')).toMatchObject({
      pieces: { end: '3000', estimate: 3000, rows: 3000 - (await state('orders')).old },
      pace: { size: expect.any(Number) },
    })
    expect(await toEnd(id, { pace: SMALL })).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    expect(await state('orders')).toEqual({ rows: 3000, old: 0, most: 1, touched: 3000 })
    expect(await inLedger(idOf(b))).toBe(true)
    const log = await events(idOf(b))
    expect(log.at(-1)?.event).toBe('applied')
    expect(new Set(log.slice(0, -1).map((e) => e.event))).toEqual(new Set(['nontx_started']))
    // One event for each piece stays in the target; reading passes over those in between.
    const kept = await admin((c) =>
      c.query('SELECT count(*)::int AS n FROM exponetdb.migration_events WHERE migration_id = $1', [
        idOf(b),
      ]),
    )
    // 1, 2, 4 … 64 rows, then a hundred at a time.
    expect(kept.rows[0].n).toBe(38)
    expect(log).toHaveLength(2)
  })

  it.each([
    ['an empty table', 'nothing', 0, 'bigint'],
    ['keys that are uuids', 'ids', 700, 'uuid'],
  ])('finishes %s', async (_, name, rows, type) => {
    await table(name, rows, '', type)
    const id = await start(bundle(name, fill(name, type)))
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
    expect(await state(name)).toMatchObject({ rows, old: 0 })
  })

  it('goes on beside an application that writes the same rows', async () => {
    await table('busy', 4000)
    const id = await start(bundle('busy'))
    let running = true
    const app = admin(async (c) => {
      for (let i = 0; running; i++) {
        const row = 1 + ((i * 37) % 4000)
        await c.query('BEGIN')
        await c.query(
          'UPDATE busy SET total = total + 1, cents = round((total + 1) * 100) WHERE id = $1',
          [row],
        )
        await c.query('INSERT INTO busy (id, total, cents) VALUES ($1, 1, 100)', [10_000 + i])
        await c.query('COMMIT')
      }
    })
    const op = await toEnd(id, { pace: { sliceMs: 500, largest: 200 } }).finally(() => {
      running = false
    })
    await app
    expect(op).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect((await state('busy')).old).toBe(0)
  })

  it('is not stopped by rows that an application adds in the old form all the time', async () => {
    // Keys at random: every new row can fall into the piece at work.
    await table('old_app', 3000, 'ALTER TABLE old_app ADD COLUMN added boolean;', 'uuid')
    const b = bundle('old_app', fill('old_app', 'uuid'))
    const id = await start(b)
    let running = true
    let added = 0
    const apps = [0, 1, 2].map(() =>
      admin(async (c) => {
        for (; running; added++) {
          await c.query(
            'INSERT INTO old_app (id, total, added) VALUES (gen_random_uuid(), 1, true)',
          )
          // Slower than the run, which would otherwise never come to its end key.
          await new Promise((r) => setTimeout(r, 3))
        }
      }),
    )
    const op = await toEnd(id, { pace: { largest: 100 } }).finally(() => {
      running = false
    })
    await Promise.all(apps)
    // What stands behind a finished bound stays as the application wrote it, and the check finds it.
    expect(op).toMatchObject({ applyOutcome: 'applied', verificationOutcome: 'failed' })
    const left = await admin((c) =>
      c.query(
        `SELECT count(*) FILTER (WHERE added IS NULL AND (cents IS NULL OR touched <> 1))::int AS wrong,
                count(*) FILTER (WHERE added AND cents IS NULL)::int AS stay,
                count(*) FILTER (WHERE added AND cents IS NOT NULL)::int AS met,
                max(touched)::int AS most FROM old_app`,
      ),
    )
    expect(left.rows[0]).toMatchObject({ wrong: 0, most: 1 })
    expect(left.rows[0].stay + left.rows[0].met).toBe(added)
    expect(left.rows[0].met).toBeGreaterThan(0)
  })

  it('takes a piece back and tries it again when an application holds a row that is new', async () => {
    await table('new_held', 1000, '', 'uuid')
    const b = bundle('new_held', fill('new_held', 'uuid'))
    const id = await start(b)
    let free: Promise<unknown> = Promise.resolve()
    const op = await toEnd(id, {
      pace: { largest: 100 },
      // The second execution of the first piece: the new row has the lowest key.
      wrap: instead(
        (text) => /^EXECUTE/.test(text),
        2,
        async (run) => {
          let held = () => {}
          const holds = new Promise<void>((r) => {
            held = r
          })
          free = admin(async (c) => {
            const key = `'00000000-0000-0000-0000-000000000001'`
            await c.query(`INSERT INTO new_held (id, total) VALUES (${key}, 1)`)
            await c.query('BEGIN')
            await c.query(`UPDATE new_held SET total = 2 WHERE id = ${key}`)
            held()
            await new Promise((r) => setTimeout(r, 600))
            await c.query('COMMIT')
          })
          await holds
          return run()
        },
      ),
    })
    await free
    expect(op).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect(await state('new_held')).toMatchObject({ rows: 1001, old: 0 })
  })

  it.each([
    ['always', 'NEW.cents := NULL;', 1],
    [
      'for one row, in a block that catches errors',
      'BEGIN IF OLD.total = 7 THEN NEW.cents := NULL; END IF; PERFORM 1 / 0; EXCEPTION WHEN division_by_zero THEN NEW.cents := CASE WHEN OLD.total = 7 THEN NULL ELSE NEW.cents END; END;',
      2,
    ],
  ])(
    'still finds a trigger that takes the change back beside such an application: %s',
    async (_, undo, n) => {
      const name = `old_undone_${n}`
      await table(
        name,
        700,
        `CREATE FUNCTION ${name}_undo() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${undo} RETURN NEW; END $$;
       CREATE TRIGGER z BEFORE UPDATE ON ${name} FOR EACH ROW EXECUTE FUNCTION ${name}_undo();`,
        'uuid',
      )
      const b = bundle(name, fill(name, 'uuid'))
      const id = await start(b)
      let running = true
      const app = admin(async (c) => {
        while (running)
          await c.query(`INSERT INTO ${name} (id, total) VALUES (gen_random_uuid(), 1)`)
      })
      const op = await toEnd(id, { pace: { largest: 100 } }).finally(() => {
        running = false
      })
      await app
      expect(['not_applied', 'partially_applied']).toContain(op.applyOutcome)
      expect((await readProgress(w.h.worker, id))[0]).toMatchObject({
        gate: { pieces: 'changed_again' },
      })
      if (op.applyOutcome !== 'not_applied') {
        expect(await givenUp(idOf(b))).toMatchObject({ state: 'succeeded' })
      }
    },
  )
})

describe('a run that is cut off', () => {
  it.each([
    ['the connection breaks inside a piece', 'cut_in', /^EXECUTE/, 'before', 5],
    ['the reply to COMMIT is lost and it took effect', 'cut_after', /^COMMIT$/, 'after', 4],
    ['COMMIT never arrives', 'cut_before', /^COMMIT$/, 'before', 4],
  ])('%s: a person continues from the last bound', async (_, name, is, when, n) => {
    await table(name, 1000)
    const b = bundle(name)
    const id = await start(b)
    const op = await toEnd(id, {
      pace: SMALL,
      wrap: instead(
        (text) => is.test(text),
        n,
        async (run, rollback) => {
          await (when === 'after' ? run() : rollback())
          return lost()
        },
      ),
    })
    expect(op).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    // What the target says and what is in the table are the same.
    const at = await last(idOf(b))
    expect((await state(name)).touched).toBe(at?.['rows'])
    expect(at?.['rows']).toBeGreaterThan(0)
    expect(await resumed(idOf(b))).toMatchObject({ state: 'succeeded' })
    expect(await state(name)).toEqual({ rows: 1000, old: 0, most: 1, touched: 1000 })
  })

  it('ends a slice when the worker stops, and another worker goes on', async () => {
    await table('restart', 1000)
    const id = await start(bundle('restart'))
    await w.drive({ polls: 1, pace: { largest: 100 }, stopping: () => true })
    expect(await w.operation(id)).toMatchObject({ state: 'running' })
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
    expect(await state('restart')).toMatchObject({ old: 0, most: 1 })
  })
})

describe('a piece that fails', () => {
  it('ends the run at the last bound; it is resumed after the cause is gone', async () => {
    await table(
      'fails',
      1000,
      'ALTER TABLE fails ADD CONSTRAINT small CHECK (id <> 555 OR cents IS NULL) NOT VALID;',
    )
    const b = bundle('fails')
    const id = await start(b)
    const op = await toEnd(id, { pace: SMALL })
    expect(op).toMatchObject({ applyOutcome: 'partially_applied' })
    expect((await readProgress(w.h.worker, id))[0]).toMatchObject({
      applyOutcome: 'partially_applied',
      errorCode: 'MIGRATION_EXECUTION_FAILED',
      sqlstate: '23514',
    })
    expect(await last(idOf(b))).toMatchObject({ last: '527', rows: 527, stop: 'failed' })
    expect((await state('fails')).touched).toBe(527)
    // The same again: it stops at the same place, and says so.
    expect(await resumed(idOf(b))).toMatchObject({ applyOutcome: 'partially_applied' })
    // Given up, and planned anew once the row fits: finished rows are passed over.
    expect(await givenUp(idOf(b))).toMatchObject({ state: 'succeeded' })
    await admin((c) => c.query('UPDATE fails SET total = NULL WHERE id = 555'))
    const again = await toEnd(await start(bundle('fails')))
    expect(again).toMatchObject({ state: 'succeeded' })
    expect(await state('fails')).toMatchObject({ old: 1, most: 1 })
  })

  it.each([
    [
      'a deferred trigger',
      'deferred',
      `CREATE FUNCTION no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
       CREATE CONSTRAINT TRIGGER z AFTER UPDATE ON deferred DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION no();`,
      { sqlstate: 'P0001' },
    ],
    [
      'a trigger that takes the change back',
      'undone',
      `CREATE FUNCTION undo() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.cents := NULL; RETURN NEW; END $$;
       CREATE TRIGGER z BEFORE UPDATE ON undone FOR EACH ROW EXECUTE FUNCTION undo();`,
      { gate: { pieces: 'changed_again' } },
    ],
    [
      'a row with the smallest key',
      'smallest',
      'INSERT INTO smallest VALUES (-9223372036854775808, 1);',
      { gate: { pieces: 'smallest_key' } },
    ],
  ])('%s: nothing is applied, and nothing blocks', async (_, name, extra, why) => {
    await table(name, 300, extra)
    const b = bundle(name)
    const id = await start(b)
    expect(await toEnd(id)).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect((await readProgress(w.h.worker, id))[0]).toMatchObject(why)
    expect((await state(name)).touched).toBe(0)
    const log = await events(idOf(b))
    expect(log.at(-1)?.event ?? 'ledger_reconciled').toBe('ledger_reconciled')
  })
})

describe('between two slices', () => {
  const begun = async (name: string) => {
    await table(name, 1000)
    const b = bundle(name)
    const id = await start(b)
    await toEnd(id, { pace: SMALL }, async () => (await state(name)).old < 1000)
    expect(await w.operation(id)).toMatchObject({ state: 'running' })
    return { id, migrationId: idOf(b), done: (await state(name)).touched }
  }

  it('waits while it is paused, and goes on', async () => {
    const { id, done } = await begun('paused')
    await slices(
      id,
      `paused_at = clock_timestamp(), paused_by = '${w.a.identityId}', pause_reason = 'person'`,
    )
    await new Promise((r) => setTimeout(r, 300))
    await w.drive({ polls: 3 })
    expect((await state('paused')).touched).toBe(done)
    await slices(id, 'paused_at = NULL, paused_by = NULL, pause_reason = NULL')
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
  })

  it.each([
    [
      'is stopped by a person',
      'stopped',
      `stop_requested_at = clock_timestamp(), stop_requested_by = $id`,
    ],
    [
      'was paused for longer than a day',
      'paused_too_long',
      `paused_at = clock_timestamp() - interval '25 hours', paused_by = $id, pause_reason = 'person'`,
    ],
  ])('%s: partially applied, and a resume completes it', async (_, stop, set) => {
    const name = `t_${stop}`
    const { id, migrationId, done } = await begun(name)
    await slices(id, set.replace('$id', `'${w.a.identityId}'`))
    expect(await toEnd(id)).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await last(migrationId)).toMatchObject({ stop, rows: done })
    expect(await resumed(migrationId)).toMatchObject({ state: 'succeeded' })
    expect(await state(name)).toMatchObject({ old: 0, most: 1 })
  })

  it('ends when the schema was changed outside', async () => {
    const { id, migrationId } = await begun('changed')
    await admin((c) => c.query('ALTER TABLE changed ADD COLUMN more int'))
    expect(await toEnd(id)).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await last(migrationId)).toMatchObject({ stop: 'PLAN_STALE' })
    expect((await readProgress(w.h.worker, id))[0]).toMatchObject({ errorCode: 'PLAN_STALE' })
    await givenUp(migrationId)
  })

  it('asks a person when the target was set back to an earlier point', async () => {
    const { id, migrationId, done } = await begun('set_back')
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `DELETE FROM exponetdb.migration_events WHERE event_seq = (SELECT max(event_seq) FROM exponetdb.migration_events)`,
      )
    })
    expect(await toEnd(id)).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    expect((await state('set_back')).touched).toBe(done)
    expect(await resumed(migrationId)).toMatchObject({ state: 'succeeded' })
  })

  it('tries again while another session holds the lock of the target, or it does not answer', async () => {
    const { id } = await begun('away')
    let refused = 0
    await toEnd(
      id,
      {
        wrap: (real) =>
          new Proxy(real, {
            get(c, p) {
              const v = Reflect.get(c, p, c)
              if (p !== 'forTarget') return typeof v === 'function' ? v.bind(c) : v
              return () => {
                refused += 1
                return lost()
              }
            },
          }),
      },
      async () => refused > 0,
    )
    expect(await w.operation(id)).toMatchObject({ state: 'running' })
    const holder = await superuserClient(pg, t.database)
    const now = () =>
      w.h.worker.query(
        'test.pieces.due',
        `UPDATE operations.operation_slices SET next_at = clock_timestamp()
          WHERE operation_id = $1 RETURNING progress`,
        [id],
      )
    await now()
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
    await holder.end()
  })
})

describe('a run that cannot go on where it is', () => {
  const failingForSixMinutes = (id: string) =>
    w.h.worker.query(
      'test.pieces.failing',
      `UPDATE operations.operation_slices SET progress = jsonb_set(progress, '{endFails,ms}', '360000')
        WHERE operation_id = $1`,
      [id],
    )
  const begun = async (name: string, rows = 1000) => {
    await table(name, rows)
    const b = bundle(name)
    const id = await start(b)
    await toEnd(id, { pace: SMALL }, async () => (await state(name)).old < rows)
    return { id, migrationId: idOf(b) }
  }
  const stopped = (ago: string) =>
    `stop_requested_at = clock_timestamp() - interval '${ago}', stop_requested_by = '${w.a.identityId}'`
  const due = (id: string) =>
    w.h.worker.query(
      'test.pieces.due',
      'UPDATE operations.operation_slices SET next_at = clock_timestamp() WHERE operation_id = $1',
      [id],
    )
  const shown = async (id: string) => {
    const { rows } = await w.h.worker.query(
      'test.pieces.pace',
      `SELECT progress -> 'pace' AS pace FROM operations.operation_slices WHERE operation_id = $1`,
      [id],
    )
    return rows[0]?.json('pace') as { holds: string[]; idleMs: number }
  }

  it('waits for a suspended target; a stop that cannot reach it is not tried for ever', async () => {
    const { id, migrationId } = await begun('suspended')
    const suspend = (state: string, reason: string | null) =>
      w.h.db.asSuperuser(async (c) => {
        // Past the guard that ties the state to its own operation.
        await c.query('SET session_replication_role = replica')
        await c.query(
          'UPDATE registry.targets SET state = $2, state_reason = $3 WHERE target_id = $1',
          [t.record.targetId, state, reason],
        )
      })
    await suspend('suspended', 'administrator')
    try {
      await w.drive({ polls: 1 })
      expect((await shown(id)).holds).toEqual(['target_suspended'])
      // What failed before this stop was asked for does not count.
      await slices(id, stopped('10 minutes'))
      await due(id)
      await w.drive({ polls: 1 })
      await failingForSixMinutes(id)
      await slices(id, stopped('0 seconds'))
      await due(id)
      await w.drive({ polls: 1 })
      expect(await w.operation(id)).toMatchObject({ state: 'running' })
      // Asked for long ago, but this is the first try to carry it out.
      await slices(id, stopped('6 minutes'))
      await due(id)
      await w.drive({ polls: 1 })
      expect(await w.operation(id)).toMatchObject({ state: 'running' })
      await failingForSixMinutes(id)
      await due(id)
      await w.drive({ polls: 1 })
      expect(await w.operation(id)).toMatchObject({
        state: 'needs_attention',
        applyOutcome: 'unknown',
      })
    } finally {
      await suspend('active', null)
    }
    expect(await resumed(migrationId)).toMatchObject({ state: 'succeeded' })
    expect(await state('suspended')).toMatchObject({ old: 0, most: 1 })
  })

  it.each([
    ['was stopped', () => stopped('10 minutes'), 'stopped'],
    [
      'was paused for too long',
      () => "paused_at = clock_timestamp() - interval '25 hours', pause_reason = 'no_progress'",
      'paused_too_long',
    ],
  ])(
    'ends a run that %s once the lock of its target is free, not as unknown',
    async (_, asked, stop) => {
      const { id, migrationId } = await begun(`held_${stop}`)
      const holder = await w.h.workerConnector.forTarget(t.record, 'migrator', 'test')
      const release = await takeTargetLock(holder.session, t.record.targetId, 'schema')
      await slices(id, asked())
      await due(id)
      await w.drive({ polls: 1 })
      expect(await w.operation(id)).toMatchObject({ state: 'running' })
      await release()
      await holder.session.close()
      await due(id)
      await w.drive({ polls: 1 })
      expect(await w.operation(id)).toMatchObject({ applyOutcome: 'partially_applied' })
      expect(await resumed(migrationId)).toMatchObject({ state: 'succeeded' })
    },
  )

  it('tries again while the registry has no way to its target', async () => {
    const { id } = await begun('unregistered')
    await w.drive({
      polls: 1,
      wrap: (real) =>
        new Proxy(real, {
          get: (c, prop) =>
            prop === 'forTarget'
              ? async () => {
                  throw new RegistryError('REGISTRY_CONFLICT', { reason: 'no_active_endpoint' })
                }
              : Reflect.get(c, prop, c),
        }),
    })
    expect((await shown(id)).holds).toEqual(['target_unavailable'])
    await due(id)
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
  })

  it('ends at the largest number of pieces, and a resume goes on', async () => {
    const { id, migrationId } = await begun('many')
    // Past the guard that keeps the log append-only: 20,000 real pieces would take minutes.
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE exponetdb.migration_events SET detail = jsonb_set(detail, '{pieces,count}', '19997')
          WHERE event_seq = (SELECT max(event_seq) FROM exponetdb.migration_events WHERE migration_id = $1)`,
        [migrationId],
      )
    })
    expect(await toEnd(id)).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await resumed(migrationId)).toMatchObject({ state: 'succeeded' })
    expect(await state('many')).toMatchObject({ old: 0, most: 1 })
  })

  it('gives the worker back soon while another session holds the lock of the target', async () => {
    const { id } = await begun('locked')
    const holder = await w.h.workerConnector.forTarget(t.record, 'migrator', 'test')
    const release = await takeTargetLock(holder.session, t.record.targetId, 'schema')
    const began = performance.now()
    await w.drive({ polls: 1 })
    expect(performance.now() - began).toBeLessThan(10_000)
    const { holds, idleMs } = await shown(id)
    expect(holds).toEqual(['schema_locked'])
    expect(idleMs).toBeGreaterThan(30_000)
    await release()
    await holder.session.close()
    await due(id)
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
  })

  it('does not record as its own what somebody else changed in the schema meanwhile', async () => {
    await table('meanwhile', 300)
    const b = bundle('meanwhile')
    const op = await toEnd(await start(b), {
      wrap: instead(
        (text) => /^EXECUTE/.test(text),
        3,
        async (run) => {
          await admin((c) => c.query('CREATE TABLE made_by_somebody (id int)'))
          return run()
        },
      ),
    })
    expect(op).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await last(idOf(b))).toMatchObject({ stop: 'PLAN_STALE', rows: 300 })
    expect(await inLedger(idOf(b))).toBe(false)
    // Planned again with the schema as it is now, only the end is missing.
    expect(await resumed(idOf(b))).toMatchObject({ state: 'succeeded' })
    expect(await state('meanwhile')).toMatchObject({ old: 0, most: 1 })
  })

  it('is stopped before its first piece: nothing ran, and that is what it says', async () => {
    await table('never', 300)
    const b = bundle('never')
    const id = await start(b)
    await w.drive({ polls: 1, stopping: () => true })
    expect(await w.operation(id)).toMatchObject({ state: 'running' })
    await slices(id, stopped('0 seconds'))
    expect(await toEnd(id)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    const { rows } = await w.h.worker.query(
      'test.pieces.end',
      `SELECT to_state, detail FROM operations.operation_events
        WHERE operation_id = $1 AND to_state IS NOT NULL ORDER BY event_id DESC LIMIT 2`,
      [id],
    )
    // It went there straight, not by way of an unknown outcome.
    expect(rows.map((r) => r.text('to_state'))).toEqual(['failed', 'running'])
    expect(JSON.stringify(rows[0]?.json('detail'))).toContain('OPERATION_CANCELLED')
    expect((await events(idOf(b))).at(-1)?.event).toBe('ledger_reconciled')
    expect(await toEnd(await start(bundle('never')))).toMatchObject({ state: 'succeeded' })
  })

  it('changes rows that take long, a few at a time', async () => {
    await table(
      'slow',
      60,
      `CREATE FUNCTION slow_row() RETURNS trigger LANGUAGE plpgsql AS
         $$ DECLARE t timestamptz := clock_timestamp() + interval '120 ms';
            BEGIN WHILE clock_timestamp() < t LOOP END LOOP; RETURN NEW; END $$;
       CREATE TRIGGER b_slow BEFORE UPDATE ON slow FOR EACH ROW EXECUTE FUNCTION slow_row();`,
    )
    expect(await toEnd(await start(bundle('slow')))).toMatchObject({ state: 'succeeded' })
    expect(await state('slow')).toMatchObject({ old: 0, most: 1 })
  }, 90_000)
})

describe('the brake on a real database', () => {
  const holding = async (id: string) => {
    const { rows } = await w.h.worker.query(
      'test.pieces.holds',
      `SELECT progress -> 'pace' -> 'holds' AS holds, paused_at IS NOT NULL AS paused, pause_reason
         FROM operations.operation_slices WHERE operation_id = $1`,
      [id],
    )
    return {
      holds: rows[0]?.json('holds'),
      paused: rows[0]?.bool('paused'),
      reason: rows[0]?.textOrNull('pause_reason'),
    }
  }

  it('waits while a session of the application waits for a lock, then goes on', async () => {
    await table('braked', 1000)
    await admin((c) => c.query('CREATE TABLE elsewhere (id int)'))
    const id = await start(bundle('braked'))
    const [holder, waiter] = [
      await superuserClient(pg, t.database),
      await superuserClient(pg, t.database),
    ]
    await holder.query('BEGIN; LOCK TABLE elsewhere')
    const waits = waiter.query('SELECT 1 FROM elsewhere')
    await new Promise((r) => setTimeout(r, 1200))
    await w.drive({ polls: 1 })
    expect(await w.operation(id)).toMatchObject({ state: 'running' })
    expect(await holding(id)).toMatchObject({ holds: ['sessions_waiting'], paused: false })
    expect((await state('braked')).touched).toBe(0)
    await holder.query('ROLLBACK')
    await waits
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
    await holder.end()
    await waiter.end()
  })

  it('asks again for locks that were refused, and pauses itself when nothing goes through', async () => {
    await table('refused', 1000)
    const id = await start(bundle('refused'))
    await toEnd(id, { pace: SMALL }, async () => (await state('refused')).touched > 0)
    const { touched } = await state('refused')
    const holder = await superuserClient(pg, t.database)
    // The application holds the next rows and does not let go.
    await holder.query(`BEGIN; SELECT 1 FROM refused WHERE cents IS NULL FOR UPDATE`)
    await w.drive({ polls: 1 })
    expect(await holding(id)).toMatchObject({ holds: ['locks_refused'], paused: false })
    expect((await state('refused')).touched).toBe(touched)
    await w.h.worker.query(
      'test.pieces.idle',
      `UPDATE operations.operation_slices
          SET next_at = clock_timestamp(), progress = jsonb_set(progress, '{pace,idleMs}', '1799999')
        WHERE operation_id = $1`,
      [id],
    )
    await w.drive({ polls: 1 })
    expect(await holding(id)).toMatchObject({ paused: true, reason: 'no_progress' })
    await holder.query('ROLLBACK')
    await holder.end()
    await slices(id, 'paused_at = NULL, paused_by = NULL, pause_reason = NULL')
    expect(await toEnd(id)).toMatchObject({ state: 'succeeded' })
    expect(await state('refused')).toMatchObject({ old: 0, most: 1 })
  })
})

describe('a connection that breaks at any moment', () => {
  // Every statement of a run of three pieces in turn, once before it runs and once after.
  it.each([
    ['before', 0],
    ['before', 1],
    ['after', 0],
    ['after', 1],
  ])(
    '%s a statement (%i): what the target says is what is in the table',
    async (when, half) => {
      const name = `any_${when}_${half}`
      await table(name, 0)
      for (let n = 1 + 3 * half; ; n += 6) {
        await admin((c) =>
          c.query(
            `TRUNCATE ${name}; INSERT INTO ${name} SELECT g, g / 100.0 FROM generate_series(1, 60) g`,
          ),
        )
        const b = bundle(name)
        const id = await start(b)
        let broke = false
        const op = await toEnd(id, {
          pace: { largest: 20 },
          wrap: instead(
            () => true,
            n,
            async (run, rollback) => {
              broke = true
              await (when === 'after' ? run() : undefined)
              await rollback().catch(() => undefined)
              return lost()
            },
          ),
        })
        const told = Number((await last(idOf(b)))?.['rows'] ?? 0)
        const { touched } = await state(name)
        if (op.state === 'succeeded') expect(touched).toBe(60)
        else expect(`${n}: ${touched}`).toBe(`${n}: ${told}`)
        if (op.applyOutcome === 'unknown' || op.applyOutcome === 'partially_applied') {
          expect(await resumed(idOf(b))).toMatchObject({ state: 'succeeded' })
          expect(await state(name)).toEqual({ rows: 60, old: 0, most: 1, touched: 60 })
        }
        if (!broke) break
      }
    },
    110_000,
  )
})
