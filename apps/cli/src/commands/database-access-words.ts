import type { Operations } from '@exponetdb/sdk'
import type { Block } from '../output/model.ts'
import { cleanLine } from '../output/text.ts'

/**
 * What the commands about access to a database share. The words for what
 * stands out and for what is not known are those of the Web App
 * (`tooling/test/database-access-words.test.ts`).
 */
type Database = Operations['getDatabaseAccess']['response']
type Standout = Database['roles'][number]['standouts'][number]

export const SCOPES = ['diagnostics.read', 'schema.read']

export const STANDOUT: Readonly<Record<Standout['kind'], string>> = {
  superuser: 'superuser, no check applies',
  runs_server_programs: 'runs programs on the server',
  writes_server_files: 'writes files on the server',
  reads_server_files: 'reads files on the server',
  replication: 'can copy the whole cluster',
  bypass_rls: 'ignores every row policy',
  owns_tables_with_policies: 'owns tables whose policies do not hold the owner',
  writes_all_data: 'may write every table, unless a row policy holds it back',
  reads_all_data: 'may read every table, unless a row policy holds it back',
  reads_query_texts: 'sees the statements of every role',
}

export const LIMIT: Readonly<Record<Database['limits'][number], string>> = {
  policy_text_not_judged: 'whether a policy lets through the right rows',
  code_not_read: 'what functions, triggers and rules do with the rights of their owner',
  connection_rules_not_read: 'whether the server lets a role connect (pg_hba.conf)',
  indirect_changes_not_followed:
    'changes through a view, a parent, a partition, a table that shares a child or a foreign key, which the policies of the table may not hold, or by dropping it as owner of its schema or database',
  indirect_reads_not_named:
    'which tables a view, a copy, a parent or a partition shows, unless it leads past their policies; ask about the table',
  system_catalogs_not_covered: 'grants on the tables of PostgreSQL itself (pg_catalog)',
  creating_not_covered: 'whether a role may create schemas, tables or databases',
  other_rights_not_covered:
    'rights on functions that run with the rights of the caller, on sequences, large objects, types, foreign servers and server settings; default privileges on anything but tables; whether a right may be passed on (GRANT OPTION); what is set on the role itself',
  content_of_copies_not_known:
    'which rows a materialized view still holds, also of tables its query no longer names',
  schemas_not_covered: 'anything in the schemas outside the managed ones',
  list_incomplete: 'the rest of a catalog too large to read: a role or a way can be missing',
}

/** A role this installation holds the credential of. */
export const OWN = 'ExponetDB itself logs in with it'

/** Names are catalog text: a line break in one must not look like a line of the answer. */
export const text = (lines: readonly string[]): Block => ({
  kind: 'text',
  lines: lines.map(cleanLine),
})

/** The same for the facts about one thing; `null` leaves its line out. */
export const facts = (rows: readonly (readonly [string, string | null])[]): Block => ({
  kind: 'fields',
  rows: rows.map(([label, value]) => [label, value === null ? null : cleanLine(value)]),
})

export const standout = (s: Standout): string =>
  [
    s.tables === null ? STANDOUT[s.kind] : `${STANDOUT[s.kind]} (${s.tables})`,
    ...(s.bySwitchingTo === null ? [] : [`after SET ROLE ${s.bySwitchingTo}`]),
    ...(s.through.length === 0 ? [] : [`through ${s.through.join(', ')}`]),
  ].join(', ')

/** Quoted when a dot or a quote in a name would make two tables look alike. */
export const relation = ({
  schema,
  name,
}: {
  readonly schema: string
  readonly name: string
}): string =>
  /[."]/.test(schema + name)
    ? [schema, name].map((part) => `"${part.replaceAll('"', '""')}"`).join('.')
    : `${schema}.${name}`

export const some = (list: {
  readonly total: number
  readonly names: readonly string[]
}): string =>
  list.total === 0
    ? '-'
    : list.total > list.names.length
      ? `${list.names.join(', ')} and ${list.total - list.names.length} more`
      : list.names.join(', ')

export const shown = (what: string, total: number, items: number): Block[] =>
  total > items ? [text([`Showing ${items} of ${total} ${what}.`])] : []
