import { sha256Hex } from '@exponetdb/kernel/hash'
import { parse } from '@exponetdb/postgres/parser'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { StatementAdvice } from '../contract-types.ts'
import { DiagnosticsError } from '../errors.ts'
import { clip } from '../findings.ts'
import { isoOf, onObserver, usText } from '../live.ts'
import type { SnapshotDeps } from '../snapshots.ts'
import { deltaBuckets, FRESH_DAYS, statementsOfQueryId } from '../statement-history.ts'
import { STORED_TEXT_MAX } from '../statements.ts'
import { MAX_TABLES, type Resolution, readTables } from './facts.ts'
import {
  ADVICE_LIMITS,
  type Advice,
  advise,
  littleTime,
  type Note,
  type StatementCost,
} from './rules.ts'
import { type BlockTable, type StatementShape, shapeOf } from './shape.ts'

/**
 * Proposals for one statement (`GET /targets/{id}/query-stats/{pgQueryId}/advice`,
 * [performance.md §2.2](../../../../exponetdb-docs/10-observability/performance.md)):
 * the stored, normalized text is parsed here, the facts of its tables are
 * read live from catalog and statistics views, and pure rules compare the
 * two with what the statement cost. The statement itself is never sent to
 * the target, not even to EXPLAIN, and its text is in no error and no log.
 */
export interface StatementAdviceRequest {
  readonly queryId: string
  readonly role?: string | undefined
}

const DAY_MS = 86_400_000
/** The proposals rest on what was measured in this time. */
export const ADVICE_WINDOW_DAYS = 7
const NOTES_MAX = 40

const only = (note: Note): Advice => ({ proposals: [], notes: [note] })

const UNRESOLVED: Readonly<Record<Exclude<Resolution, { facts: unknown }>['unresolved'], string>> =
  {
    missing: 'No table of this name was found. It may have been dropped or renamed.',
    several:
      'Several schemas have a table of this name, and the statement text does not say which one it reads.',
    not_a_table:
      'This is a view, a materialized view or a foreign table. The rules look at plain tables only.',
    inherited:
      'Other tables inherit from this one. The rules look at plain and partitioned tables only.',
    system: 'This is a table of PostgreSQL itself. There is nothing to change here.',
  }

const tableKey = (t: Pick<BlockTable, 'schema' | 'name'>) => JSON.stringify([t.schema, t.name])

function withTables(
  shape: StatementShape,
  cost: StatementCost,
  wanted: readonly BlockTable[],
  resolutions: readonly Resolution[],
): Advice {
  const byKey = new Map(wanted.map((t, i) => [tableKey(t), resolutions[i]]))
  const advice = advise(shape, cost, {
    resolve(block, table) {
      const named = shape.blocks[block]?.tables[table]
      const r = named === undefined ? undefined : byKey.get(tableKey(named))
      return r !== undefined && 'facts' in r ? r.facts : undefined
    },
  })
  const notes = [...advice.notes]
  wanted.forEach((t, i) => {
    const r = resolutions[i]
    const message = r === undefined || 'facts' in r ? null : UNRESOLVED[r.unresolved]
    if (message !== null) {
      const object = t.schema === null ? t.name : `${t.schema}.${t.name}`
      notes.push({ code: 'table_unresolved', object, message })
    }
  })
  // Silence without a reason would read as "all is well".
  if (advice.proposals.length === 0 && notes.length === 0) {
    notes.push({
      code: 'no_usable_condition',
      object: null,
      message:
        'The rules found nothing in this statement that they could judge. Look at its plan with EXPLAIN.',
    })
  }
  return { proposals: advice.proposals, notes }
}

