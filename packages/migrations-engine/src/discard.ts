import { EXDB_HASHED_LOCK_NAMESPACE, type Queryable, type Tx } from '@exponetdb/control-store'
import { readPlan } from '@exponetdb/operations'
import type { PlanContent } from './content.ts'
import { MigrationError } from './errors.ts'
import { didNothing, givenUpSince } from './recovery.ts'
import { revisionsOf, storedStream } from './store.ts'

/**
 * Discarding a pending bundle (maturation F-10; migration-bundles.md "Discarding a pending
 * bundle"): an append-only record that a bundle which failed or was refused will never be
 * applied. Its revisions stay. It is refused while any target of the project has the id in its
 * ledger mirror unreverted (at the target's current generation), while an operation that names
 * it has not finished or an active plan names it, and while an undiscarded bundle depends on it.
 * A newer revision of the same id is pending again.
 */

/** Per migration id of the project: the highest revision a discard covers. */
export async function discardedRevisions(
  q: Queryable,
  projectId: string,
): Promise<ReadonlyMap<string, number>> {
  const { rows } = await q.query(
    'migrations.discards.read',
    `SELECT migration_id, max(revision) AS revision FROM migrations.bundle_discards
      WHERE project_id = $1 GROUP BY migration_id`,
    [projectId],
  )
  return new Map(rows.map((r) => [r.text('migration_id'), r.int('revision')]))
}

/** Whether the newest stored revision of each id is covered by a discard. */
export async function discardedIds(q: Queryable, projectId: string): Promise<ReadonlySet<string>> {
  const discards = await discardedRevisions(q, projectId)
  if (discards.size === 0) return new Set()
  const { rows } = await q.query(
    'migrations.discards.newest',
    `SELECT migration_id, max(revision) AS revision FROM migrations.bundle_revisions
      WHERE project_id = $1 AND migration_id = ANY($2::text[]) GROUP BY migration_id`,
    [projectId, [...discards.keys()]],
  )
  return new Set(
    rows
      .filter((r) => r.int('revision') <= (discards.get(r.text('migration_id')) ?? 0))
      .map((r) => r.text('migration_id')),
  )
}

export interface DiscardResult {
  readonly migrationId: string
  readonly revision: number
  readonly status: 'discarded' | 'unchanged'
  readonly discardedAt: string
}

