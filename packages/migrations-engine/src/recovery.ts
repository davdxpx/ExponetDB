import type { Tx } from '@exponetdb/control-store'
import { readPlan } from '@exponetdb/operations'
import type { PlanContent } from './content.ts'

/**
 * The operation a re-verification of `migrationId` recovers (TC-005, MIG-01):
 * the one in `needs_attention` that holds the target's schema domain and
 * concerns that migration (it applied it, resumed it or verified it). The
 * plan names it, so the person who accepts the plan sees which operation it
 * closes; the worker closes it in the transaction that takes the domain
 * ([operations-engine.md §4.1](../../../exponetdb-docs/02-control-plane/operations-engine.md#41-state-machine)).
 * Another migration's operation is not touched: it keeps the target until
 * its own recovery.
 */
export async function stuckOperationOf(
  tx: Pick<Tx, 'query'>,
  targetId: string,
  migrationId: string,
): Promise<string | undefined> {
  const held = await tx.query(
    'migrations.recovery.stuck',
    `SELECT o.operation_id, o.plan_id
       FROM operations.operation_locks l
       JOIN operations.operations o ON o.operation_id = l.operation_id
      WHERE l.domain_key = $1 AND o.state = 'needs_attention' AND o.plan_id IS NOT NULL`,
    [`target:${targetId}:schema`],
  )
  for (const row of held.rows) {
    const plan = await readPlan(tx, row.text('plan_id'))
    const content = plan?.body['content'] as
      | { migrationId?: unknown; migrations?: readonly { migrationId?: unknown }[] }
      | undefined
    const ids = [content?.migrationId, ...(content?.migrations ?? []).map((m) => m.migrationId)]
    if (ids.includes(migrationId)) return row.text('operation_id')
  }
  return undefined
}

/**
 * What the progress of a resume carries (its `gate`) until right before the
 * first thing it does to the target. When its worker or its session is lost
 * earlier, this proves that nothing ran; an operation of a version that did
 * not write it proves nothing.
 */
export const NOTHING_RAN = { ran: 'nothing' } as const

/**
 * SQL: whether operation `o` did nothing to its target. True when the engine
 * itself found so, for example because a binding refused it, and it never
 * needed attention or a reconciliation: a person who releases a stuck
 * operation may state "not applied" about one whose session was lost. True
 * also for a resume whose progress still carries {@link NOTHING_RAN}.
 */
export const didNothing = (o: string) => `(
  (${o}.state = 'failed' AND ${o}.apply_outcome IN ('not_started', 'not_applied')
   AND NOT EXISTS (SELECT FROM operations.operation_events n
                    WHERE n.operation_id = ${o}.operation_id
                      AND n.to_state IN ('needs_attention', 'needs_reconciliation')))
  OR EXISTS (SELECT FROM migrations.operation_migrations nr
              WHERE nr.operation_id = ${o}.operation_id
                AND nr.gate @> '${JSON.stringify(NOTHING_RAN)}'::jsonb))`

/** What the progress row of a `migration.give_up` carries (its `gate`) once the start is closed. */
export const GIVEN_UP = { givenUp: true } as const

/**
 * SQL: whether migration `$2` was given up on target `t` after operation `o` ran it, so what `o`
 * left half-done there no longer decides what the bundle may be. Either the engine wrote the row,
 * once the target's own event log said so, or the give-up ended as applied, which a person may
 * also state of one that nobody could look into.
 */
export const givenUpSince = (o: string, t: string) => `EXISTS (
  SELECT FROM operations.operations g
    JOIN operations.plans gp ON gp.plan_id = g.plan_id AND gp.target_id = ${t}
    JOIN operations.plan_bodies gb ON gb.plan_id = g.plan_id
   WHERE g.kind = 'migration.give_up' AND strpos(gb.body, '"migrationId":"' || $2 || '"') > 0
     AND (g.apply_outcome = 'applied'
          OR EXISTS (SELECT FROM migrations.operation_migrations gm
                      WHERE gm.operation_id = g.operation_id AND gm.migration_id = $2
                        AND gm.gate @> '${JSON.stringify(GIVEN_UP)}'::jsonb))
     AND (SELECT max(e.event_id) FROM operations.operation_events e
           WHERE e.operation_id = g.operation_id AND e.to_state = 'running')
       > (SELECT max(e.event_id) FROM operations.operation_events e
           WHERE e.operation_id = ${o}.operation_id AND e.to_state = 'running'))`

/**
 * The operation that worked last on a non-transactional migration of a
 * target: the newest apply or resume of it that ran, in the order of the
 * Control Store's own events. The target's event log cannot answer that: it
 * is data of the managed database (VC-106), and an operation whose session
 * was lost may have written nothing to it.
 *
 * Passed over is an operation that did nothing ({@link didNothing}). `except`
 * is the operation that asks.
 */
export async function lastAttemptOf(
  q: Pick<Tx, 'query'>,
  target: { readonly targetId: string; readonly generation: number },
  migrationId: string,
  except: string | null = null,
): Promise<string | undefined> {
  const attempts = await q.query(
    'migrations.recovery.attempts',
    `SELECT o.operation_id, o.plan_id
       FROM operations.operations o
       JOIN operations.plans p ON p.plan_id = o.plan_id
       JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
       JOIN LATERAL (SELECT max(e.event_id) AS id FROM operations.operation_events e
                      WHERE e.operation_id = o.operation_id AND e.to_state = 'running') ran
         ON ran.id IS NOT NULL
      WHERE o.kind IN ('migration.apply', 'migration.resume') AND p.target_id = $1
        AND strpos(b.body, $2) > 0
        AND o.operation_id IS DISTINCT FROM $3
        AND NOT ${didNothing('o')}
      ORDER BY ran.id DESC`,
    [target.targetId, `"${migrationId}"`, except],
  )
  for (const row of attempts.rows) {
    const content = (await readPlan(q, row.text('plan_id')))?.body['content'] as
      | Partial<PlanContent>
      | undefined
    if (
      content?.target?.generation === target.generation &&
      content.migrations?.some((m) => m.migrationId === migrationId)
    ) {
      return row.text('operation_id')
    }
  }
  return undefined
}
