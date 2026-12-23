import {
  EXDB_HASHED_LOCK_NAMESPACE,
  type Queryable,
  type Row,
  type Tx,
} from '@exponetdb/control-store'
import { MigrationError } from './errors.ts'

/**
 * Migration numbers (migration-bundles.md "Migration numbers"): a project can count its
 * migrations, although order comes from `dependsOn` and identity from the ULID. Several people
 * and agents who work on it at once reserve the next number here instead of agreeing on it
 * elsewhere. A number is given out once, together with the migration id its bundle must have;
 * a number whose bundle never came is a gap, and the reservation says whose.
 */
export interface NumberReservation {
  readonly number: number
  readonly migrationId: string
  readonly name: string
  readonly note: string | null
  readonly state: 'reserved' | 'stored' | 'discarded' | 'released'
  readonly reservedAt: string
  readonly reservedBy: string
  readonly releasedAt: string | null
  readonly overtaken: boolean
  readonly skippedBefore: number
}

/** Nobody needs more open numbers at once; a loop that reserves stops here. */
export const OPEN_NUMBERS_MAX = 200
/** How far `after` may jump past the highest number: a slip of the pen would stay for ever. */
export const NUMBER_JUMP_MAX = 1000
export const NUMBER_MAX = 9_999_999
const OPEN_LISTED = 50

const NUMBERS = `
  SELECT r.number, r.migration_id, r.name, r.note, r.reserved_at, r.reserved_by, l.released_at,
         CASE WHEN d.revision >= coalesce(b.revision, d.revision) THEN 'discarded'
              WHEN b.revision IS NOT NULL THEN 'stored'
              WHEN l.released_at IS NOT NULL THEN 'released'
              ELSE 'reserved' END AS state,
         r.number - lag(r.number, 1, r.number - 1) OVER (ORDER BY r.number) - 1 AS skipped,
         coalesce(bool_or(b.revision > coalesce(d.revision, 0)) OVER (
           ORDER BY r.number DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), false)
           AS later_stored
    FROM migrations.number_reservations r
    LEFT JOIN migrations.number_releases l
      ON l.project_id = r.project_id AND l.number = r.number
    LEFT JOIN LATERAL (SELECT max(revision) AS revision FROM migrations.bundle_revisions b
                        WHERE b.project_id = r.project_id AND b.migration_id = r.migration_id) b
      ON true
    LEFT JOIN LATERAL (SELECT max(revision) AS revision FROM migrations.bundle_discards d
                        WHERE d.project_id = r.project_id AND d.migration_id = r.migration_id) d
      ON true
   WHERE r.project_id = $1`

function reservation(r: Row): NumberReservation {
  const state = r.text('state') as NumberReservation['state']
  return {
    number: r.int('number'),
    migrationId: r.text('migration_id'),
    name: r.text('name'),
    note: r.textOrNull('note'),
    state,
    reservedAt: r.date('reserved_at').toISOString(),
    reservedBy: r.text('reserved_by'),
    releasedAt: r.dateOrNull('released_at')?.toISOString() ?? null,
    overtaken: state === 'reserved' && r.bool('later_stored'),
    skippedBefore: r.int('skipped'),
  }
}

/** The numbers of a project, highest first. */
export async function migrationNumbers(
  q: Queryable,
  projectId: string,
  options: { readonly limit: number; readonly before?: number; readonly open?: boolean },
): Promise<{ readonly items: NumberReservation[]; readonly more: boolean }> {
  const { rows } = await q.query(
    'migrations.numbers.list',
    `SELECT * FROM (${NUMBERS}) n
      WHERE ($2::int IS NULL OR number < $2) AND (NOT $3::boolean OR state = 'reserved')
      ORDER BY number DESC LIMIT $4`,
    [projectId, options.before ?? null, options.open === true, options.limit + 1],
  )
  return { items: rows.slice(0, options.limit).map(reservation), more: rows.length > options.limit }
}

async function find(
  tx: Tx,
  projectId: string,
  by: { readonly number?: number; readonly migrationId?: string },
): Promise<NumberReservation | undefined> {
  const { rows } = await tx.query(
    'migrations.numbers.find',
    `SELECT * FROM (${NUMBERS}) n WHERE number = $2 OR migration_id = $3`,
    [projectId, by.number ?? null, by.migrationId ?? null],
  )
  return rows[0] === undefined ? undefined : reservation(rows[0])
}

function conflict(
  reason: 'name_reserved' | 'id_reserved' | 'bundle_stored' | 'released',
  r: Pick<NumberReservation, 'number' | 'migrationId' | 'name'>,
): MigrationError {
  return new MigrationError('MIGRATION_NUMBER_CONFLICT', {
    reason,
    number: r.number,
    migrationId: r.migrationId,
    name: r.name,
  })
}

const invalid = (path: '' | '/after' | '/migrationId', code: string, message: string) =>
  new MigrationError('VALIDATION_FAILED', { errors: [{ path, code, message }] })

