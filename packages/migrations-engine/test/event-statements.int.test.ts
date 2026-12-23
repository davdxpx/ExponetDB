import { readMigrationEvents } from '@exponetdb/postgres'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationDetail, planMigrationResume, readProgress } from '../src/index.ts'
import { migrationWorld, OWNER, type Target, type World } from './world.ts'

/** Which statement the event list of one migration names, on a real server. */
const pg = serverFor(17)
let w: World
let t: Target

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_events', pg)
  t = await w.registerTarget('events', 'nonprod')
}, 240_000)

afterAll(async () => {
  await w?.close()
})

async function asSuperuser(...statements: string[]) {
  const c = await superuserClient(pg, t.database)
  try {
    for (const s of statements) await c.query(s)
  } finally {
    await c.end()
  }
}

/** Runs `fn` while another session's open transaction has read the table. */
async function whileRead<T>(fn: () => Promise<T>): Promise<T> {
  const holder = await superuserClient(pg, t.database)
  try {
    await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    await holder.query('SELECT count(*) FROM public.things')
    return await fn()
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined)
    await holder.end()
  }
}

async function eventsOf(migrationId: string) {
  const detail = await migrationDetail(
    { store: w.h.worker, connector: w.h.workerConnector, installationId: w.h.db.installationId },
    t.record,
    migrationId,
  )
  return detail.events.map((e) => [e.event, e.statementIndex])
}

/** What the target's log itself holds: a resume continues from it, so it stays as it is. */
async function storedIndexes(migrationId: string) {
  const opened = await w.h.workerConnector.forTarget(t.record, 'observer', 'test/events')
  try {
    const events = await opened.session.readOnly((tx) => readMigrationEvents(tx, { migrationId }))
    return events.filter((e) => e.event === 'nontx_failed').map((e) => e.detail['statementIndex'])
  } finally {
    await opened.session.close()
  }
}

describe('the statement an event names', () => {
  it('is the one that failed, and none when an index could not be removed before a resume', async () => {
    await asSuperuser(
      'CREATE TABLE public.things (id int)',
      `ALTER TABLE public.things OWNER TO ${OWNER}`,
    )
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'index',
          up: 'CREATE TABLE public.side (id int);\nCREATE INDEX CONCURRENTLY things_id ON public.things (id);\n',
          transactional: false,
        }),
      ],
    })
    await whileRead(() => w.apply(plan))
    const failed = [
      ['nontx_started', null],
      ['nontx_statement_done', 0],
      ['nontx_failed', 1],
    ]
    expect(await eventsOf(id)).toEqual(failed)

    const resume = await w.h.serve.transaction('test.resume.plan', (tx) =>
      planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, { cleanup: true }),
    )
    const op = await whileRead(() => w.apply(resume))
    expect((await readProgress(w.h.worker, op.operationId))[0]).toMatchObject({
      gate: { cleanup: 'drop_invalid_index' },
    })
    expect(await eventsOf(id)).toEqual([...failed, ['nontx_failed', null]])
    expect(await storedIndexes(id)).toEqual([1, 1])
  })

  it('is none when the check after the last statement fails', async () => {
    const other = await w.registerTarget('events-check', 'nonprod')
    t = other
    await asSuperuser(
      'CREATE TABLE public.things (id int, other text)',
      `ALTER TABLE public.things OWNER TO ${OWNER}`,
    )
    const id = w.ulid()
    await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id,
            name: 'things',
            up: 'CREATE TABLE IF NOT EXISTS public.things (id int, name text);\nCREATE INDEX CONCURRENTLY things_id ON public.things (id);\n',
            transactional: false,
          }),
        ],
      }),
    )
    expect(await eventsOf(id)).toEqual([
      ['nontx_started', null],
      ['nontx_statement_done', 0],
      ['nontx_statement_done', 1],
      ['nontx_failed', null],
    ])
    expect(await storedIndexes(id)).toEqual([2])
  })
})
