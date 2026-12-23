import type { FailureKind } from '@exponetdb/contracts'

/**
 * What to do after an operation that is not a migration did not pass its
 * verification, or stopped before it. The catalog's texts for these codes
 * speak of `verify.sql`, a resume plan and a forward fix: a backup, a restore
 * drill or a node change has none of them. Fixed server text, like the
 * catalog's own; what was found is in the operation and its records.
 */

/** Whether a resume plan, `verify.sql` and a forward fix exist for operations of this kind. */
export function isMigrationKind(kind: string): boolean {
  return kind.startsWith('migration.') || kind.startsWith('ledger.')
}

/** Giving a stopped migration up runs nothing of the bundle: a resume and a forward fix do not fit it. */
export const GIVE_UP_KIND = 'migration.give_up'

const GIVE_UP_AGAIN =
  'Look at the state of the migration (migration_status). If it still counts as stopped part-way, plan giving it up again.'

const FAILED: Readonly<Record<string, string>> = {
  'restore.drill':
    'The restore drill did not pass: the restore did not finish, its end was not seen, a check of the copy failed, or the copy could not be discarded. The running databases and the backup were not changed. The restores of the cluster show the checks (Web App, or CLI: restore list --json). Correct the cause; discard the copy if it is still there (CLI: restore discard); then plan a new drill.',
  'restore.execute':
    'Do not use the restored copy: the restore did not finish, its end was not seen, or a check failed. The running databases and the backup were not changed. The restores of the cluster show the checks (Web App, or CLI: restore list --json). Correct the cause, discard this copy (CLI: restore discard), then plan the restore again.',
  'restore.discard':
    'The restored copy may still be on its server and take up space there. The running databases and the backups were not changed. Check that the node is online, then plan the discard again.',
  'backup.run':
    'Do not count on this backup: its run failed or its end was not seen, the list of the repository does not show it, or it is much smaller than the one before it. Earlier backups were not changed. The backup runs of the cluster and the log of the backup engine on the server show more. Check that no backup is still running, correct the cause, then plan a new backup run.',
}

/** The check did not finish and the operation still holds the cluster. */
const NOT_CHECKED: Readonly<Record<string, string>> = {
  'restore.drill':
    'The checks of the restore drill did not finish, so it proves nothing. The running databases and the backup were not changed. A person ends this operation (force-release). A few minutes later the copy can be discarded if it is still on its server (CLI: restore discard); then plan a new drill.',
  'restore.execute':
    'The checks of the restored copy did not finish: do not use it. The running databases and the backup were not changed. A person ends this operation (force-release). A few minutes later the copy can be discarded (CLI: restore discard); then plan the restore again.',
  'backup.run':
    'The check of the new backup did not finish, so do not count on it yet. A person retries the verification of the operation (Web App or CLI): no second backup starts.',
}

/** The check did not finish, and a person has ended the operation since. */
const ENDED_UNCHECKED: Readonly<Record<string, string>> = {
  'restore.drill':
    'The checks of the restore drill did not finish, so it proves nothing. The running databases and the backup were not changed. If the copy is still on its server, discard it (CLI: restore discard; possible a few minutes after the operation ended). Then plan a new drill.',
  'restore.execute':
    'The checks of the restored copy did not finish: do not use it. The running databases and the backup were not changed. Discard the copy (CLI: restore discard; possible a few minutes after the operation ended), then plan the restore again.',
  'backup.run':
    'The check of the new backup did not finish: do not count on it. Refresh the backup list and verify the backup, or plan a new backup run.',
}

/** The only thing a give-up executes is dropping the index; it waits for a lock like nothing else. */
const GIVE_UP_NOT_DONE: Readonly<Record<string, string>> = {
  MIGRATION_EXECUTION_FAILED:
    'The INVALID index could not be dropped, and nothing else was changed: the migration still counts as stopped part-way. Settle the cause and plan giving it up again, or plan it with cleanup: false to leave the index.',
  MIGRATION_LOCK_TIMEOUT:
    'Another session held a lock, and nothing was changed: the migration still counts as stopped part-way. Plan giving it up again at a quieter time, or with cleanup: false to leave the INVALID index.',
}

/**
 * The next step after `VERIFICATION_FAILED` or `VERIFICATION_ERROR`, or
 * undefined where the catalog's own text fits: a migration, or another code.
 * An unfinished check needs another step once a person ended the operation.
 */
