import {
  looksOnlyForNulls,
  PIECE_KEY_TYPES,
  type PieceCode,
  type PieceForm,
  type PieceProblem,
  type PieceTable,
  type SupportedMajor,
} from '@exponetdb/postgres/parser'
import type { LintRuleId } from './rules.ts'

/**
 * A data change in pieces ([ADR-0049](../../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)):
 * why it is refused, each time with the way that works, and what a person has to know before
 * approving it.
 */
export interface PieceFinding {
  readonly rule: Extract<LintRuleId, `pieces_${string}`>
  readonly message: string
  readonly remediation?: string
  readonly file?: 'up.sql' | 'verify.sql'
  readonly factsUnavailable?: boolean
}

/** One run writes at most 20,000 events of at most 10,000 rows each. */
export const PIECES_MAX_ROWS = 200_000_000
const PIECE_ROWS = 10_000

const FORM = 'WHERE id > $1 AND id <= $2 AND …'

const PROBLEMS: Readonly<Record<PieceProblem, readonly [message: string, way: string]>> = {
  parameters: [
    'It needs two parameters of the type of the primary key: smallint, integer, bigint or uuid.',
    'Write PREPARE exponetdb_pieces (bigint, bigint) AS … with the type of the key.',
  ],
  bounds: [
    'The two bounds of a piece are missing, stand under OR, or are not written as > $1 and <= $2: a piece could change rows of another one.',
    `Write ${FORM} with the primary key.`,
  ],
  bounds_column: [
    'The two bounds do not compare the same column of the table.',
    `Write ${FORM} with the primary key on the left both times.`,
  ],
  bound_elsewhere: [
    'A bound is used in another place too: what a piece does would depend on how the table is cut.',
    'Use $1 and $2 once each, in the comparison with the primary key.',
  ],
  inner_change: [
    'There is another data change inside it (WITH, or WHERE CURRENT OF): it could not be tied to the rows of a piece.',
    'Keep one UPDATE or DELETE, and put the other change into a migration of its own.',
  ],
  returning: ['RETURNING gives rows back that nobody reads.', 'Remove RETURNING.'],
  sets_key: [
    'It changes the column the table is cut by: a row could move behind a bound and be changed twice or not at all.',
    'Leave the primary key as it is, or change it in one migration of its own.',
  ],
  no_test: [
    'Nothing leaves out the rows that are done: a row could be changed twice.',
    'Add a test with AND for a column that is set: column IS NULL, or column IS DISTINCT FROM a constant with the same constant in SET. When the old value has to be computed with, fill a new column and drop the old one later.',
  ],
  no_condition: [
    'Beside the bounds there is no condition: every row would be deleted.',
    'Add the condition that says which rows go. To empty a table, use TRUNCATE in a migration of its own.',
  ],
  reads_itself: [
    'It reads the table it changes: earlier pieces have already changed those rows, so the result would depend on how the table is cut.',
    'Compute the values into another table first, and read them from there.',
  ],
}

const list = (names: readonly string[]) => names.join(', ')

/** A name of the database, which can hold anything, as one that reads like nothing of ours. */
const quoted = (name: string) => JSON.stringify(name)

