import {
  clusterBootstrapStatements,
  databaseBootstrapStatements,
  passwordStatements,
  ROLE_NAMES,
  TargetSession,
} from '@exponetdb/postgres'
import { admitRead, type SupportedMajor } from '@exponetdb/postgres/parser'
import {
  createDatabase,
  loginPassword,
  matrix,
  provisionRoles,
  runAsSuperuser,
  superuserClient,
  type TestServer,
  testTargets,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeDataRead } from '../src/data-read/executor.ts'

/**
 * No data read finds, in any system relation, a secret that somebody passed to PostgreSQL as an
 * argument, an option or a connection string, a masked value that PostgreSQL copied, or a large
 * object (sql-execution-security.md §2.1). The test puts one word into every such place, asks a
 * superuser where it is, and then reads every column that the admission lets through, of every
 * relation in `pg_catalog` and `information_schema`, as the real reader. A place that a later major
 * adds is found without being named here.
 */
const WORD = 'exdb0canary7c1e'
const HEX = Buffer.from(WORD).toString('hex')

/** Cut in two: the statement that searches must not be found itself. */
const cut = (word: string) => `'${word.slice(0, 5)}' || '${word.slice(5)}'`

/** Finds the word as text and as the hexadecimal form of a `bytea`. */
const holdsWord = (columns: readonly string[]) => {
  const all = `concat_ws(' ', ${columns.map((c) => `"${c}"::text`).join(', ')})`
  return `position(${cut(WORD)} in ${all}) > 0 OR position(${cut(HEX)} in ${all}) > 0`
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'secrets in the system relations of PostgreSQL %i',
  (major, server: TestServer) => {
    let database = ''
    let subscription = ''
    /** Every column of every relation of the two schemas. */
    let relations: readonly { readonly name: string; readonly columns: readonly string[] }[] = []

    beforeAll(async () => {
      await provisionRoles(server, {
        roles: ROLE_NAMES,
        cluster: (v) => clusterBootstrapStatements(v),
        passwords: (v) => passwordStatements(v),
      })
      database = await createDatabase(server, 'exdb_t_catalog')
      subscription = `${database}_sub`
      await runAsSuperuser(server, database, [
        ...databaseBootstrapStatements(database),
        'CREATE TABLE public.hooked (id integer)',
        `CREATE FUNCTION public.hook() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
        `CREATE TRIGGER hook AFTER INSERT ON public.hooked FOR EACH ROW EXECUTE FUNCTION public.hook('${WORD}')`,
        `CREATE FOREIGN DATA WRAPPER plain OPTIONS (key '${WORD}')`,
        'CREATE EXTENSION postgres_fdw',
        `CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host '${WORD}')`,
        `CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS (password '${WORD}')`,
        `CREATE FOREIGN TABLE public.distant (a text OPTIONS (column_name '${WORD}'))
           SERVER far OPTIONS (table_name '${WORD}')`,
        `SELECT lo_from_bytea(0, convert_to('${WORD}', 'UTF8'))`,
        // A column added with a default keeps it for the rows that were there before.
        'CREATE TABLE public.grown (id integer)',
        'INSERT INTO public.grown VALUES (1)',
        `ALTER TABLE public.grown ADD COLUMN secret text DEFAULT '${WORD}'`,
        'ALTER TABLE public.grown ALTER COLUMN secret DROP DEFAULT',
        'CREATE TABLE public.sampled (secret text)',
        `INSERT INTO public.sampled SELECT '${WORD}' FROM generate_series(1, 100)`,
        'ANALYZE public.sampled',
        `ALTER DATABASE "${database}" SET "app.settings.key" = '${WORD}'`,
        `CREATE SUBSCRIPTION "${subscription}" CONNECTION 'host=127.0.0.1 password=${WORD}'
           PUBLICATION p WITH (connect = false, slot_name = NONE)`,
      ])
      const c = await superuserClient(server, database)
      try {
        const r = await c.query(
          `SELECT n.nspname || '.' || c.relname AS name, array_agg(a.attname::text ORDER BY a.attnum) AS columns
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            WHERE n.nspname IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'v')
            GROUP BY 1 ORDER BY 1`,
        )
        relations = r.rows
      } finally {
        await c.end()
      }
    }, 120_000)

    afterAll(async () => {
      // A database with a subscription cannot be dropped.
      await runAsSuperuser(server, database, [`DROP SUBSCRIPTION "${subscription}"`])
    })

    it('are there for a superuser, and in no column a data read may use', async () => {
      const places: string[] = []
      const other = await superuserClient(server, database)
      const c = await superuserClient(server, database)
      try {
        await other.query(`SELECT '${WORD}'`)
        const holds = async (name: string, columns: readonly string[]) =>
          (
            await c.query(
              `SELECT EXISTS (SELECT FROM ${name} WHERE ${holdsWord(columns)}) AS found`,
            )
          ).rows[0].found === true
        for (const { name, columns } of relations) {
          if (!(await holds(name, columns).catch(() => false))) continue
          for (const column of columns) {
            if (await holds(name, [column])) places.push(`${name}.${column}`)
          }
        }
      } finally {
        await c.end()
        await other.end()
      }
      expect(places).toEqual(
        expect.arrayContaining([
          'information_schema.column_options.option_value',
          'information_schema.foreign_data_wrapper_options.option_value',
          'information_schema.foreign_server_options.option_value',
          'information_schema.foreign_table_options.option_value',
          'information_schema.triggers.action_statement',
          'information_schema.user_mapping_options.option_value',
          'pg_catalog.pg_attribute.attfdwoptions',
          'pg_catalog.pg_attribute.attmissingval',
          'pg_catalog.pg_db_role_setting.setconfig',
          'pg_catalog.pg_foreign_data_wrapper.fdwoptions',
          'pg_catalog.pg_foreign_server.srvoptions',
          'pg_catalog.pg_foreign_table.ftoptions',
          'pg_catalog.pg_largeobject.data',
          'pg_catalog.pg_stat_activity.query',
          'pg_catalog.pg_stats.most_common_vals',
          'pg_catalog.pg_subscription.subconninfo',
          'pg_catalog.pg_trigger.tgargs',
          'pg_catalog.pg_user_mapping.umoptions',
        ]),
      )

      const t = testTargets()
      const session = await TargetSession.open({
        endpoint: {
          host: server.host,
          port: server.port,
          tlsServerName: t.serverName,
          caPem: t.caPem,
        },
        database,
        role: 'reader',
        user: ROLE_NAMES.reader,
        password: loginPassword(ROLE_NAMES.reader),
        applicationName: 'exponetdb/test/reader',
      })
      const read = (sql: string) =>
        executeDataRead(session, {
          kind: 'query',
          sql,
          params: [],
          callerClass: 'agent',
          maxRows: 10,
          maxBytes: 1024 * 1024,
          statementTimeoutMs: 30_000,
          analyze: false,
          sensitiveColumns: [],
          restricted: false,
          requestId: 'req_01M4S9000000000000000000AB',
        })
      const readable: string[] = []
      const found: string[] = []
      const unread: string[] = []
      try {
        for (const { name, columns } of relations) {
          const admitted: string[] = []
          for (const column of columns) {
            const a = await admitRead(major as SupportedMajor, `SELECT "${column}" FROM ${name}`)
            if (a.ok) admitted.push(column)
          }
          for (const place of places) {
            if (admitted.some((column) => place === `${name}.${column}`)) found.push(place)
          }
          if (admitted.length === 0) continue
          const outcome = await read(
            `SELECT count(*)::int AS n FROM ${name} WHERE ${holdsWord(admitted)}`,
          )
          if (outcome.kind !== 'query') {
            // A few relations are not for the reader at all.
            const denied = outcome.kind === 'refused' && outcome.details?.['sqlstate'] === '42501'
            if (!denied) unread.push(name)
            continue
          }
          readable.push(name)
          if (JSON.stringify(outcome.rows) !== '[[0]]') found.push(name)
        }
      } finally {
        await session.close()
      }
      expect(found).toEqual([])
      expect(unread).toEqual([])
      // The reads really ran: most relations stay readable.
      expect(readable.length).toBeGreaterThan(relations.length / 2)
      expect(readable).toContain('pg_catalog.pg_trigger')
    }, 120_000)
  },
)