export async function discardBundle(
  tx: Tx,
  input: {
    readonly projectId: string
    readonly migrationId: string
    readonly identityId: string
    readonly reason: string | null
  },
): Promise<DiscardResult> {
  const { projectId, migrationId } = input
  // One discard decision per project at a time, and none while a plan of the project is being
  // made (planners hold the same key shared, review REV-MIG P2-2): a plan either committed before
  // (and is seen as in_use) or reads this discard.
  await tx.query(
    'migrations.discards.lock',
    `SELECT pg_advisory_xact_lock(${EXDB_HASHED_LOCK_NAMESPACE}, hashtext($1))`,
    [discardLockKey(projectId)],
  )
  const newest = (await revisionsOf(tx, projectId, migrationId))[0]
  if (newest === undefined) throw new MigrationError('NOT_FOUND')
  const covered = (await discardedRevisions(tx, projectId)).get(migrationId) ?? 0
  if (covered >= newest.revision) {
    const { rows } = await tx.query(
      'migrations.discards.existing',
      `SELECT discarded_at FROM migrations.bundle_discards
        WHERE project_id = $1 AND migration_id = $2 AND revision = $3`,
      [projectId, migrationId, covered],
    )
    return {
      migrationId,
      revision: covered,
      status: 'unchanged',
      discardedAt: (rows[0]?.date('discarded_at') ?? new Date()).toISOString(),
    }
  }
  const applied = await tx.query(
    'migrations.discards.applied',
    `SELECT m.target_id FROM migrations.ledger_mirror m
       JOIN registry.targets t ON t.target_id = m.target_id AND t.generation = m.generation
      WHERE t.project_id = $1 AND m.migration_id = $2 AND m.reverted_at IS NULL
      ORDER BY 1`,
    [projectId, migrationId],
  )
  if (applied.rows.length > 0) {
    throw new MigrationError('MIGRATION_BUNDLE_NOT_DISCARDABLE', {
      migrationId,
      reason: 'applied',
      targetIds: applied.rows.map((r) => r.text('target_id')).slice(0, 20),
    })
  }
  // A non-transactional bundle that stopped part-way has no ledger row, but statements of it took
  // effect and the target is blocked until it is resumed or given up (review REV-MIG P2-1). Per target the newest
  // attempt that ran decides, in the order they ran; one that did nothing changed nothing about it.
  const attempts = await tx.query(
    'migrations.discards.partial',
    `SELECT p.target_id, om.apply_outcome, o.plan_id, ${didNothing('o')} AS did_nothing,
            ${givenUpSince('o', 'p.target_id')} AS given_up
       FROM migrations.operation_migrations om
       JOIN operations.operations o ON o.operation_id = om.operation_id
       JOIN operations.plans p ON p.plan_id = o.plan_id
       JOIN registry.targets t ON t.target_id = p.target_id
       JOIN LATERAL (SELECT max(e.event_id) AS id FROM operations.operation_events e
                      WHERE e.operation_id = o.operation_id AND e.to_state = 'running') ran
         ON ran.id IS NOT NULL
      WHERE t.project_id = $1 AND om.migration_id = $2
      ORDER BY ran.id DESC`,
    [projectId, migrationId],
  )
  const partial = new Map<string, boolean>()
  for (const r of attempts.rows) {
    const targetId = r.text('target_id')
    if (partial.has(targetId)) continue
    if (r.bool('given_up')) {
      partial.set(targetId, false)
      continue
    }
    const outcome = r.text('apply_outcome')
    if (outcome === 'not_started') {
      // Not reached in its plan, or lost before anyone could look: only a non-transactional
      // bundle, which is alone in its plan, may then have left something.
      if (r.bool('did_nothing') || !(await outsideTransaction(tx, r.text('plan_id')))) continue
    }
    partial.set(targetId, ['partially_applied', 'unknown', 'not_started'].includes(outcome))
  }
  const stuck = [...partial]
    .filter(([, stopped]) => stopped)
    .map(([targetId]) => targetId)
    .sort()
  if (stuck.length > 0) {
    throw new MigrationError('MIGRATION_BUNDLE_NOT_DISCARDABLE', {
      migrationId,
      reason: 'partially_applied',
      targetIds: stuck.slice(0, 20),
    })
  }
  const quoted = `"${migrationId}"`
  const inFlight = await tx.query(
    'migrations.discards.in_flight',
    `SELECT p.plan_id FROM operations.plans p
       JOIN operations.plan_bodies b ON b.plan_id = p.plan_id
       LEFT JOIN operations.operations o ON o.plan_id = p.plan_id
      WHERE strpos(b.body, $1) > 0
        AND ((p.state = 'active' AND p.expires_at > clock_timestamp())
             OR o.state IN ('awaiting_approval', 'queued', 'running', 'verifying',
                            'needs_reconciliation', 'needs_attention'))
      ORDER BY 1 LIMIT 20`,
    [quoted],
  )
  if (inFlight.rows.length > 0) {
    throw new MigrationError('MIGRATION_BUNDLE_NOT_DISCARDABLE', {
      migrationId,
      reason: 'in_use',
      planIds: inFlight.rows.map((r) => r.text('plan_id')),
    })
  }
  const discarded = await discardedIds(tx, projectId)
  const dependents = [...(await storedStream(tx, projectId))]
    .filter(
      ([id, s]) => id !== migrationId && !discarded.has(id) && s.dependsOn.includes(migrationId),
    )
    .map(([id]) => id)
    .sort()
  if (dependents.length > 0) {
    throw new MigrationError('MIGRATION_BUNDLE_NOT_DISCARDABLE', {
      migrationId,
      reason: 'dependents',
      migrationIds: dependents.slice(0, 20),
    })
  }
  const { rows } = await tx.query(
    'migrations.discards.insert',
    `INSERT INTO migrations.bundle_discards (project_id, migration_id, revision, discarded_by, reason)
     VALUES ($1, $2, $3, $4, $5) RETURNING discarded_at`,
    [projectId, migrationId, newest.revision, input.identityId, input.reason],
  )
  return {
    migrationId,
    revision: newest.revision,
    status: 'discarded',
    discardedAt: (rows[0]?.date('discarded_at') ?? new Date()).toISOString(),
  }
}

async function outsideTransaction(tx: Tx, planId: string): Promise<boolean> {
  const content = (await readPlan(tx, planId))?.body['content'] as Partial<PlanContent> | undefined
  return content?.execution?.mode !== 'transactional'
}

/** When the discard covering `revision` of an id was recorded. */
export async function discardedAt(
  q: Queryable,
  projectId: string,
  migrationId: string,
  revision: number,
): Promise<string> {
  const { rows } = await q.query(
    'migrations.discards.at',
    `SELECT discarded_at FROM migrations.bundle_discards
      WHERE project_id = $1 AND migration_id = $2 AND revision = $3`,
    [projectId, migrationId, revision],
  )
  const at = rows[0]?.date('discarded_at')
  if (at === undefined) throw new MigrationError('INTERNAL')
  return at.toISOString()
}

export function discardLockKey(projectId: string): string {
  return `bundle-discard/${projectId}`
}

/** Planners: hold the project's discard lock shared until the plan commits (REV-MIG P2-2). */
export async function holdDiscardLockShared(tx: Tx, projectId: string): Promise<void> {
  await tx.query(
    'migrations.discards.lock_shared',
    `SELECT pg_advisory_xact_lock_shared(${EXDB_HASHED_LOCK_NAMESPACE}, hashtext($1))`,
    [discardLockKey(projectId)],
  )
}

/** The binding a discard after planning changes: checked at accept and at execution start. */
export async function discardedBindings(
  q: Queryable,
  content: Pick<PlanContent, 'projectId' | 'migrations'>,
): Promise<{ binding: string; actual: string; hint: string }[]> {
  const discards = await discardedRevisions(q, content.projectId)
  const hit = content.migrations.find((m) => m.revision <= (discards.get(m.migrationId) ?? 0))
  return hit === undefined
    ? []
    : [
        {
          binding: 'content',
          actual: 'discarded',
          hint: `${hit.migrationId} revision ${hit.revision} was discarded after this plan was made.`,
        },
      ]
}
