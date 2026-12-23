import type { JsonObject, JsonValue } from '@exponetdb/kernel'
import { normalizeSqlSource } from '@exponetdb/migrations/format'
import type { SliceRun } from '@exponetdb/operations'
import {
  type CutTable,
  changedGuards,
  changedLedgerParts,
  executePiece,
  hasSmallestKey,
  highestKey,
  ident,
  insertMigrationEvent,
  isPieceKey,
  lockLedgerForGuard,
  lockMarker,
  lockPiece,
  type MigrationEventRecord,
  type PieceKeyType,
  type PieceLocks,
  pieceTable,
  pinSearchPath,
  probePiece,
  readEngineGuards,
  readLedgerGuard,
  readMigrationEvents,
  readTargetLoad,
  setsUnique,
  smallestKey,
  sql,
  TargetError,
  type TargetLoad,
  type TargetSession,
  upperBound,
  writersOf,
} from '@exponetdb/postgres'
import { PIECE_KEY_TYPES, type PieceForm, pieceConstant } from '@exponetdb/postgres/parser'
import {
  afterPiece,
  afterRefusal,
  holdFor,
  measure,
  nextSize,
  PACE,
  type PaceState,
  paceFrom,
  START,
  smallestPiece,
} from './piece-pace.ts'
import { drainDeferredTriggers, type NontxResult, type StepInput, sqlstateOf } from './step.ts'

/**
 * A data change in pieces
 * ([ADR-0049](../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)):
 * the reviewed `PREPARE exponetdb_pieces …` runs range by range of the primary key. Each piece is
 * one transaction with the protection of a transactional migration, and its progress is an event in
 * the same transaction, so the target itself says how far the run came whatever happens.
 *
 * One call is one slice: at most about ten seconds of work, then the worker is given back. A piece
 * whose reviewed statement ran and failed is never run again by itself (C-16): the run stops there.
 * Only locks that were refused before it, or in the engine's own second execution, are asked for again.
 */

/** How far a run is, as its last event in the target says. */
export interface PieceMark {
  /** The highest key at the start, where the run ends; null for an empty table. */
  readonly end: string | null
  /** The upper bound of the last finished piece; null before the first one. */
  readonly last: string | null
  /** Rows changed, over every operation of the migration. */
  readonly rows: number
  /** Pieces of this operation. */
  readonly count: number
  readonly stop: string | null
  readonly seq: string
  readonly operationId: string
}

const numberIn = (o: JsonObject, key: string) => (typeof o[key] === 'number' ? o[key] : 0)
const textIn = (o: JsonObject, key: string): string | null => {
  const value = o[key]
  return typeof value === 'string' ? value : null
}

/** The run an event tells of; null for an event of another kind of migration. */
export function pieceMark(event: MigrationEventRecord): PieceMark | null {
  const p = event.detail['pieces'] as JsonValue | undefined
  if (event.event !== 'nontx_started' || typeof p !== 'object' || p === null || Array.isArray(p)) {
    return null
  }
  const o = p as JsonObject
  return {
    end: textIn(o, 'end'),
    last: textIn(o, 'last'),
    rows: numberIn(o, 'rows'),
    count: numberIn(o, 'count'),
    stop: textIn(o, 'stop'),
    seq: event.seq,
    operationId: event.operationId,
  }
}

/** What the runner needs from the operation around it. */
export interface PieceHost {
  /** The next slice of a run that gave the worker back; undefined at its first one. */
  readonly slice: SliceRun | undefined
  /** The worker stops soon, or the lease is gone. */
  readonly ending: () => boolean
  /** An observer session of the same target. */
  readonly observer: () => Promise<TargetSession>
  /** What a person asked for meanwhile. */
  readonly asked: () => Promise<SliceRun | undefined>
  /** Writes the copy for the screen. */
  readonly note: (progress: JsonObject) => Promise<void>
  /** Other limits, for the tests. */
  readonly pace?: Partial<{ readonly sliceMs: number; readonly largest: number }>
}

export type PieceResult =
  | NontxResult
  | {
      readonly result: 'continue'
      readonly afterMs: number
      readonly progress: JsonObject
      readonly pause: boolean
    }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The copy of a run for the screen and for its next slice. */