export function verificationAdvice(
  kind: string,
  errorCode: string | null,
  state: string,
): string | undefined {
  if (kind === GIVE_UP_KIND && errorCode !== null && Object.hasOwn(GIVE_UP_NOT_DONE, errorCode))
    return GIVE_UP_NOT_DONE[errorCode]
  if (kind === GIVE_UP_KIND && errorCode === 'VERIFICATION_FAILED')
    return `The check afterwards did not confirm that the migration is given up. ${GIVE_UP_AGAIN}`
  if (kind === GIVE_UP_KIND && errorCode === 'VERIFICATION_ERROR')
    return state === 'needs_attention'
      ? 'The check afterwards could not finish. A person retries the verification of the operation (Web App or CLI): it only reads.'
      : `The check afterwards could not finish and the operation has ended. ${GIVE_UP_AGAIN}`
  if (isMigrationKind(kind)) return undefined
  if (errorCode === 'VERIFICATION_FAILED')
    return (
      FAILED[kind] ??
      'It ran, but the check afterwards did not confirm the result. Nothing is rolled back and nothing runs again by itself. Look at what the operation changed, correct the cause, then plan it again.'
    )
  if (errorCode !== 'VERIFICATION_ERROR') return undefined
  return state === 'needs_attention'
    ? (NOT_CHECKED[kind] ??
        'It ran, but the check afterwards could not finish, so the result is not confirmed. Nothing runs again by itself: a person looks at what the operation changed and decides how it ends (Web App or CLI).')
    : (ENDED_UNCHECKED[kind] ??
        'It ran, but the check afterwards could not finish, so the result is not confirmed. The operation has ended. Look at what it changed before you plan it again.')
}

/** The statement a migration stopped at outside a transaction, as `migrations[]` of the operation shows it. */
export interface StoppedStatement {
  readonly statementIndex: number | null
  /** The condition name of its SQLSTATE (`unique_violation`), never PostgreSQL's message. */
  readonly condition?: string | undefined
  readonly failureKind?: FailureKind | undefined
}

/** Conditions whose way forward is another than the one of their kind. */
const BEFORE_RESUME_OF: Readonly<Record<string, string>> = {
  unique_violation:
    'Some rows share a value that must be unique: a resume fails until they are corrected, and no other migration can be planned here until this one is finished or given up. Find them with GROUP BY over the columns of the index.',
  duplicate_table:
    'Something of that name is already there, and neither a resume nor giving up removes it. A person looks at it first and drops or renames it (an INVALID index of an earlier attempt is dropped).',
  query_canceled:
    'It ran longer than the time limit of its migration. A resume has the same limit, so it helps only when the server has less to do then; otherwise report it to your human.',
  insufficient_privilege:
    'The execution role lacks a right. A person with the rights of the owner grants it first.',
}

/** What has to happen before a resume can succeed, by the kind of the failure. */
const BEFORE_RESUME: Readonly<Record<FailureKind, string>> = {
  data: 'The rows that are there do not allow the change, so a resume fails again until they are corrected. No other migration can be planned here until this one is finished or given up, so the application or a person corrects the rows.',
  definition:
    'The statement does not fit the database as it is, so a resume without another change fails the same way.',
  environment:
    'The server could not do it (space, memory or another limit). An administrator settles that first.',
  transient: 'It met a lock, a conflict or a lost connection, so a resume can succeed.',
  unknown: 'Find out from the condition and the statement why it failed, and settle that first.',
}

/**
 * A migration outside a transaction stopped at a failed statement. The catalog's text of
 * `VERIFICATION_FAILED` says that the change is applied, which is wrong here: the failed
 * statement is the finding, not verify.sql.
 */
export function stoppedAdvice(stopped: StoppedStatement): { message: string; remediation: string } {
  const which =
    stopped.statementIndex === null
      ? 'It stopped'
      : `It stopped at statement ${stopped.statementIndex} (counted from 0)`
  // A lock timeout reports the condition of a time limit too, but its kind is transient.
  const before =
    stopped.condition !== undefined &&
    stopped.failureKind !== 'transient' &&
    Object.hasOwn(BEFORE_RESUME_OF, stopped.condition)
      ? BEFORE_RESUME_OF[stopped.condition]
      : BEFORE_RESUME[stopped.failureKind ?? 'unknown']
  // A resume runs the same text: where that text is wrong, giving up is how the change goes on.
  const next =
    before === BEFORE_RESUME.definition
      ? 'If another change can make the database fit it, a person makes that change and migration_resume_plan finishes it. Otherwise give it up (migration_resume_plan with giveUp: true; what finished stays). Then plan it again with a corrected text or, if it is already applied on another target (its text is fixed then), write a new migration.'
      : 'Then finish it: migration_resume_plan (cleanup: true rebuilds the INVALID index of a failed build). If the change is no longer wanted: giveUp: true, which removes an INVALID index it built; what finished stays. What your human has already decided is enough to plan either.'
  return {
    message: `${which}, outside a transaction${stopped.condition === undefined ? '' : ` (${stopped.condition})`}. What ran before that stays applied; the change is not complete.`,
    remediation: `${before} ${next}`,
  }
}