/** What is wrong with the statement or its table; empty when the change can run in pieces. */
function refusals(
  form: PieceForm,
  statements: number,
  checks: number,
  table: PieceTable | null | undefined,
  rows: number | null,
  code: PieceCode['against'],
): PieceFinding[] {
  const out: PieceFinding[] = []
  const refuse = (message: string, remediation: string, file: 'up.sql' | 'verify.sql' = 'up.sql') =>
    out.push({ rule: 'pieces_refused', message, remediation, file })
  for (const problem of form.problems) refuse(...PROBLEMS[problem])
  if (statements > 1) {
    refuse(
      'A data change in pieces is the only statement of its migration: another one would have no clear place in the order.',
      'Put the other statements into a migration before or after it.',
    )
  }
  if (checks === 0) {
    refuse(
      'A data change in pieces needs a verify.sql with at least one check: nothing else proves at the end that every row was reached.',
      'Add a check that compares values and is true when no row is left to do.',
      'verify.sql',
    )
  }
  if (table === undefined) return out
  if (table === null) {
    refuse(
      `There is no table ${quoted(form.table.name)} in the search path of the migration.`,
      'Write the table with its schema. A migration that creates it is applied first.',
    )
    return out
  }
  const name = `${table.schema}.${table.name}`
  if (table.relkind === 'p' || table.inherited) {
    refuse(
      `${quoted(name)} is partitioned, or other tables inherit from it: their keys can repeat, and they can have triggers of their own.`,
      'Change each partition by a migration of its own.',
    )
    return out
  }
  if (table.relkind !== 'r') {
    refuse(`${quoted(name)} is not an ordinary table.`, 'Name the table whose rows are to change.')
    return out
  }
  const [key, second] = table.primaryKey
  if (key === undefined || second !== undefined || !PIECE_KEY_TYPES.has(key.type)) {
    refuse(
      `${quoted(name)} has no primary key of one column of type smallint, integer, bigint or uuid. The bounds of the pieces are kept and shown, so a key that can hold customer data is not used.`,
      'Change the rows in one transaction in a quiet hour, or from the application.',
    )
  } else {
    if (form.key !== null && form.key !== key.column) {
      refuse(
        `The bounds compare ${quoted(form.key)}, but the primary key is ${quoted(key.column)}.`,
        `Write ${FORM} with the primary key.`,
      )
    }
    if (form.keyType !== null && form.keyType !== key.type) {
      const [has, is] = [form.keyType, key.type].map((t) => PIECE_KEY_TYPES.get(t))
      refuse(
        `The parameters are ${has}, but the primary key is ${is}.`,
        `Write PREPARE exponetdb_pieces (${is}, ${is}) AS …`,
      )
    }
  }
  if (table.generatedKey) {
    refuse(
      `The primary key of ${quoted(name)} is computed from other columns, so a change of them can move a row behind a bound.`,
      'Change the rows in one transaction.',
    )
  }
  if (table.missingRights !== null && table.missingRights.length > 0) {
    refuse(
      `The execution role lacks ${list(table.missingRights)} on the whole of ${quoted(name)} (USAGE: on its schema): PostgreSQL would refuse to lock the rows of a piece.`,
      'Run it as the owner of the table (execution.role), or grant the right in a migration before it.',
    )
  }
  if (table.rowSecurity) {
    refuse(
      `Row security of ${quoted(name)} holds for the execution role: PostgreSQL would refuse every piece, because rows could be left out without a word.`,
      'Run it as a role with BYPASSRLS, or as the owner of a table without FORCE ROW LEVEL SECURITY.',
    )
  }
  if (table.rules.length > 0) {
    refuse(
      `A rule rewrites the statement: ${list(table.rules.map(quoted))}.`,
      'Drop the rule first, or change the rows in one transaction.',
    )
  }
  const once = table.triggers.filter(
    (t) => !t.perRow && t.schema === table.schema && t.relation === table.name,
  )
  if (once.length > 0) {
    refuse(
      `A trigger of ${quoted(name)} runs once for each statement or sees all its rows at once, so here only those of a piece: ${list(once.map((t) => quoted(t.name)))}.`,
      'Change the rows in one transaction, or make it a trigger for each row.',
    )
  }
  if (!table.linksKnown) {
    refuse(
      'The database has too many tables, views or foreign keys to tell where a change is carried on to.',
      'Change the rows from the application.',
    )
  }
  if (form.verb === 'delete' && table.referencesItself) {
    refuse(
      `${quoted(name)} has a foreign key to itself: deleting works in one statement and fails in pieces.`,
      'Delete in one transaction, or set the reference to null in a migration before it.',
    )
  } else if (table.comesBack !== null) {
    refuse(
      `The foreign key ${quoted(table.comesBack)} carries the change back to ${quoted(name)}: a piece would change rows of other pieces.`,
      'Change the rows in one transaction, or from the application.',
    )
  }
  for (const { what, why, table: read } of code) {
    refuse(
      why === 'unproven' || read === null
        ? `The change runs ${quoted(what)}, and nothing proves that it leaves other rows alone.`
        : what === 'the statement'
          ? `The statement reads ${quoted(read)}, which the change itself changes, directly or through a foreign key or a trigger: a later piece would read other rows.`
          : `The change runs ${quoted(what)}, which reads ${quoted(read)} or adds rows to it, and the change itself changes that table: the result would depend on how the table is cut.`,
      why === 'reads' && what === 'the statement'
        ? 'Compute the values into another table first, and read them from there. When another table of that name is meant, write it with its schema.'
        : why === 'reads'
          ? 'Change the rows in one transaction, or write what it computes into the statement itself. When a function means another table of that name, give it a fixed search path (SET search_path).'
          : 'Write what it computes into the statement itself, or change the rows in one transaction.',
    )
  }
  if (rows !== null && rows > PIECES_MAX_ROWS) {
    refuse(
      `${quoted(name)} has about ${count(rows)} rows; one run covers at most ${count(PIECES_MAX_ROWS)}.`,
      'Split it into several migrations, each with a further condition on the range of the key.',
    )
  }
  return out
}

function count(rows: number): string {
  const [size, unit] = rows >= 1_000_000 ? [1_000_000, ' million'] : [1, '']
  return `${(Math.round((rows / size) * 10) / 10).toLocaleString('en-US')}${unit}`
}

