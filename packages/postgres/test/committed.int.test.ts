import {
  dropDatabase,
  matrix,
  reosaShapedEventTriggerStatements,
  reosaShapedRoleStatements,
  reosaShapedStatements,
  runAsSuperuser,
  superuserClient,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { changedCatalogs, committedSchema, type ManagedScope, takeSnapshot } from '../src/index.ts'
import { open, prepareDatabase } from './targets.ts'

/**
 * What other sessions see of a schema while a migration's transaction is open
 * (planning-and-apply.md §4.3), on every supported major.
 */
describe.each(matrix().map((s) => [s.major, s] as const))(
  'the committed schema on PostgreSQL %i',
  (_major, server) => {
    let db = ''
    beforeAll(async () => {
      db = await prepareDatabase(server, `committed_${server.major}`, {
        name: 'committed_shaped',
        cluster: [
          ...reosaShapedRoleStatements(),
          `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'exdb_it_committed') THEN CREATE ROLE exdb_it_committed; END IF; END $$`,
        ],
        database: [
          ...reosaShapedStatements(),
          ...reosaShapedEventTriggerStatements(),
          'CREATE SCHEMA cm',
          'CREATE SCHEMA cm_other',
          "CREATE TYPE cm.e AS ENUM ('a')",
          'CREATE TABLE cm.t (id int PRIMARY KEY, note text DEFAULT 1, e cm.e)',
          'CREATE INDEX t_note ON cm.t (note)',
          'CREATE VIEW cm.v AS SELECT id FROM cm.t',
          "CREATE FUNCTION cm.f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
          'CREATE SEQUENCE cm.owned',
          'CREATE FUNCTION cm.member() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
          'CREATE FUNCTION cm.member_too() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
          'ALTER EXTENSION plpgsql ADD FUNCTION cm.member_too()',
          'CREATE TABLE cm.by_role (id int)',
          'ALTER TABLE cm.by_role OWNER TO exdb_it_committed',
          'CREATE FOREIGN DATA WRAPPER cm_fdw',
          'CREATE SERVER cm_server FOREIGN DATA WRAPPER cm_fdw',
          'CREATE FOREIGN TABLE cm.far (id int) SERVER cm_server',
          'CREATE TEXT SEARCH DICTIONARY cm_other.dict (TEMPLATE = simple)',
          'CREATE TEXT SEARCH CONFIGURATION cm.conf (PARSER = default)',
          'ALTER TEXT SEARCH CONFIGURATION cm.conf ADD MAPPING FOR word WITH cm_other.dict',
          'CREATE TYPE cm_other.kind AS ENUM ($$a$$)',
          'CREATE TABLE cm_other.parent (id int PRIMARY KEY, k cm_other.kind)',
          'CREATE FUNCTION cm_other.fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
          'CREATE TABLE cm.child (id int REFERENCES cm_other.parent (id), k cm_other.kind DEFAULT $$a$$, n int DEFAULT cm_other.fn())',
          'INSERT INTO cm.t SELECT i FROM generate_series(1, 1000) i',
        ],
      })
    })
    afterAll(() => dropDatabase(server, db))

    const read = async (scope?: ManagedScope) => {
      const session = await open(server, db, 'observer')
      try {
        return await committedSchema(session, scope)
      } finally {
        await session.close()
      }
    }
    const changedBy = async (statements: string[], scope?: ManagedScope) => {
      const before = await read(scope)
      await runAsSuperuser(server, db, statements)
      return changedCatalogs(before, await read(scope))
    }

    it.each([
      ['a column', 'ALTER TABLE cm.t ADD COLUMN extra int', 'pg_attribute'],
      ['a default', 'ALTER TABLE cm.t ALTER COLUMN note SET DEFAULT 2', 'pg_attrdef'],
      ['a storage parameter', 'ALTER TABLE cm.t SET (fillfactor = 80)', 'pg_class'],
      ['a table grant', 'GRANT SELECT ON cm.t TO PUBLIC', 'pg_class'],
      ['a column grant', 'GRANT UPDATE (id) ON cm.t TO PUBLIC', 'pg_attribute'],
      ['row level security', 'ALTER TABLE cm.t FORCE ROW LEVEL SECURITY', 'pg_class'],
      ['a policy', 'CREATE POLICY p ON cm.t USING (true)', 'pg_policy'],
      ['a constraint', 'ALTER TABLE cm.t ADD CONSTRAINT c CHECK (id > 0)', 'pg_constraint'],
      ['an index', 'DROP INDEX cm.t_note', 'pg_index'],
      ['a view', 'CREATE OR REPLACE VIEW cm.v AS SELECT id + 1 - 1 AS id FROM cm.t', 'pg_rewrite'],
      [
        'a function body',
        "CREATE OR REPLACE FUNCTION cm.f() RETURNS int LANGUAGE sql AS 'SELECT 2'",
        'pg_proc',
      ],
      ['an enum value', "ALTER TYPE cm.e ADD VALUE 'b'", 'pg_enum'],
      ['a sequence', 'CREATE SEQUENCE cm.s', 'pg_sequence'],
      ['a schema grant', 'GRANT USAGE ON SCHEMA cm TO PUBLIC', 'pg_namespace'],
      [
        'default privileges',
        'ALTER DEFAULT PRIVILEGES IN SCHEMA cm GRANT SELECT ON TABLES TO PUBLIC',
        'pg_default_acl',
      ],
      ['a publication', 'CREATE PUBLICATION cm_pub FOR TABLE cm.t', 'pg_publication_rel'],
    ])('shows %s', async (_what, statement, catalog) => {
      expect(await changedBy([statement])).toContain(catalog)
    })

    // What a fingerprint renders although it is not in a row of the scope.
    it.each([
      ['a sequence owned by a column', 'ALTER SEQUENCE cm.owned OWNED BY cm.t.id'],
      ['a function that joins an extension', 'ALTER EXTENSION plpgsql ADD FUNCTION cm.member()'],
      ['one that leaves it', 'ALTER EXTENSION plpgsql DROP FUNCTION cm.member_too()'],
      ['a renamed owner', 'ALTER ROLE exdb_it_committed RENAME TO exdb_it_committed_2'],
      ['a renamed server', 'ALTER SERVER cm_server RENAME TO cm_server_2'],
      ['a renamed dictionary', 'ALTER TEXT SEARCH DICTIONARY cm_other.dict RENAME TO dict_2'],
      ['a renamed table elsewhere', 'ALTER TABLE cm_other.parent RENAME TO parent_2'],
      ['a renamed column elsewhere', 'ALTER TABLE cm_other.parent_2 RENAME COLUMN id TO id_2'],
      ['a renamed label elsewhere', "ALTER TYPE cm_other.kind RENAME VALUE 'a' TO 'b'"],
      ['a renamed type elsewhere', 'ALTER TYPE cm_other.kind RENAME TO kind_2'],
      ['a renamed function elsewhere', 'ALTER FUNCTION cm_other.fn() RENAME TO fn_2'],
      ['a renamed schema elsewhere', 'ALTER SCHEMA cm_other RENAME TO cm_else'],
    ])('shows %s, as the fingerprint does', async (_what, statement) => {
      const scope = { includeSchemas: ['cm'] }
      const fingerprint = async () => {
        const session = await open(server, db, 'observer')
        try {
          return (await takeSnapshot(session, scope)).fingerprint
        } finally {
          await session.close()
        }
      }
      const before = await fingerprint()
      expect(await changedBy([statement], scope)).not.toEqual([])
      expect(await fingerprint()).not.toBe(before)
      if (statement.startsWith('ALTER ROLE')) {
        await runAsSuperuser(server, db, [
          'ALTER ROLE exdb_it_committed_2 RENAME TO exdb_it_committed',
        ])
      }
      if (statement.startsWith('ALTER SCHEMA')) {
        await runAsSuperuser(server, db, ['ALTER SCHEMA cm_else RENAME TO cm_other'])
      }
    })

    it('does not show what an application and the server do to a table every day', async () => {
      await runAsSuperuser(server, db, [
        'CREATE MATERIALIZED VIEW cm.mat AS SELECT 1 AS one WITH NO DATA',
        'CREATE TABLE cm.missing (id int)',
        'CREATE INDEX missing_id ON cm.missing (id)',
        'INSERT INTO cm.missing VALUES (1)',
        'ALTER TABLE cm.missing ADD COLUMN later int DEFAULT 7',
      ])
      expect(
        await changedBy([
          'INSERT INTO cm.t (id) VALUES (2000)',
          'DELETE FROM cm.t WHERE id < 500',
          'CLUSTER cm.missing USING missing_id',
          'VACUUM (FULL, ANALYZE) cm.missing',
          'VACUUM (FULL, ANALYZE) cm.t',
          'VACUUM (FREEZE) cm.t',
          'REINDEX TABLE cm.t',
          'TRUNCATE cm.t',
          "SELECT nextval('cm.s')",
          'CREATE TEMP TABLE t (id int)',
          'REFRESH MATERIALIZED VIEW cm.mat',
        ]),
      ).toEqual([])
    })

    it('leaves out what lies outside the managed scope', async () => {
      const create = 'CREATE TABLE cm_other.x (id int)'
      expect(await changedBy([create], { excludeSchemas: ['cm_other'] })).toEqual([])
      expect(await changedBy(['DROP TABLE cm_other.x'], { includeSchemas: ['cm'] })).toEqual([])
      expect(await changedBy([create])).toContain('pg_class')
    })

    it('neither shows nor waits for a transaction that is still open', async () => {
      const before = await read()
      const migration = await superuserClient(server, db)
      try {
        await migration.query('BEGIN')
        await migration.query('LOCK TABLE cm.t IN ACCESS EXCLUSIVE MODE')
        await migration.query('ALTER TABLE cm.t ADD COLUMN open_one int DEFAULT 5')
        await migration.query('CREATE INDEX t_open ON cm.t (open_one)')
        await migration.query('DROP VIEW cm.v')
        expect(changedCatalogs(before, await read())).toEqual([])
        await migration.query('COMMIT')
      } finally {
        await migration.end()
      }
      expect(changedCatalogs(before, await read())).toContain('pg_attribute')
    })
  },
)
