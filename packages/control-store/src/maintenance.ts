import type { ProcessInstanceId } from '@exponetdb/kernel'
import type { Queryable } from './store.ts'

/**
 * Leases for the worker's background maintenance tasks (partition upkeep,
 * checkpoints, verification, retention). A task runs on one worker at a time:
 * it is claimed with `FOR UPDATE SKIP LOCKED` and a lease; a crashed worker's
 * lease expires and another worker runs the task at its next due time. Tasks
 * are idempotent, so a repeated run after a lost lease is harmless.
 */
const TASK = /^[a-z][a-z0-9_.]{0,63}$/

export function checkTaskName(task: string): string {
  if (!TASK.test(task)) {
    throw new Error('task names are static identifiers')
  }
  return task
}

/** Registers task rows (idempotent); new tasks are due immediately. */
export async function registerTasks(q: Queryable, tasks: readonly string[]): Promise<void> {
  await q.query(
    'maintenance.register',
    `INSERT INTO control.maintenance_tasks (task) SELECT unnest($1::text[]) ON CONFLICT (task) DO NOTHING`,
    [tasks.map(checkTaskName)],
  )
}

/** Claims the most overdue due task among `tasks`, or undefined. */
export async function claimDueTask(
  q: Queryable,
  owner: ProcessInstanceId,
  tasks: readonly string[],
  leaseSeconds: number,
): Promise<string | undefined> {
  const { rows } = await q.query(
    'maintenance.claim',
    `WITH due AS (
       SELECT task FROM control.maintenance_tasks
        WHERE task = ANY($1::text[]) AND next_run_at <= clock_timestamp()
          AND (lease_expires_at IS NULL OR lease_expires_at < clock_timestamp())
        ORDER BY next_run_at, task LIMIT 1 FOR UPDATE SKIP LOCKED)
     UPDATE control.maintenance_tasks t
        SET lease_owner = $2, lease_expires_at = clock_timestamp() + make_interval(secs => $3),
            last_started_at = clock_timestamp()
       FROM due WHERE t.task = due.task
     RETURNING t.task`,
    [tasks.map(checkTaskName), owner, leaseSeconds],
  )
  return rows[0]?.text('task')
}

/**
 * Extends the lease of a task this owner is running (STB-08): a task that runs longer than its
 * lease is not claimed and run a second time by another worker while its owner still lives.
 * `false` means the lease was lost meanwhile.
 */
export async function renewTask(
  q: Queryable,
  task: string,
  owner: ProcessInstanceId,
  leaseSeconds: number,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'maintenance.renew',
    `UPDATE control.maintenance_tasks
        SET lease_expires_at = clock_timestamp() + make_interval(secs => $3)
      WHERE task = $1 AND lease_owner = $2 AND lease_expires_at > clock_timestamp()`,
    [checkTaskName(task), owner, leaseSeconds],
  )
  return rowCount === 1
}

/** Tasks a worker holds the lease of and started more than `budgetSeconds(task)` ago (STB-08). */
export async function overdueTasks(
  q: Queryable,
  budgetSeconds: (task: string) => number,
): Promise<string[]> {
  const { rows } = await q.query(
    'maintenance.running',
    `SELECT task, extract(epoch FROM clock_timestamp() - last_started_at)::float8 AS running
       FROM control.maintenance_tasks WHERE lease_owner IS NOT NULL AND last_started_at IS NOT NULL`,
  )
  return rows.flatMap((r) => {
    const task = r.text('task')
    const running = r.json('running')
    return typeof running === 'number' && running > budgetSeconds(task) ? [task] : []
  })
}

export type TaskOutcome = 'succeeded' | 'failed' | 'skipped'

/** Ends a run this owner holds; false when the lease was lost meanwhile. */
export async function finishTask(
  q: Queryable,
  task: string,
  owner: ProcessInstanceId,
  outcome: TaskOutcome,
  reason: string | null,
  nextRunInSeconds: number,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'maintenance.finish',
    `UPDATE control.maintenance_tasks
        SET lease_owner = NULL, lease_expires_at = NULL, last_finished_at = clock_timestamp(),
            last_outcome = $3, last_reason = $4,
            consecutive_failures = CASE WHEN $3 = 'failed' THEN consecutive_failures + 1 ELSE 0 END,
            next_run_at = clock_timestamp() + make_interval(secs => $5)
      WHERE task = $1 AND lease_owner = $2`,
    [checkTaskName(task), owner, outcome, reason, nextRunInSeconds],
  )
  return rowCount === 1
}

/** Releases every lease of `owner` without recording a run (graceful shutdown). */
export async function releaseTasks(q: Queryable, owner: ProcessInstanceId): Promise<number> {
  const { rowCount } = await q.query(
    'maintenance.release',
    `UPDATE control.maintenance_tasks SET lease_owner = NULL, lease_expires_at = NULL WHERE lease_owner = $1`,
    [owner],
  )
  return rowCount
}