export function pieceProgress(
  mark: PieceMark,
  estimate: number | null,
  pace: PaceState,
): JsonObject {
  const { end, last, rows, count, seq } = mark
  return {
    pieces: { end, last, rows, count, seq, estimate },
    pace: {
      ...pace,
      positions: pace.positions.map((p) => [...p]),
      first: [...pace.first],
      recent: [...pace.recent],
      holds: [...pace.holds],
      unknown: [...pace.unknown],
    },
  }
}

/** A person stopped it, or its pause lasted too long: the next slice only ends it. */
const isToEnd = (slice: SliceRun): boolean =>
  slice.stopRequested !== null || slice.paused?.tooLong === true

/** How long a run that is to end tries to reach its target. */
const END_LIMIT_MS = 5 * 60_000

/** The stop or the pause that is to end it: a later one, after somebody continued, counts anew. */
const endAskedAt = (slice: SliceRun): string | null =>
  isToEnd(slice) ? ((slice.stopRequested ?? slice.paused)?.at.toISOString() ?? null) : null

/** For how long the target could not be told so; the copy of a slice that reached it says nothing. */
const endFailedMs = (slice: SliceRun): number => {
  const failed = slice.progress['endFails'] as JsonObject | null | undefined
  const { of, ms } = failed ?? {}
  return typeof ms === 'number' && of === endAskedAt(slice) ? ms : 0
}

/** It is to end, and for so long the target did not answer or its lock was not free. */
export const endIsOverdue = (slice: SliceRun): boolean =>
  isToEnd(slice) && endFailedMs(slice) >= END_LIMIT_MS

/** Somebody continued a run that had paused itself: the time without a piece counts from there. */
const idleBefore = (slice: SliceRun, { idleMs }: PaceState): number =>
  slice.paused === null && idleMs >= PACE.idleLimitMs ? 0 : idleMs

/**
 * A slice that could not even begin (the target does not answer, another session holds the schema
 * lock): nothing ran, so it is tried again later. The time counts towards the limit, also what the
 * attempt itself took.
 */
export function laterSlice(
  slice: SliceRun,
  reason: 'target_unavailable' | 'target_suspended' | 'schema_locked',
  tookMs: number,
): Extract<PieceResult, { result: 'continue' }> {
  const before = paceFrom(slice.progress['pace'])
  const waitMs = 30_000
  const pace = { ...before, holds: [reason], idleMs: idleBefore(slice, before) + tookMs + waitMs }
  const of = endAskedAt(slice)
  // Added up like the idle time, not read from a clock: workers and the Control Store have their own.
  const endFails = of === null ? null : { of, ms: endFailedMs(slice) + tookMs + waitMs }
  return {
    result: 'continue',
    afterMs: waitMs,
    pause: pace.idleMs >= PACE.idleLimitMs,
    progress: {
      ...slice.progress,
      endFails,
      pace: {
        ...(pieceProgress(
          { end: null, last: null, rows: 0, count: 0, stop: null, seq: '0', operationId: '' },
          null,
          pace,
        )['pace'] as JsonObject),
      },
    },
  }
}

type Failure = Extract<NontxResult, { result: 'failed' }>

type Marker = Parameters<typeof lockMarker>[1]

/** Whose event it is. */
interface RunOf {
  readonly migrationId: string
  readonly operationId: string
  readonly revision: number
  /** The operation it continues, for a resume. */
  readonly resumes?: string | undefined
}

/** One event that says how far the run is, as the migrator, inside the caller's transaction. */
async function writeMark(
  session: TargetSession,
  run: RunOf,
  m: Pick<PieceMark, 'end' | 'last' | 'rows' | 'count'>,
  more: { readonly begins?: true; readonly stop?: string; readonly sqlstate?: string } = {},
): Promise<PieceMark> {
  const { end, last, rows, count } = m
  const seq = await insertMigrationEvent(session, {
    migrationId: run.migrationId,
    operationId: run.operationId,
    event: 'nontx_started',
    detail: {
      revision: run.revision,
      statements: 1,
      pieces: { end, last, rows, count, ...more },
      ...(more.begins === true && run.resumes !== undefined ? { resume: { of: run.resumes } } : {}),
    },
  })
  return { end, last, rows, count, stop: more.stop ?? null, seq, operationId: run.operationId }
}

/**
 * Ends a run where it is: a resume plan completes it, a give-up ends it. When not one piece ran, the
 * start is closed instead, so that it blocks nothing.
 */