export async function statementAdvice(
  deps: SnapshotDeps,
  target: TargetRecord,
  request: StatementAdviceRequest,
  nowMs: number = Date.now(),
): Promise<StatementAdvice> {
  const todayMs = Math.floor(nowMs / DAY_MS) * DAY_MS
  const known = await statementsOfQueryId(
    deps.store,
    target,
    request.queryId,
    new Date(todayMs - FRESH_DAYS * DAY_MS).toISOString(),
  )
  const chosen = request.role === undefined ? known : known.filter((s) => s.role === request.role)
  const newest = chosen[0]
  if (newest === undefined) throw new DiagnosticsError('NOT_FOUND')

  const windowMs = nowMs - ADVICE_WINDOW_DAYS * DAY_MS
  const sums = await deltaBuckets(
    deps.store,
    target,
    chosen.map((s) => s.key),
    windowMs,
    86_400,
  )
  const first = (
    await deps.store.query(
      'observation.statement_advice.first_sample',
      `SELECT ${usText('min(sampled_at)')} AS at FROM observation.statement_samples
        WHERE target_id = $1 AND generation = $2 AND outcome = 'ok' AND sampled_at >= $3::timestamptz`,
      [target.targetId, target.generation, new Date(windowMs).toISOString()],
    )
  ).rows[0]?.textOrNull('at')
  let calls = 0
  let totalTimeMs = 0
  let rows = 0
  let blocks = 0
  for (const s of sums.values()) {
    calls += s.calls
    totalTimeMs += s.totalTimeMs
    rows += s.rows
    blocks += (s.blocksHit ?? 0) + (s.blocksRead ?? 0)
  }
  const fromMs = Math.max(windowMs, first == null ? windowMs : Date.parse(isoOf(first)))
  const cost: StatementCost = {
    calls,
    totalTimeMs,
    rows,
    blocks,
    days: (nowMs - fromMs) / DAY_MS,
  }

  const answer = (advice: Advice, source: 'live' | 'sampled'): StatementAdvice => ({
    targetId: brand('tgt', target.targetId),
    queryId: request.queryId,
    digest: `sha256:${sha256Hex(newest.text)}` as StatementAdvice['digest'],
    measured:
      calls === 0
        ? null
        : {
            from: new Date(fromMs).toISOString(),
            to: new Date(nowMs).toISOString(),
            calls,
            totalTimeMs,
            meanTimeMs: totalTimeMs / calls,
            rowsPerCall: rows / calls,
            pagesPerCall: blocks / calls,
          },
    proposals: advice.proposals.map((p) => ({
      ...p,
      message: clip(p.message, 1024),
      remediation: clip(p.remediation, 1024),
      evidence: { ...p.evidence },
      price: [...p.price],
    })),
    notes: advice.notes.slice(0, NOTES_MAX).map((n) => ({
      code: n.code,
      object: n.object === null ? null : clip(n.object, 512),
      message: clip(n.message, 1024),
    })),
    source,
    observedAt: new Date(nowMs).toISOString(),
  })

  if (calls === 0) {
    return answer(
      only({
        code: 'not_run_recently',
        object: null,
        message:
          'The last 7 days hold no measured call of this statement, so there is no evidence for a proposal.',
      }),
      'sampled',
    )
  }
  // Not worth a look at the target, whatever the statement asks.
  if (totalTimeMs < ADVICE_LIMITS.minTotalMs)
    return answer(only(littleTime(totalTimeMs)), 'sampled')
  const unread: Note = {
    code: 'text_unavailable',
    object: null,
    message: newest.redacted
      ? 'The text of this statement is redacted, so its conditions cannot be read.'
      : 'The stored text of this statement cannot be read as SQL. It may be cut or belong to a tool.',
  }
  // A text as long as the store keeps was cut: it may still parse without its last conditions.
  if (newest.redacted || newest.text.length >= STORED_TEXT_MAX)
    return answer(only(unread), 'sampled')

  return onObserver(deps, target, 'statement-advice', async (session) => {
    const parsed = await parse(session.facts.major, newest.text)
    const statement = parsed.ok ? parsed.statements[0] : undefined
    if (!parsed.ok || statement === undefined || parsed.statements.length > 1) {
      return answer(only(unread), 'sampled')
    }
    const shape = shapeOf(statement)
    const wanted = [
      ...new Map(
        (shape?.blocks ?? []).flatMap((b) => b.tables).map((t) => [tableKey(t), t] as const),
      ).values(),
    ]
    if (shape === undefined || wanted.length === 0 || wanted.length > MAX_TABLES) {
      return answer(
        only({
          code: 'statement_unsupported',
          object: null,
          message:
            wanted.length === 0 && shape !== undefined
              ? 'The statement reads no table by a condition, so the rules have nothing to propose.'
              : 'The statement reads more tables or subqueries than the rules look at. Look at its plan with EXPLAIN.',
        }),
        'sampled',
      )
    }
    return answer(withTables(shape, cost, wanted, await readTables(session, wanted)), 'live')
  })
}
