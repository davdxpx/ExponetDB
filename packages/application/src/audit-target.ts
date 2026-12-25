/**
 * The database an audit event is about (audit.md §5).
 *
 * The operation kinds whose plan stores one database and works on that one only. Every other kind
 * stays with the readers of the whole log, a kind this list does not know included. A test holds
 * the list against all operation kinds of the contracts, so a new kind is sorted when it is added.
 */
export const ONE_DATABASE_KINDS = [
  'connections.cancel',
  'connections.terminate',
  'drift.accept',
  'ledger.reconcile',
  'migration.apply',
  'migration.baseline',
  'migration.give_up',
  'migration.resume',
  'migration.rollback',
  'migration.verify',
  'target.decommission',
  'target.register',
  'target.resume',
  'target.suspend',
] as const

/**
 * SQL over a row of `audit.audit_events`: the database the event names, or for an event without a
 * subject (a plan, its acceptance, approvals, an operation's steps) the one its plan is for. Plans
 * keep their target and are never deleted. `NULL` when the event names something else or several
 * databases, when the kind of its plan is not in {@link ONE_DATABASE_KINDS}, and when its plan and
 * its operation do not belong together.
 */
export const AUDIT_TARGET = `CASE
  WHEN event::jsonb #>> '{changes,targetIds,1}' IS NOT NULL THEN NULL
  WHEN event::jsonb ? 'subject' THEN event::jsonb -> 'subject' ->> 'targetId'
  ELSE (
    SELECT p.target_id FROM operations.plans p
     WHERE p.plan_id = CASE
             WHEN audit_events.operation_id IS NULL THEN audit_events.plan_id
             ELSE (SELECT o.plan_id FROM operations.operations o
                    WHERE o.operation_id = audit_events.operation_id
                      AND o.plan_id = coalesce(audit_events.plan_id, o.plan_id))
           END
       AND p.kind IN (${ONE_DATABASE_KINDS.map((kind) => `'${kind}'`).join(', ')}))
END`