/** What a run itself says about its end (`gate.pieces`), where that has words of its own. */
export const PIECES_ENDED_BY = ['stopped', 'paused_too_long', 'too_many', 'schema_changed'] as const

/** Why a data change in pieces ended early (ADR-0049); `other` names the code its migration carries. */
export interface EndedPieces {
  readonly why: (typeof PIECES_ENDED_BY)[number] | 'other'
  readonly code: string
  /** Whether a piece had finished: then a rest is left. */
  readonly partial: boolean
}

const REASON = {
  stopped: 'stopped_on_request',
  paused_too_long: 'paused_too_long',
  too_many: 'too_many_pieces',
} as const

/** A data change in pieces that ended before its last piece: what is true now, and what next. */
export function endedPiecesAdvice(e: EndedPieces): {
  message: string
  remediation: string
  reason?: string
} {
  const where = e.partial ? 'between two pieces' : 'before its first piece'
  if (e.why === 'schema_changed' && !e.partial) {
    return {
      message:
        'The table had no rows, and the schema of the database was changed meanwhile, so the migration is not recorded as applied.',
      remediation:
        'Find out who changed the schema (drift_check), then plan the migration again. Nothing is left to resume.',
      reason: 'schema_changed',
    }
  }
  if (e.why === 'schema_changed') {
    return {
      message:
        'Every row is done, but the schema of the database was changed meanwhile, so the migration is not recorded as applied.',
      remediation:
        'Find out who changed the schema (drift_check) and settle it. Then plan a resume (migration_resume_plan): it has no row left to change and records the migration. Until then no other migration of this database can be planned.',
      reason: 'schema_changed',
    }
  }
  return {
    message:
      e.why === 'stopped'
        ? `It was stopped on request, ${where}.`
        : e.why === 'paused_too_long'
          ? `It was paused for more than 24 hours, so it ended ${where}.`
          : e.why === 'too_many'
            ? 'It reached the largest number of pieces of one run, and ended between two pieces. Nothing is wrong with the change.'
            : e.code === 'MIGRATION_LOCK_TIMEOUT'
              ? `Somebody else held a row or a table that it needed, so it ended ${where}. Nothing is broken.`
              : `It could not go on (${e.code}) and ended ${where}.`,
    remediation: !e.partial
      ? 'Nothing was changed, and nothing is left to resume. Plan it again if it is still wanted.'
      : e.code === 'MIGRATION_STATEMENT_FORBIDDEN'
        ? 'The finished pieces stay and are not undone. This text may no longer run, so it cannot be resumed: give the migration up (migration_resume_plan with giveUp: true), then write a new one for the rest. Until then no other migration of this database can be planned.'
        : 'The finished pieces stay and are not undone. Plan a resume to change the rest (migration_resume_plan), or give the migration up (giveUp: true). Until then no other migration of this database can be planned.',
    ...(e.why === 'other' ? {} : { reason: REASON[e.why] }),
  }
}

/**
 * A plan of several migrations that ended between two of them: some are applied, the others took
 * no effect or never started. Nothing is half done, so there is nothing to resume.
 */
export const ENDED_BETWEEN_MIGRATIONS = {
  message:
    'The plan ended between two migrations: the applied ones stay, the others took no effect.',
  remediation:
    'migrations[] shows how each ended (errorCode; condition, gate and nextSteps where there are any). Settle that cause first. An applied one whose verification failed needs a corrected verify.sql (a verify revision, then migration_verify) or a forward fix. Then plan the ones that were not applied; the applied ones are not planned again.',
} as const

/** The next step for a finding that blocks a resume plan (`migration.resume`). */
const RESUME_FINDING_REMEDIATION: Readonly<Record<string, string>> = {
  resume_cleanup_required:
    'Call migration_resume_plan again with cleanup: true: it removes the INVALID index and builds it again. Correct the cause of the first failure before you apply it.',
  resume_readback_ambiguous:
    'Do not plan it again: a person looks at the target and decides whether the statement took effect. An index of that name that is not proven to come from the statement is in the way: once it is dropped or renamed, the resume can be planned. Giving the migration up (giveUp: true) stays possible.',
  statement_forbidden:
    'The rest of the migration holds a statement that may not run. Report it to your human.',
}

/** What to do about a finding that blocks a resume plan, and whose move it is. */
export function resumeFindingStep(
  rule: string,
): { readonly kind: 'replan' | 'ask_human'; readonly remediation: string } | undefined {
  const remediation = Object.hasOwn(RESUME_FINDING_REMEDIATION, rule)
    ? RESUME_FINDING_REMEDIATION[rule]
    : undefined
  return remediation === undefined
    ? undefined
    : { kind: rule === 'resume_cleanup_required' ? 'replan' : 'ask_human', remediation }
}
