import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ControlStore } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { systemClock } from '@exponetdb/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AcceptedGap,
  appendAuditEvent,
  type CheckpointArchive,
  type CheckpointDocument,
  CheckpointExportError,
  checkpointExportState,
  checkpointKey,
  createCheckpoint,
  exportPendingCheckpoints,
  exportSinks,
  fileCheckpointExporter,
  s3CheckpointExporter,
  signS3Request,
  verifyAgainstArchive,
  verifyAuditChain,
} from '../src/index.ts'
import { input } from './support.ts'

/**
 * The chain against its checkpoint copies outside the database (audit.md §4.5), on real
 * PostgreSQL. Each tampering is done by a superuser and leaves a database that is consistent in
 * itself: `verifyAuditChain` passes, only the copies tell.
 */
let db: MigratedTestDatabase
let worker: ControlStore
let dir = ''
let archive: CheckpointArchive

const append = (reason = 'noted') =>
  worker.transaction('test.audit.append', (tx) =>
    appendAuditEvent(tx, input({ reason }), { clock: systemClock }),
  )
/** One event, its checkpoint and the copy of it; returns the sequence. */
async function anchored(to: CheckpointArchive = archive): Promise<number> {
  await append()
  const checkpoint = await createCheckpoint(worker, 'scheduled')
  expect(await exportPendingCheckpoints(worker, db.installationId, to)).toMatchObject({
    failed: undefined,
  })
  return checkpoint?.seq ?? 0
}
const compare = (
  options: { newest?: number; acceptedGaps?: AcceptedGap[] } = {},
  to: CheckpointArchive = archive,
) => verifyAgainstArchive(worker, db.installationId, to, options)

const asIntruder = (statements: string) =>
  db.asSuperuser(async (c) => {
    await c.query(`BEGIN; SET LOCAL session_replication_role = 'replica'; ${statements}; COMMIT`)
  })

/** Rewrites the events from `seq` on, with every hash, checkpoint and link made to fit. */
const REWRITE = (seq: number) => `
  DO $rewrite$
  DECLARE r record; prev text; h text;
  BEGIN
    FOR r IN SELECT * FROM audit.audit_events WHERE seq >= ${seq} ORDER BY seq LOOP
      prev := coalesce(prev, r.prev_hash);
      h := audit.ac1(prev, replace(r.event, '"noted"', '"altered"'));
      UPDATE audit.audit_events SET event = replace(r.event, '"noted"', '"altered"'),
             prev_hash = prev, hash = h WHERE seq = r.seq;
      UPDATE audit.audit_chain_checkpoints SET hash = h WHERE seq = r.seq;
      prev := h;
    END LOOP;
  END $rewrite$`
const TRUNCATE_AFTER = (seq: number) => `
  DELETE FROM audit.checkpoint_exports WHERE checkpoint_seq > ${seq};
  DELETE FROM audit.audit_chain_checkpoints WHERE seq > ${seq};
  DELETE FROM audit.audit_events WHERE seq > ${seq}`

beforeEach(async () => {
  db = await migratedTestDatabase('exdb_it_audit_archive')
  worker = db.store('exdb_worker')
  dir = await mkdtemp(join(tmpdir(), 'exdb-archive-'))
  archive = fileCheckpointExporter(dir)
})

afterEach(async () => {
  await db?.drop()
  await rm(dir, { recursive: true, force: true })
})