async function endRun(
  session: TargetSession,
  marker: Marker,
  run: RunOf,
  at: PieceMark,
  reason: string,
  sqlstate: string | null,
): Promise<{ readonly partial: boolean; readonly at: PieceMark }> {
  return session.transaction(async () => {
    await lockMarker(session, marker)
    if (at.count === 0 && run.resumes === undefined) {
      await insertMigrationEvent(session, {
        migrationId: run.migrationId,
        operationId: run.operationId,
        event: 'ledger_reconciled',
        detail: { resolution: 'not_applied', statementIndex: 0 },
      })
      return { partial: false, at }
    }
    const more = { stop: reason, ...(sqlstate === null ? {} : { sqlstate }) }
    return { partial: true, at: await writeMark(session, run, at, more) }
  })
}

/**
 * Where the next slice goes on, null when a person has to look. The target decides: it is only
 * exactly the event the last slice ended with. A target or a Control Store that was set back to
 * an earlier point therefore never goes on by itself.
 */
function sliceMark(
  events: readonly MigrationEventRecord[],
  operationId: string,
  slice: SliceRun,
): PieceMark | null {
  const latest = events.at(-1)
  const mark = latest === undefined ? null : pieceMark(latest)
  const copied = slice.progress['pieces'] as JsonObject | undefined
  return mark !== null &&
    mark.operationId === operationId &&
    mark.stop === null &&
    mark.seq === copied?.['seq']
    ? mark
    : null
}

/** Ends a run whose next slice may not begin: the authority ended, or the target changed. */
export async function endBetweenSlices(
  session: TargetSession,
  marker: Marker,
  run: RunOf,
  slice: SliceRun,
  reason: string,
): Promise<'partially_applied' | 'not_applied' | 'unknown'> {
  const at = sliceMark(
    await session.readOnly((tx) => readMigrationEvents(tx, { migrationId: run.migrationId })),
    run.operationId,
    slice,
  )
  if (at === null) return 'unknown'
  const ended = await endRun(session, marker, run, at, reason, null)
  return ended.partial ? 'partially_applied' : 'not_applied'
}