/** One decision about the numbers of a project at a time. */
async function lock(tx: Tx, projectId: string): Promise<void> {
  await tx.query(
    'migrations.numbers.lock',
    `SELECT pg_advisory_xact_lock(${EXDB_HASHED_LOCK_NAMESPACE}, hashtext($1))`,
    [`migration-numbers/${projectId}`],
  )
}

export async function reserveNumber(
  tx: Tx,
  input: {
    readonly projectId: string
    readonly name: string
    /** The caller's id: the key of a retry. */
    readonly migrationId: string | undefined
    readonly newMigrationId: () => string
    readonly after: number | undefined
    readonly note: string | null
    readonly identityId: string
  },
): Promise<{
  readonly status: 'reserved' | 'unchanged'
  readonly reservation: NumberReservation
  readonly open: readonly NumberReservation[]
}> {
  const { projectId } = input
  await lock(tx, projectId)
  const open = (await migrationNumbers(tx, projectId, { limit: OPEN_NUMBERS_MAX, open: true }))
    .items
  const others = (number: number) =>
    open
      .filter((r) => r.number !== number)
      .reverse()
      .slice(0, OPEN_LISTED)
  if (input.migrationId !== undefined) {
    const same = await find(tx, projectId, { migrationId: input.migrationId })
    if (same !== undefined) {
      if (same.name !== input.name) throw conflict('id_reserved', same)
      if (same.state === 'released') throw conflict('released', same)
      return { status: 'unchanged', reservation: same, open: others(same.number) }
    }
    const { rows: stored } = await tx.query(
      'migrations.numbers.stored_name',
      `SELECT name FROM migrations.bundle_revisions WHERE project_id = $1 AND migration_id = $2
        ORDER BY revision DESC LIMIT 1`,
      [projectId, input.migrationId],
    )
    if (stored[0] !== undefined && stored[0].text('name') !== input.name) {
      throw invalid(
        '/migrationId',
        'name_differs',
        `The stored bundle of this id is named ${stored[0].text('name')}.`,
      )
    }
  }
  // Two callers with one name are two changes or one change twice: neither gets a silent number.
  const named = open.find((r) => r.name === input.name)
  if (named !== undefined) throw conflict('name_reserved', named)
  if (open.length >= OPEN_NUMBERS_MAX) {
    throw invalid(
      '',
      'too_many_open',
      `${OPEN_NUMBERS_MAX} numbers of this project have no migration yet: release those nobody needs.`,
    )
  }
  const { rows } = await tx.query(
    'migrations.numbers.highest',
    'SELECT max(number) AS highest FROM migrations.number_reservations WHERE project_id = $1',
    [projectId],
  )
  const highest = rows[0]?.intOrNull('highest') ?? null
  if (highest === null && input.after === undefined) {
    throw invalid(
      '/after',
      'after_required',
      'The first reservation of a project needs the highest number in use (0 when there is none).',
    )
  }
  const after = input.after ?? 0
  if (highest !== null && after > highest + NUMBER_JUMP_MAX) {
    throw invalid(
      '/after',
      'after_too_high',
      `The highest number reserved here is ${highest}; after may be at most ${NUMBER_JUMP_MAX} above it.`,
    )
  }
  const number = Math.max(highest ?? 0, after) + 1
  if (number > NUMBER_MAX) throw invalid('/after', 'exhausted', `Numbers end at ${NUMBER_MAX}.`)
  const migrationId = input.migrationId ?? input.newMigrationId()
  await tx.query(
    'migrations.numbers.reserve',
    `INSERT INTO migrations.number_reservations
       (project_id, number, migration_id, name, note, reserved_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [projectId, number, migrationId, input.name, input.note, input.identityId],
  )
  const made = await find(tx, projectId, { number })
  if (made === undefined) throw new MigrationError('INTERNAL')
  if (made.state === 'discarded') {
    throw invalid('/migrationId', 'discarded', 'The bundle of this id was discarded.')
  }
  return { status: 'reserved', reservation: made, open: others(number) }
}

export async function releaseNumber(
  tx: Tx,
  input: { readonly projectId: string; readonly number: number; readonly identityId: string },
): Promise<{
  readonly status: 'released' | 'unchanged'
  readonly reservation: NumberReservation
}> {
  const { projectId, number } = input
  await lock(tx, projectId)
  const found = await find(tx, projectId, { number })
  if (found === undefined) throw new MigrationError('NOT_FOUND')
  if (found.state === 'stored') throw conflict('bundle_stored', found)
  // Released before, or its bundle is discarded: nobody needs the number already.
  if (found.state !== 'reserved') return { status: 'unchanged', reservation: found }
  await tx.query(
    'migrations.numbers.release',
    `INSERT INTO migrations.number_releases (project_id, number, released_by) VALUES ($1, $2, $3)`,
    [projectId, number, input.identityId],
  )
  const released = await find(tx, projectId, { number })
  if (released === undefined) throw new MigrationError('INTERNAL')
  return { status: 'released', reservation: released }
}