describe('the chain against its checkpoint copies', () => {
  it('passes for an untouched chain, and before the first copy', async () => {
    expect(await compare()).toEqual({
      ok: true,
      copies: 0,
      compared: 0,
      inAcceptedGap: 0,
      beforeRetention: 0,
    })
    for (let i = 0; i < 3; i++) await anchored()
    await append()
    expect(await compare()).toMatchObject({ ok: true, copies: 3, compared: 3 })
    expect(await compare({ newest: 2 })).toMatchObject({ ok: true, copies: 3, compared: 2 })
  })

  it('finds a rewritten chain, also after newer copies of it were exported', async () => {
    const first = await anchored()
    const second = await anchored()
    await asIntruder(REWRITE(first))
    expect(await verifyAuditChain(worker)).toMatchObject({ ok: true })
    expect(
      await verifyAuditChain(worker, { fromCheckpointSeq: first }),
      'the checkpoints in the database were rewritten with it',
    ).toMatchObject({ ok: true })
    const finding = {
      ok: false,
      firstFailingSeq: first,
      reason: 'checkpoint_mismatch',
      detail: 'hash_differs',
      failingSeqs: [first, second],
    }
    expect(await compare()).toEqual(finding)
    await anchored()
    await anchored()
    expect(await compare({ newest: 2 })).toMatchObject({ ok: true })
    expect(await compare()).toEqual(finding)
  })

  it('finds a chain whose newest events were removed, and one that was emptied', async () => {
    const kept = await anchored()
    const removed = await anchored()
    await asIntruder(TRUNCATE_AFTER(kept))
    expect(await verifyAuditChain(worker)).toMatchObject({ ok: true, lastSeq: kept })
    const finding = { ok: false, reason: 'checkpoint_mismatch', detail: 'event_missing' }
    expect(await compare({ newest: 1 })).toEqual({
      ...finding,
      firstFailingSeq: removed,
      failingSeqs: [removed],
    })
    await asIntruder(TRUNCATE_AFTER(0))
    expect(await verifyAuditChain(worker)).toMatchObject({ ok: false, reason: 'empty_chain' })
    expect(await compare()).toEqual({
      ...finding,
      firstFailingSeq: kept,
      failingSeqs: [kept, removed],
    })
  })

  it('says which copies held, and names no more than the first eight that differ', async () => {
    const whole = await anchored()
    const seqs: number[] = []
    for (let i = 0; i < 10; i++) seqs.push(await anchored())
    await asIntruder(REWRITE(whole + 1))
    const held: number[] = []
    const accepted = seqs[9] ?? 0
    const result = await verifyAgainstArchive(worker, db.installationId, archive, {
      acceptedGaps: [{ first: accepted, last: accepted }],
      onHeld: (seq) => held.push(seq),
    })
    expect(result).toMatchObject({ ok: false, failingSeqs: seqs.slice(0, 8) })
    expect(held).toEqual([whole, accepted])
  })

  it('finds an event at the place of a removed one', async () => {
    const kept = await anchored()
    const removed = await anchored()
    await asIntruder(TRUNCATE_AFTER(kept))
    while ((await append('another')).seq < removed);
    expect(await compare()).toMatchObject({
      ok: false,
      firstFailingSeq: removed,
      detail: 'hash_differs',
    })
  })

  it('finds a copy that is no checkpoint of this installation and sequence', async () => {
    const seq = await anchored()
    const path = join(dir, checkpointKey({ installationId: db.installationId, seq }))
    const { rows } = await worker.query(
      'test.hash',
      'SELECT hash FROM audit.audit_events WHERE seq = $1',
      [seq],
    )
    const good: CheckpointDocument = {
      format: 'exponetdb.audit-checkpoint/v1',
      installationId: db.installationId,
      seq,
      hash: rows[0]?.text('hash') ?? '',
      createdAt: '2026-10-05T12:00:00.000001Z',
    }
    const other = 'ins_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z'
    for (const [name, text] of [
      ['not JSON', 'x'],
      ['another sequence', JSON.stringify({ ...good, seq: seq + 1 })],
      ['another installation', JSON.stringify({ ...good, installationId: other })],
      ['another format', JSON.stringify({ ...good, format: 'exponetdb.audit-checkpoint/v2' })],
      ['no hash', JSON.stringify({ ...good, hash: 'x' })],
      ['too large', `${JSON.stringify(good)}${' '.repeat(5000)}`],
    ] as const) {
      await writeFile(path, text)
      expect(await compare(), name).toMatchObject({
        ok: false,
        firstFailingSeq: seq,
        reason: 'checkpoint_mismatch',
        detail: 'copy_invalid',
      })
    }
    await writeFile(path, JSON.stringify(good))
    expect(await compare()).toMatchObject({ ok: true })
  })

  it('finds a recent copy that is gone, and does not read a lost archive as an empty one', async () => {
    const first = await anchored()
    await anchored()
    await rm(join(dir, checkpointKey({ installationId: db.installationId, seq: first })))
    expect(await compare()).toEqual({
      ok: false,
      firstFailingSeq: first,
      reason: 'checkpoint_copy_missing',
      detail: 'copy_missing',
      failingSeqs: [first],
    })
    // The same with every copy of the installation gone, the directory still there.
    await rm(join(dir, db.installationId), { recursive: true })
    const missing = { ok: false, reason: 'checkpoint_copy_missing' }
    expect(await compare()).toMatchObject(missing)
    // Another place without copies is no healthy archive, whatever its sink is called.
    expect(await compare({}, { ...archive, sink: 's3.another' })).toMatchObject(missing)
    const elsewhere = { ...archive, locationOf: () => 'file:elsewhere' }
    expect(await compare({}, elsewhere)).toMatchObject(missing)
    // The directory itself gone (a mount that is not there): unreadable.
    await rename(dir, `${dir}-away`)
    try {
      await expect(compare()).rejects.toMatchObject({
        name: 'CheckpointExportError',
        detailCode: 'ENOENT',
      })
    } finally {
      await rename(`${dir}-away`, dir)
    }
  })

  it('leaves copies older than any purge to the retention boundary, and no younger one', async () => {
    const old = await anchored()
    await anchored()
    await asIntruder(`DELETE FROM audit.audit_events WHERE seq <= ${old}`)
    // Without the boundary a retention run records, the chain itself no longer verifies.
    expect(await verifyAuditChain(worker)).toMatchObject({ ok: false, reason: 'anchor_missing' })
    // No purge reaches an event of today: a chain that begins after its copies was replaced.
    expect(await compare()).toEqual({
      ok: false,
      firstFailingSeq: old,
      reason: 'checkpoint_mismatch',
      detail: 'event_missing',
      failingSeqs: [old],
    })
    const path = join(dir, checkpointKey({ installationId: db.installationId, seq: old }))
    const copy = JSON.parse(await readFile(path, 'utf8')) as CheckpointDocument
    const createdAt = new Date(Date.now() - 401 * 86_400_000).toISOString()
    await writeFile(path, JSON.stringify({ ...copy, createdAt }))
    expect(await compare()).toMatchObject({ ok: true, compared: 1, beforeRetention: 1 })
  })

  it('excuses only the gap an operator accepted, and exports go on past a lost checkpoint', async () => {
    const kept = await anchored()
    await append()
    const lost = await anchored()
    // A restore from a dump taken after `kept`.
    await asIntruder(TRUNCATE_AFTER(kept))
    while ((await append('after the restore')).seq < lost);
    await createCheckpoint(worker, 'scheduled')
    await append()
    const next = await createCheckpoint(worker, 'scheduled')
    // The new checkpoint has the sequence of a lost one: its copy is never overwritten.
    expect(await exportPendingCheckpoints(worker, db.installationId, archive)).toEqual({
      exported: [],
      failed: lost,
    })
    const acceptedGaps = [{ first: kept + 1, last: lost }]
    expect(
      await exportPendingCheckpoints(worker, db.installationId, archive, undefined, acceptedGaps),
    ).toEqual({ exported: [next?.seq], failed: undefined })
    expect(
      await checkpointExportState(worker, archive.sink),
      'the one passed over is not waiting',
    ).toMatchObject({ latestExportedSeq: next?.seq, unexported: 0 })
    expect((await exportSinks(worker))[0]).toMatchObject({ pendingCheckpoints: 0 })
    expect(await compare()).toMatchObject({ ok: false, firstFailingSeq: lost })
    expect(await compare({ acceptedGaps })).toMatchObject({
      ok: true,
      compared: 2,
      inAcceptedGap: 1,
    })
    await asIntruder(REWRITE(kept))
    expect(await compare({ acceptedGaps })).toMatchObject({ ok: false, firstFailingSeq: kept })
  })

  it('exports a checkpoint a restore made again at another time', async () => {
    const seq = await anchored()
    // The dump holds the event, but neither its checkpoint nor the export.
    await asIntruder(
      'DELETE FROM audit.checkpoint_exports; DELETE FROM audit.audit_chain_checkpoints',
    )
    expect((await createCheckpoint(worker, 'scheduled'))?.seq).toBe(seq)
    expect(await exportPendingCheckpoints(worker, db.installationId, archive)).toEqual({
      exported: [seq],
      failed: undefined,
    })
    expect(await compare()).toMatchObject({ ok: true, compared: 1 })
  })

  it('goes on past more lost checkpoints than one run exports', async () => {
    const kept = await anchored()
    const lost = [await anchored(), await anchored(), await anchored()]
    await asIntruder(TRUNCATE_AFTER(kept))
    for (const _ of lost) {
      await append('after the restore')
      await createCheckpoint(worker, 'scheduled')
    }
    await append()
    const next = await createCheckpoint(worker, 'scheduled')
    const gaps = [{ first: kept + 1, last: lost.at(-1) ?? 0 }]
    expect(await exportPendingCheckpoints(worker, db.installationId, archive, 2, gaps)).toEqual({
      exported: [next?.seq],
      failed: undefined,
    })
  })

  it('tries a failed read once more, and only once', async () => {
    await anchored()
    let failures = 1
    const flaky: CheckpointArchive = {
      ...archive,
      read: async (...args) => {
        if (failures-- > 0) throw new CheckpointExportError('network')
        return archive.read(...args)
      },
    }
    expect(await compare({}, flaky)).toMatchObject({ ok: true, compared: 1 })
    failures = 2
    await expect(compare({}, flaky)).rejects.toMatchObject({ detailCode: 'network' })
  })

  it('stops when its signal is aborted, concluding nothing', async () => {
    await anchored()
    const gone = new Error('lease lost')
    await expect(
      verifyAgainstArchive(worker, db.installationId, archive, {
        signal: AbortSignal.abort(gone),
      }),
    ).rejects.toBe(gone)
  })
})

