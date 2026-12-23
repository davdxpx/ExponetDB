import { newId } from '@exponetdb/kernel'
import { serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  discardBundle,
  ingestBundles,
  migrationNumbers,
  releaseNumber,
  reserveNumber,
} from '../src/index.ts'
import { DEFAULTS, migrationWorld, type World } from './world.ts'

/**
 * Migration numbers of a project (migration-bundles.md "Migration numbers") on the Control Store:
 * each number is given out once, also to callers that ask at the same moment and to one that asks
 * again after a lost answer; a number whose bundle never came shows as a gap.
 */
let w: World
let projects: string[] = []

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_numbers', serverFor(17))
  // Projects of their own: a counter starts once.
  const { projectId } = (await w.registerTarget('numbers', 'nonprod')).record
  projects = Array.from({ length: 7 }, () => newId('prj', Date.now()))
  for (const [i, id] of projects.entries()) {
    await w.h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO registry.projects (project_id, product_id, slug, display_name, managed_scope, created_by_operation_id)
       SELECT $1, product_id, $2, $2, managed_scope, created_by_operation_id
         FROM registry.projects WHERE project_id = $3`,
        [id, `numbers-${i}`, projectId],
      ),
    )
  }
}, 240_000)

afterAll(async () => {
  await w?.close()
})

const reserve = (
  projectId: string,
  name: string,
  more: { migrationId?: string; after?: number; note?: string } = {},
) =>
  w.h.serve.transaction('test.numbers.reserve', (tx) =>
    reserveNumber(tx, {
      projectId,
      name,
      migrationId: more.migrationId,
      newMigrationId: () => w.ulid(),
      after: more.after,
      note: more.note ?? null,
      identityId: w.a.identityId,
    }),
  )
const release = (projectId: string, number: number) =>
  w.h.serve.transaction('test.numbers.release', (tx) =>
    releaseNumber(tx, { projectId, number, identityId: w.a.identityId }),
  )
const list = async (projectId: string, open = false) =>
  (await migrationNumbers(w.h.serve, projectId, { limit: 100, open })).items
const store = (projectId: string, id: string, name: string) =>
  w.h.serve.transaction('test.numbers.ingest', (tx) =>
    ingestBundles(tx, {
      projectId,
      defaults: DEFAULTS,
      identityId: w.a.identityId,
      bundles: [w.bundle({ id, name, up: 'SELECT 1;\n', verify: 'SELECT true AS ok;\n' })],
    }),
  )
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as { code: string; details?: Record<string, unknown> },
  )

describe('migration numbers', () => {
  it('starts where the project stands and counts up', async () => {
    const p = projects[0] as string
    expect(await refusal(reserve(p, 'first'))).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { errors: [{ code: 'after_required' }] },
    })
    const a = await reserve(p, 'first', { after: 640, note: 'feat/first' })
    expect(a).toMatchObject({
      status: 'reserved',
      reservation: { number: 641, state: 'reserved', note: 'feat/first', skippedBefore: 0 },
      open: [],
    })
    const b = await reserve(p, 'second')
    expect(b.reservation.number).toBe(642)
    expect(b.open.map((r) => r.number)).toEqual([641])
    // Something outside took 643 to 650; the numbers nobody reserved here are shown.
    expect((await reserve(p, 'third', { after: 650 })).reservation).toMatchObject({
      number: 651,
      skippedBefore: 8,
    })
    // An `after` below the highest number gives no number twice.
    expect((await reserve(p, 'fourth', { after: 10 })).reservation.number).toBe(652)
    expect(await refusal(reserve(p, 'fifth', { after: 6500 }))).toMatchObject({
      details: { errors: [{ code: 'after_too_high' }] },
    })
  })

  it('gives callers that ask at the same moment different numbers', async () => {
    const p = projects[1] as string
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => reserve(p, `parallel-${i}`, { after: 100 })),
    )
    expect(all.map((r) => r.reservation.number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => 101 + i),
    )
    expect(new Set(all.map((r) => r.reservation.migrationId)).size).toBe(20)
  })

  it('answers a repeated request with the same number, also when both run at once', async () => {
    const p = projects[2] as string
    const migrationId = w.ulid()
    const both = await Promise.all([
      reserve(p, 'retried', { migrationId, after: 0 }),
      reserve(p, 'retried', { migrationId, after: 0 }),
    ])
    expect(both.map((r) => r.reservation.number)).toEqual([1, 1])
    expect(both.map((r) => r.status).sort()).toEqual(['reserved', 'unchanged'])
    expect(await list(p)).toHaveLength(1)
    // Another change must not take the id, nor one without an id the name.
    expect(await refusal(reserve(p, 'other', { migrationId }))).toMatchObject({
      code: 'MIGRATION_NUMBER_CONFLICT',
      details: { reason: 'id_reserved', number: 1, name: 'retried' },
    })
    expect(await refusal(reserve(p, 'retried'))).toMatchObject({
      code: 'MIGRATION_NUMBER_CONFLICT',
      details: { reason: 'name_reserved', number: 1, migrationId },
    })
  })

  it('shows a number without a bundle as a gap once a later one has a bundle', async () => {
    const p = projects[3] as string
    const left = await reserve(p, 'left', { after: 0 })
    const done = await reserve(p, 'done')
    const next = await reserve(p, 'next')
    expect((await list(p)).some((r) => r.overtaken)).toBe(false)
    await store(p, done.reservation.migrationId, 'done')
    expect((await list(p)).map((r) => [r.number, r.state, r.overtaken])).toEqual([
      [next.reservation.number, 'reserved', false],
      [done.reservation.number, 'stored', false],
      [left.reservation.number, 'reserved', true],
    ])
    expect((await list(p, true)).map((r) => [r.number, r.overtaken])).toEqual([
      [next.reservation.number, false],
      [left.reservation.number, true],
    ])
    // Its bundle exists: only discarding the bundle gives the migration up.
    expect(await refusal(release(p, done.reservation.number))).toMatchObject({
      details: { reason: 'bundle_stored' },
    })
    await w.h.serve.transaction('test.numbers.discard', (tx) =>
      discardBundle(tx, {
        projectId: p,
        migrationId: done.reservation.migrationId,
        identityId: w.a.identityId,
        reason: null,
      }),
    )
    // A migration that will never be applied overtakes nothing, and its number is given up.
    const after = [
      ['reserved', false],
      ['discarded', false],
      ['reserved', false],
    ]
    expect((await list(p)).map((r) => [r.state, r.overtaken])).toEqual(after)
    // The id of a discarded bundle takes no new number.
    const dead = w.ulid()
    await store(p, dead, 'dead')
    await w.h.serve.transaction('test.numbers.discard', (tx) =>
      discardBundle(tx, {
        projectId: p,
        migrationId: dead,
        identityId: w.a.identityId,
        reason: null,
      }),
    )
    expect(await refusal(reserve(p, 'dead', { migrationId: dead }))).toMatchObject({
      details: { errors: [{ path: '/migrationId', code: 'discarded' }] },
    })
    expect(await list(p)).toHaveLength(3)
    expect((await release(p, 2)).status).toBe('unchanged')
    // The revision purge deletes old revisions; the discard stays.
    await w.h.db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query('DELETE FROM migrations.bundle_revisions WHERE project_id = $1', [p])
    })
    expect((await list(p)).map((r) => [r.state, r.overtaken])).toEqual(after)
  })

  it('never gives a released number out again', async () => {
    const p = projects[4] as string
    const migrationId = w.ulid()
    const { number } = (await reserve(p, 'dropped', { migrationId, after: 6 })).reservation
    expect(await release(p, number)).toMatchObject({
      status: 'released',
      reservation: { state: 'released' },
    })
    expect((await release(p, number)).status).toBe('unchanged')
    expect(await refusal(reserve(p, 'dropped', { migrationId }))).toMatchObject({
      details: { reason: 'released', number },
    })
    // The name is free again; the number is not.
    expect((await reserve(p, 'dropped')).reservation.number).toBe(number + 1)
    expect(await refusal(release(p, 999))).toMatchObject({ code: 'NOT_FOUND' })
  })

  it('follows the bundle when it comes after the release', async () => {
    const p = projects[5] as string
    const { number, migrationId } = (await reserve(p, 'late', { after: 0 })).reservation
    await release(p, number)
    await store(p, migrationId, 'late')
    expect((await list(p))[0]).toMatchObject({ number, state: 'stored' })
    expect(await refusal(release(p, number))).toMatchObject({
      details: { reason: 'bundle_stored' },
    })
  })

  it('refuses another name than the stored bundle of the id has', async () => {
    const p = projects[5] as string
    const migrationId = w.ulid()
    await store(p, migrationId, 'real-name')
    expect(await refusal(reserve(p, 'typo', { migrationId }))).toMatchObject({
      details: { errors: [{ path: '/migrationId', code: 'name_differs' }] },
    })
    expect((await reserve(p, 'real-name', { migrationId })).reservation.state).toBe('stored')
  })

  it('keeps the projects apart and its records append-only', async () => {
    const p = projects[6] as string
    expect((await reserve(p, 'first', { after: 0 })).reservation.number).toBe(1)
    await expect(
      w.h.serve.query(
        'test.numbers.update',
        'UPDATE migrations.number_reservations SET number = 9',
      ),
    ).rejects.toThrow()
    await expect(
      w.h.serve.query('test.numbers.delete', 'DELETE FROM migrations.number_releases'),
    ).rejects.toThrow()
  })

  it('stops at 200 open numbers', async () => {
    const p = projects[6] as string
    for (let i = 0; i < 199; i += 1) await reserve(p, `many-${i}`)
    expect(await refusal(reserve(p, 'one-more'))).toMatchObject({
      details: { errors: [{ code: 'too_many_open' }] },
    })
    await release(p, 1)
    expect((await reserve(p, 'one-more')).reservation.number).toBe(201)
  })
})