export interface TaskState {
  readonly task: string
  readonly lastOutcome: TaskOutcome | null
  readonly lastReason: string | null
  readonly lastFinishedAt: Date | null
  readonly consecutiveFailures: number
  readonly nextRunAt: Date
}

export async function taskStates(q: Queryable): Promise<TaskState[]> {
  const { rows } = await q.query(
    'maintenance.states',
    `SELECT task, last_outcome, last_reason, last_finished_at, consecutive_failures, next_run_at
       FROM control.maintenance_tasks WHERE NOT starts_with(task, $1) ORDER BY task`,
    [MARK],
  )
  return rows.map((r) => {
    const outcome = r.textOrNull('last_outcome')
    return {
      task: r.text('task'),
      lastOutcome:
        outcome === 'succeeded' || outcome === 'failed' || outcome === 'skipped' ? outcome : null,
      lastReason: r.textOrNull('last_reason'),
      lastFinishedAt: r.dateOrNull('last_finished_at'),
      consecutiveFailures: r.int('consecutive_failures'),
      nextRunAt: r.date('next_run_at'),
    }
  })
}

/**
 * Marks: facts a task found that must outlive its next run, whose outcome replaces the last one.
 * A mark is a row of the same table under a name no task has. Nobody claims it, and it is never
 * due: a release that does not know marks reads a task with a far next run.
 */
const MARK = 'mark.'

export interface Mark {
  readonly name: string
  readonly reason: string
  /** When it was set and not settled since. */
  readonly setAt: Date
  /** When it was last set again. */
  readonly confirmedAt: Date
}

/** Sets a mark at the database's time, or confirms one that stands; since when it stands. */
export async function setMark(q: Queryable, name: string, reason: string): Promise<Date> {
  const { rows } = await q.query(
    'maintenance.mark.set',
    `INSERT INTO control.maintenance_tasks AS m
            (task, next_run_at, last_started_at, last_finished_at, last_outcome, last_reason)
     SELECT $1, t.now + interval '100 years', t.now, t.now, 'failed', $2
       FROM (SELECT clock_timestamp() AS now) t
     ON CONFLICT (task) DO UPDATE
       SET last_started_at = CASE WHEN m.last_outcome = 'failed' THEN m.last_started_at
                                  ELSE excluded.last_started_at END,
           last_finished_at = excluded.last_finished_at, last_outcome = 'failed',
           last_reason = excluded.last_reason
     RETURNING last_started_at`,
    [checkTaskName(`${MARK}${name}`), reason],
  )
  const setAt = rows[0]?.date('last_started_at')
  if (setAt === undefined) throw new Error('the mark was not written')
  return setAt
}

/** Settles marks last set before `before`; how many stood. */
export async function settleMarks(
  q: Queryable,
  names: readonly string[],
  before: Date,
): Promise<number> {
  const { rowCount } = await q.query(
    'maintenance.mark.settle',
    `UPDATE control.maintenance_tasks
        SET last_outcome = 'succeeded', last_reason = NULL, last_finished_at = clock_timestamp()
      WHERE task = ANY ($1::text[]) AND last_outcome = 'failed' AND last_finished_at < $2::timestamptz`,
    [names.map((name) => checkTaskName(`${MARK}${name}`)), before.toISOString()],
  )
  return rowCount
}

/** The marks that stand and whose names begin with `prefix`, oldest first. */
export async function readMarks(q: Queryable, prefix: string): Promise<Mark[]> {
  const { rows } = await q.query(
    'maintenance.mark.read',
    `SELECT task, last_reason, last_started_at, last_finished_at FROM control.maintenance_tasks
      WHERE starts_with(task, $1) AND last_outcome = 'failed' ORDER BY last_started_at, task`,
    [`${MARK}${prefix}`],
  )
  return rows.map((r) => ({
    name: r.text('task').slice(MARK.length),
    reason: r.text('last_reason'),
    setAt: r.date('last_started_at'),
    confirmedAt: r.date('last_finished_at'),
  }))
}

/**
 * Makes a task due now unless a run of it started after `since`. While one is running the request
 * has no effect (its end sets the next run), so ask again as long as the need lasts.
 */
export async function makeTaskDue(q: Queryable, task: string, since: Date): Promise<void> {
  await q.query(
    'maintenance.make_due',
    `UPDATE control.maintenance_tasks SET next_run_at = LEAST(next_run_at, clock_timestamp())
      WHERE task = $1 AND (last_started_at IS NULL OR last_started_at < $2::timestamptz + interval '1 millisecond')`,
    [checkTaskName(task), since.toISOString()],
  )
}