describe('copies in S3-compatible storage (versitygw)', () => {
  const need = (name: string): string => {
    const value = process.env[name]
    if (value === undefined || value === '') {
      throw new Error(`${name} not set (exponetdb-docs/12-operations/local-development.md)`)
    }
    return value
  }

  it('lists over several pages, reads and compares; wrong credentials are not an empty archive', async () => {
    const endpoint = need('EXDB_TEST_S3_ENDPOINT')
    const accessKeyId = need('EXDB_TEST_S3_ACCESS_KEY')
    const secretAccessKey = need('EXDB_TEST_S3_SECRET_KEY')
    const bucket = `exdb-archive-${randomBytes(4).toString('hex')}`
    const url = new URL(endpoint)
    url.pathname = `/${bucket}`
    const signed = signS3Request({
      method: 'PUT',
      url,
      headers: {},
      payload: new Uint8Array(),
      region: 'us-east-1',
      accessKeyId,
      secretAccessKey,
      date: new Date(),
    })
    const { host: _host, ...headers } = signed.headers
    expect((await fetch(signed.url, { method: 'PUT', headers })).status).toBe(200)

    const options = { endpoint, accessKeyId, secretAccessKey, bucket, region: 'us-east-1' }
    let pages = 0
    const s3 = s3CheckpointExporter({
      ...options,
      prefix: 'exponetdb',
      // Two keys a page, so that the continuation is the server's own.
      fetch: async (target, init) => {
        const request = new URL(String(target))
        if (!request.searchParams.has('list-type')) return fetch(target, init)
        pages += 1
        request.searchParams.set('max-keys', '2')
        const again = signS3Request({
          method: 'GET',
          url: request,
          headers: {},
          payload: new Uint8Array(),
          region: 'us-east-1',
          accessKeyId,
          secretAccessKey,
          date: new Date(),
        })
        const { host: _h, ...signedHeaders } = again.headers
        return fetch(again.url, { headers: signedHeaders })
      },
    })
    const seqs: number[] = []
    for (let i = 0; i < 5; i++) seqs.push(await anchored(s3))
    expect(await s3.list(db.installationId)).toEqual(seqs)
    expect(pages).toBe(3)
    // Without the page size of this test, as in production.
    const plain = s3CheckpointExporter({ ...options, prefix: 'exponetdb' })
    expect(await compare({}, plain)).toMatchObject({ ok: true, copies: 5, compared: 5 })
    await asIntruder(REWRITE(seqs[2] ?? 0))
    expect(await compare({}, plain)).toMatchObject({ ok: false, firstFailingSeq: seqs[2] })
    const refused = s3CheckpointExporter({
      ...options,
      prefix: 'exponetdb',
      secretAccessKey: `${secretAccessKey}-wrong`,
    })
    await expect(compare({}, refused)).rejects.toMatchObject({ detailCode: 'http_403' })
  })
})