/** What a person has to know before approving the change. */
function effects(
  form: PieceForm,
  rows: number | null,
  code: PieceCode | undefined,
): PieceFinding[] {
  const through = code?.reads ?? []
  const out: PieceFinding[] = []
  const tell = (message: string, remediation: string) =>
    out.push({ rule: 'pieces_effect', message, remediation, file: 'up.sql' })
  const pieces = rows === null ? null : piecesFor(rows)
  tell(
    `This change runs in pieces, each in a transaction of its own${
      rows === null || pieces === null
        ? '. How many rows the table has is not known (it was never analyzed)'
        : `: at least about ${count(pieces)} for about ${count(rows)} rows (an estimate from the table statistics). With a second for each piece and a rest as long, that takes about ${duration(pieces * 2)}; load, locks and smaller pieces make it longer`
    }. Until the end every reader sees rows in the old and in the new form side by side.`,
    'Make sure that every application that reads the table can read both forms.',
  )
  tell(
    'While this runs or is paused, no other migration of this database starts. A stop leaves the finished pieces as they are.',
    'Plan urgent migrations before it. A run that is in the way can be stopped and planned again later: the rows that are done are passed over.',
  )
  if (form.verb === 'update') {
    tell(
      `Rows that are added or changed from the start on are the application's: every insert and every update has to keep ${list(form.sets.map(quoted))} right by itself.`,
      'Let the application, a trigger or a generated column write the new form before this migration runs.',
    )
  } else {
    tell(
      'It deletes the rows that meet the condition when their piece runs, also rows that come to meet it after the approval.',
      'Read the condition once more. A check in verify.sql must leave out rows that can come to meet it later.',
    )
  }
  if (form.usesTime || code?.usesTime === true) {
    tell(
      'It uses the current time, which moves on from piece to piece: the rows do not get one common time, and a limit such as "older than today" moves along.',
      'Write a fixed time when all rows are to have the same.',
    )
  }
  const written = form.reads.map((r) => (r.schema === null ? r.name : `${r.schema}.${r.name}`))
  const reads = [...new Set(through.length > 0 ? through : written)].map(quoted)
  if (reads.length > 0) {
    tell(
      `Each piece reads ${list(reads)} as it is at that moment, so what is written can differ from piece to piece.${
        form.verb === 'update'
          ? ' When a row comes to meet the condition because of a change there while its piece runs, the run stops, although nothing is wrong.'
          : ''
      }`,
      'Leave these tables alone while it runs.',
    )
  }
  return out
}

/** The fewest pieces: they start with 500 rows and double up to the largest. */
function piecesFor(rows: number): number {
  let pieces = 0
  let left = rows
  for (let size = 500; left > 0 && size < PIECE_ROWS; size *= 2) {
    pieces++
    left -= size
  }
  return Math.max(1, pieces + Math.ceil(Math.max(0, left) / PIECE_ROWS))
}

function duration(seconds: number): string {
  if (seconds < 90) return `${seconds} seconds`
  const minutes = Math.round(seconds / 60)
  return minutes < 90 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`
}

export function pieceFindings(input: {
  readonly major: SupportedMajor
  readonly form: PieceForm
  /** How many statements `up.sql` has. */
  readonly statements: number
  /** `verify.sql`, and how many checks it has. */
  readonly verify: string | null
  readonly checks: number
  /** Null: the target has no such table. Undefined: nobody looked. */
  readonly table: PieceTable | null | undefined
  readonly rows: number | null
  /** Undefined: nobody looked. */
  readonly code: PieceCode | undefined
}): PieceFinding[] {
  const { form, checks, table, rows } = input
  const out = refusals(form, input.statements, checks, table, rows, input.code?.against ?? [])
  if (table === undefined) {
    out.push({
      rule: 'pieces_effect',
      message:
        'Whether the table can be changed in pieces (its primary key, triggers, foreign keys and size) is looked at when the migration is planned.',
      remediation: 'Plan it on staging to see the answer.',
      file: 'up.sql',
      factsUnavailable: true,
    })
  }
  if (out.some((f) => f.rule === 'pieces_refused')) return out
  out.push({
    rule: 'pieces_not_built',
    message:
      'This version can plan a data change in pieces, but not run it yet. The plan shows what it would do.',
    file: 'up.sql',
  })
  out.push(...effects(form, rows, input.code))
  if (form.overwrites.length > 0) {
    out.push({
      rule: 'pieces_overwrite',
      message: `It writes over what ${list(form.overwrites.map(quoted))} holds, and a finished piece is not undone by stopping.`,
      file: 'up.sql',
    })
  }
  if (
    form.test?.kind === 'null' &&
    input.verify !== null &&
    looksOnlyForNulls(input.major, input.verify, form.sets)
  ) {
    out.push({
      rule: 'pieces_check_weak',
      message:
        'verify.sql only looks for rows without a value. It does not find a row that an application changed in the old way after its piece.',
      file: 'verify.sql',
    })
  }
  return out
}