export async function runPieces(
  input: StepInput & { readonly resume?: { readonly of: string } },
  form: PieceForm,
  statement: Parameters<TargetSession['executeReviewed']>[0],
  host: PieceHost,
  record: () => Promise<NontxResult>,
): Promise<PieceResult> {
  const { session, item } = input
  const reader = session.reader()
  const sliceEnd = performance.now() + (host.pace?.sliceMs ?? PACE.sliceMs)
  const marker = {
    installationId: input.installationId,
    targetId: input.content.target.targetId,
    generation: input.content.target.generation,
    systemIdentifier: input.content.target.clusterSystemIdentifier,
  }
  const refused = (
    errorCode: string,
    partial: boolean,
    gate: JsonObject | null,
    error?: unknown,
  ): Failure => ({
    result: 'failed',
    errorCode,
    statementIndex: 0,
    sqlstate: sqlstateOf(error),
    position: error instanceof TargetError ? (error.server.position ?? null) : null,
    partial,
    gate,
  })

  // ----- where the run is -----
  const events = await session.readOnly((tx) =>
    readMigrationEvents(tx, { migrationId: item.migrationId }),
  )
  // What a resume continues is bound by its plan, so whatever followed the last bound did not close it.
  const latest =
    input.resume === undefined ? events.at(-1) : events.findLast((e) => e.event === 'nontx_started')
  const before =
    host.slice !== undefined
      ? sliceMark(events, input.operationId, host.slice)
      : latest === undefined
        ? null
        : pieceMark(latest)
  const copied = host.slice?.progress['pieces'] as JsonObject | undefined
  if (host.slice !== undefined) {
    if (before === null) return { result: 'unknown', statementIndex: 0 }
  } else if ((input.resume !== undefined) !== (before !== null)) {
    return refused('PLAN_STALE', input.resume !== undefined, { pieces: 'event_log' })
  }

  const run: RunOf = {
    migrationId: item.migrationId,
    operationId: input.operationId,
    revision: item.revision,
    resumes: input.resume?.of,
  }

  // ----- the table, as the plan saw it (its schema is bound by the fingerprint) -----
  const found = await session.readOnly((tx) =>
    pieceTable(tx, form, {
      searchPath: item.searchPath,
      role: item.executionRole,
      links: null,
    }),
  )
  const [key] = found?.primaryKey ?? []
  if (
    found === null ||
    key === undefined ||
    found.primaryKey.length !== 1 ||
    key.column !== form.key ||
    key.type !== form.keyType ||
    !PIECE_KEY_TYPES.has(key.type) ||
    found.relkind !== 'r' ||
    found.inherited
  ) {
    const gate = { pieces: 'table' }
    if (host.slice === undefined || before === null) {
      return refused('PLAN_STALE', input.resume !== undefined, gate)
    }
    // The start is open in the target: it ends there, or it would block every other migration.
    const ended = await endRun(session, marker, run, before, 'PLAN_STALE', null)
    return refused('PLAN_STALE', ended.partial, gate)
  }
  const table: CutTable = {
    schema: found.schema,
    name: found.name,
    key: key.column,
    keyType: key.type as PieceKeyType,
  }
  const isKey = (value: string | null): value is string => isPieceKey(table.keyType, value)
  if (
    before !== null &&
    ((before.end !== null && !isKey(before.end)) || (before.last !== null && !isKey(before.last)))
  ) {
    // The log is data of the target: a bound that is no key is not used.
    return { result: 'unknown', statementIndex: 0 }
  }

  // ----- the session: short limits, the reviewed statement prepared once as the execution role -----
  const set = (name: string, value: string) =>
    session.query(sql`SELECT pg_catalog.set_config($1, $2, false)`, [name, value])
  await set('lock_timeout', `${PACE.lockTimeoutMs}ms`)
  await set('statement_timeout', `${PACE.statementTimeoutMs}ms`)
  await set('plan_cache_mode', 'force_custom_plan')
  // A row that a policy hides raises an error instead of being passed over.
  await set('row_security', 'off')

  const asRole = <T>(fn: () => Promise<T>): Promise<T> =>
    session.transaction(async () => {
      await pinSearchPath(reader, item.searchPath)
      await session.query(sql`SET LOCAL ROLE ${ident(item.executionRole)}`)
      return fn()
    })

  const begin = (m: Pick<PieceMark, 'end' | 'last' | 'rows' | 'count'>) =>
    session.transaction(async () => {
      await lockMarker(session, marker)
      return writeMark(session, run, m, { begins: true })
    })

  let at: PieceMark
  const estimate = async (): Promise<number | null> => {
    const rows = await reader.query(
      sql`SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::int8 END AS rows
            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2`,
      [table.schema, table.name],
    )
    const [row] = rows
    return row === undefined || row.isNull('rows') ? null : Number(row.text('rows'))
  }

  const stop = async (reason: string, result: Failure): Promise<PieceResult> => {
    if (!session.usable) return { result: 'unknown', statementIndex: 0 }
    const ended = await endRun(session, marker, run, at, reason, result.sqlstate)
    at = ended.at
    return { ...result, partial: ended.partial }
  }

  let rowsAbout: number | null
  if (host.slice === undefined) {
    if (!(await input.stillHolds())) {
      return refused('OPERATION_CANCELLED', input.resume !== undefined, null)
    }
    // From here on a person can pause or stop it, also while it waits for others to end.
    await host.note({})
    if (input.resume !== undefined && before !== null) {
      at = await begin({ ...before, count: 0 })
    } else {
      // A transaction that changed the table before the run could commit an old row behind a bound.
      const deadline = performance.now() + input.content.execution.lockWaitSeconds * 1000
      let writers = await writersOf(reader, table)
      while (writers.length > 0) {
        if (host.ending() || performance.now() > deadline) {
          return refused('MIGRATION_LOCK_TIMEOUT', false, { pieces: 'writers' })
        }
        await sleep(250)
        if ((await host.asked())?.stopRequested != null) {
          return refused('OPERATION_CANCELLED', false, { pieces: 'stopped' })
        }
        const now = new Set(await writersOf(reader, table))
        writers = writers.filter((w) => now.has(w))
      }
      let end: string | null
      try {
        const start = await asRole(async () => ({
          smallest: await hasSmallestKey(reader, table),
          end: await highestKey(reader, table),
        }))
        if (start.smallest) {
          return refused('MIGRATION_EXECUTION_FAILED', false, { pieces: 'smallest_key' })
        }
        end = start.end
      } catch (error) {
        if (!session.usable) return { result: 'unknown', statementIndex: 0 }
        return refused('MIGRATION_EXECUTION_FAILED', false, { pieces: 'unreadable' }, error)
      }
      at = await begin({ end, last: null, rows: 0, count: 0 })
    }
    rowsAbout = await estimate()
  } else {
    at = before as PieceMark
    rowsAbout = typeof copied?.['estimate'] === 'number' ? copied['estimate'] : await estimate()
  }
  let pace = START
  if (host.slice !== undefined) {
    const kept = paceFrom(host.slice.progress['pace'])
    pace = { ...kept, idleMs: idleBefore(host.slice, kept) }
  }
  const progress = () => pieceProgress(at, rowsAbout, pace)
  await host.note(progress())
  const smallest = smallestPiece(rowsAbout)
  const later = (afterMs: number): PieceResult => {
    pace = { ...pace, idleMs: pace.idleMs + afterMs }
    return {
      result: 'continue',
      afterMs,
      progress: progress(),
      pause: pace.idleMs >= PACE.idleLimitMs,
    }
  }

  const source = normalizeSqlSource(input.revision.files['up.sql'])
  const locks: PieceLocks = {
    form,
    constant: source.ok ? pieceConstant(session.facts.major, source.value) : null,
    whole: await setsUnique(reader, table, form.sets),
  }
  // The whole log is compared at both ends of a slice, for each piece only what came since.
  const since = at.seq
  const whole = () => readLedgerGuard(reader, { upTo: since })
  const atStart = await whole()

  /** One piece: `locked` was refused before the reviewed statement, or in the check after it. */
  const piece = async (
    size: number,
  ): Promise<{ readonly done: PieceMark } | 'locked' | 'lease' | 'unknown' | Failure> => {
    let started = false
    let sent = false
    let committed = false
    const broken = (gate: JsonObject, error?: unknown) =>
      refused('MIGRATION_EXECUTION_FAILED', true, gate, error)
    await session.query(sql`BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE`)
    try {
      await lockMarker(session, marker)
      await lockLedgerForGuard(session)
      const ledger = await readLedgerGuard(reader, { after: since })
      await pinSearchPath(reader, item.searchPath)
      await session.query(sql`SET LOCAL ROLE ${ident(item.executionRole)}`)
      const guards = await readEngineGuards(reader)
      if (guards.currentUser !== item.executionRole) return broken({ guard: 'current_user' })
      const lower = at.last ?? smallestKey(table.keyType)
      const end = at.end as string
      const upper = await upperBound(reader, table, lower, end, size)
      await lockPiece(session, table, lower, upper, locks)
      started = true
      const timeoutMs = PACE.statementTimeoutMs + 5000
      const rows = await executePiece(session, table, lower, upper, timeoutMs)
      if (form.verb === 'update') {
        const probe = await probePiece(session, table, lower, upper, timeoutMs)
        if (probe === 'locked') return probe
        if (probe === 'changes_again') return broken({ pieces: 'changed_again' })
      }
      const drained = await drainDeferredTriggers(session, reader)
      if (drained !== null) {
        return drained.result === 'failed'
          ? { ...drained, statementIndex: 0, partial: true }
          : 'unknown'
      }
      const changed = changedGuards(guards, await readEngineGuards(reader))
      if (changed.length > 0) return broken({ guard: changed.join(',').slice(0, 200) })
      await session.query(sql`RESET ROLE`)
      const parts = changedLedgerParts(ledger, await readLedgerGuard(reader, { after: since }))
      if (parts.length > 0) {
        return broken({ guard: 'exponetdb_ledger', changed: parts.join(',').slice(0, 200) })
      }
      const done = await writeMark(session, run, {
        end: at.end,
        last: upper,
        rows: at.rows + rows,
        count: at.count + 1,
      })
      if (!(await input.stillHolds())) return 'lease'
      sent = true
      await session.query(sql`COMMIT`)
      committed = true
      return { done }
    } catch (error) {
      if (sent || !session.usable || !(error instanceof TargetError)) {
        if (!(error instanceof TargetError)) throw error
        return 'unknown'
      }
      if (error.code === 'TARGET_UNAVAILABLE') return 'unknown'
      // Refused or cut off before the reviewed statement: nothing of it has run.
      const waits = error.sqlstate === '55P03' || error.sqlstate === '57014'
      return !started && waits
        ? 'locked'
        : refused(
            error.code === 'MIGRATION_LOCK_TIMEOUT'
              ? 'MIGRATION_LOCK_TIMEOUT'
              : 'MIGRATION_EXECUTION_FAILED',
            true,
            null,
            error,
          )
    } finally {
      if (!committed && !sent && session.usable) {
        await session.query(sql`ROLLBACK`).catch(() => undefined)
      }
    }
  }

  let observer: TargetSession | null = null
  const load = async (): Promise<TargetLoad> => {
    try {
      if (observer === null || !observer.usable) observer = await host.observer()
      return await readTargetLoad(observer)
    } catch {
      return UNREAD
    }
  }
  /** The pieces of this slice; null once the last one is done. */
  const slice = async (): Promise<PieceResult | null> => {
    let prepared = false
    while (at.end !== null && at.last !== at.end) {
      const asked = await host.asked()
      if (asked?.stopRequested != null) {
        return stop('stopped', refused('OPERATION_CANCELLED', true, { pieces: 'stopped' }))
      }
      if (asked?.paused?.tooLong === true) {
        return stop(
          'paused_too_long',
          refused('OPERATION_CANCELLED', true, { pieces: 'paused_too_long' }),
        )
      }
      if (at.count >= PACE.events - 3) {
        return stop('too_many', refused('MIGRATION_EXECUTION_FAILED', true, { pieces: 'too_many' }))
      }
      if (asked?.paused != null || host.ending() || performance.now() >= sliceEnd) return later(0)
      pace = measure(pace, await load(), Date.now())
      if (pace.holds.length > 0) {
        const waitMs = holdFor(pace)
        pace = { ...pace, held: pace.held + 1 }
        return later(waitMs)
      }
      if (!prepared) {
        // Outside the pieces: a prepared statement survives a rollback, and changes nothing.
        try {
          await asRole(() =>
            session.executeReviewed(statement, { timeoutMs: PACE.statementTimeoutMs + 5000 }),
          )
        } catch (error) {
          if (!session.usable) return { result: 'unknown', statementIndex: 0 }
          return stop('failed', refused('MIGRATION_EXECUTION_FAILED', true, null, error))
        }
        prepared = true
      }
      const began = performance.now()
      const size = Math.min(nextSize(pace, smallest), host.pace?.largest ?? PACE.largest)
      const outcome = await piece(size)
      const tookMs = performance.now() - began
      if (outcome === 'unknown' || outcome === 'lease') {
        return { result: 'unknown', statementIndex: 0 }
      }
      if (outcome === 'locked') {
        const wait = afterRefusal(pace, smallest)
        pace = { ...wait.state, holds: ['locks_refused'] }
        if (wait.waitMs > PACE.holdMs) return later(wait.waitMs)
        pace = { ...pace, idleMs: pace.idleMs + tookMs + wait.waitMs }
        await sleep(wait.waitMs)
        continue
      }
      if ('result' in outcome) return stop('failed', outcome)
      at = outcome.done
      pace = afterPiece(pace, size, tookMs, smallest, Date.now())
      await host.note(progress())
      if (at.last === at.end) break
      if (tookMs > PACE.holdMs) return later(tookMs)
      await sleep(tookMs)
    }
    return null
  }
  try {
    const result = await slice()
    if (result !== null && result.result !== 'continue') return result
    if (changedLedgerParts(atStart, await whole()).some((p) => LOG.has(p))) {
      return stop(
        'failed',
        refused('MIGRATION_EXECUTION_FAILED', true, { guard: 'exponetdb_ledger' }),
      )
    }
    if (result !== null) return result
    const recorded = await record()
    return recorded.result === 'failed' && recorded.errorCode === 'PLAN_STALE'
      ? stop('PLAN_STALE', recorded)
      : recorded
  } finally {
    await (observer as TargetSession | null)?.close().catch(() => undefined)
  }
}

/** What nobody but the run changes while it holds the schema lock. */
const LOG: ReadonlySet<string> = new Set(['migration_events', 'target_identity', 'shape'])

const UNREAD: TargetLoad = {
  waitingLong: null,
  waiting: null,
  standbys: null,
  position: null,
  archive: null,
  archiveKnown: false,
  connections: null,
}
