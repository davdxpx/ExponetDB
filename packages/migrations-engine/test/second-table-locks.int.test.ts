import { LinkedLocks } from '@exponetdb/migrations/lint'
import { type CatalogReader, relationLinks, relationSizes, TargetRow } from '@exponetdb/postgres'
import {
  analyzeMigrationSql,
  type LockMode,
  loadParser,
  lockedRelation,
  lockName,
} from '@exponetdb/postgres/parser'
import { matrix, runAsSuperuser, serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationWorld, type World } from './world.ts'

/**
 * The locks a plan tells, against the locks PostgreSQL takes: every statement below runs in a
 * transaction, `pg_locks` is read before the rollback, and each lock that makes readers or
 * writers wait must be in the analysis, on that relation and at least as strong.
 */
const MODES: readonly LockMode[] = [
  'ACCESS SHARE',
  'ROW SHARE',
  'ROW EXCLUSIVE',
  'SHARE UPDATE EXCLUSIVE',
  'SHARE',
  'SHARE ROW EXCLUSIVE',
  'EXCLUSIVE',
  'ACCESS EXCLUSIVE',
]
const rank = (mode: string) => MODES.findIndex((m) => `${m.replaceAll(' ', '')}LOCK` === mode)

const SETUP = `CREATE SCHEMA m;
SET search_path = m;
CREATE TABLE parent (id int PRIMARY KEY, u int CONSTRAINT parent_u UNIQUE, n int);
CREATE TABLE child (id int PRIMARY KEY, pid int CONSTRAINT child_fk REFERENCES parent (id), n int);
CREATE TABLE grandchild (id int, cid int REFERENCES child (id));
CREATE TABLE by_u (u int REFERENCES parent (u));
CREATE TABLE other (id int PRIMARY KEY, pid int, n int);
CREATE TABLE tree (id int PRIMARY KEY, up int REFERENCES tree (id));
CREATE TABLE inhp (a int);
CREATE TABLE part (id int, k int) PARTITION BY RANGE (k);
CREATE TABLE part_1 PARTITION OF part FOR VALUES FROM (0) TO (10);
CREATE TABLE part_d PARTITION OF part DEFAULT;
CREATE TABLE loose (id int, k int);
CREATE VIEW v AS SELECT id, n FROM other;
CREATE MATERIALIZED VIEW mv AS SELECT id FROM loose;
CREATE SEQUENCE sq;
CREATE DOMAIN dom AS int;
CREATE TABLE dt (id int, d dom);
CREATE FUNCTION tf() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TRIGGER tg BEFORE INSERT ON other FOR EACH ROW EXECUTE FUNCTION tf();
CREATE RULE keep AS ON DELETE TO loose DO INSTEAD NOTHING;
CREATE POLICY pol ON other USING (true);
CREATE INDEX other_n ON other (n);
CREATE TABLE "a.b" (id int PRIMARY KEY);
CREATE TABLE dotted (id int, r int CONSTRAINT dotted_fk REFERENCES "a.b" (id));
CREATE VIEW "v.w" AS SELECT id FROM other;
CREATE TABLE home (id int PRIMARY KEY);
CREATE TABLE split (id int, k int, home int REFERENCES home (id), PRIMARY KEY (id, k)) PARTITION BY RANGE (k);
CREATE TABLE split_1 PARTITION OF split FOR VALUES FROM (0) TO (10);
CREATE TABLE points (a int, b int, FOREIGN KEY (a, b) REFERENCES split (id, k));
CREATE TABLE joins (id int NOT NULL, k int NOT NULL, home int);
CREATE TABLE half (id int, k int, home int) PARTITION BY RANGE (k);
CREATE TABLE half_1 PARTITION OF half FOR VALUES FROM (0) TO (10);
ALTER TABLE half_1 ADD FOREIGN KEY (home) REFERENCES home (id);
CREATE TABLE heir (home int) INHERITS (inhp);
ALTER TABLE heir ADD FOREIGN KEY (a) REFERENCES home (id);
CREATE TABLE elder (id int PRIMARY KEY);
CREATE TABLE younger (PRIMARY KEY (id)) INHERITS (elder);
CREATE TABLE to_younger (id int REFERENCES younger (id));
CREATE TABLE ready (id int NOT NULL, k int NOT NULL, home int REFERENCES home (id));
CREATE TABLE ring (id int, k int, up int, upk int, PRIMARY KEY (id, k), FOREIGN KEY (up, upk) REFERENCES ring (id, k)) PARTITION BY RANGE (k);
CREATE TABLE link (id int NOT NULL, k int NOT NULL, up int, upk int);
CREATE TABLE older (a int);
CREATE TABLE junior (FOREIGN KEY (a) REFERENCES home (id)) INHERITS (older);
CREATE TABLE mid (id int NOT NULL, k int NOT NULL, home int) PARTITION BY RANGE (k);
CREATE TABLE mid_1 PARTITION OF mid FOR VALUES FROM (10) TO (15);
ALTER TABLE mid_1 ADD FOREIGN KEY (home) REFERENCES home (id);
CREATE FOREIGN DATA WRAPPER nothing;
CREATE SERVER nowhere FOREIGN DATA WRAPPER nothing;
CREATE FOREIGN TABLE far (a int) SERVER nowhere;
CREATE TABLE wide (k int) PARTITION BY RANGE (k);
CREATE TABLE wide_d PARTITION OF wide DEFAULT;
CREATE FOREIGN TABLE wide_far PARTITION OF wide FOR VALUES FROM (0) TO (10) SERVER nowhere;
CREATE TEXT SEARCH CONFIGURATION ts (COPY = simple);
CREATE EXTENSION pg_stat_statements SCHEMA m;`

const STATEMENTS = [
  'CREATE TABLE x (id int, pid int REFERENCES parent (id))',
  'CREATE TABLE x (id int, pid int, FOREIGN KEY (pid) REFERENCES m.parent)',
  'CREATE TABLE x (id int PRIMARY KEY, up int REFERENCES x (id))',
  'CREATE TABLE x PARTITION OF part FOR VALUES FROM (10) TO (20)',
  'CREATE TABLE x () INHERITS (parent)',
  'CREATE TABLE x (LIKE parent INCLUDING ALL)',
  'CREATE TABLE x AS SELECT * FROM parent',
  'CREATE SCHEMA s CREATE TABLE x (pid int REFERENCES m.parent (id))',
  'ALTER TABLE other ADD COLUMN p int REFERENCES parent (id)',
  'ALTER TABLE other ADD COLUMN p int DEFAULT 1 REFERENCES parent (id)',
  'ALTER TABLE other ADD COLUMN p int REFERENCES other (id)',
  'ALTER TABLE other ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES parent (id)',
  'ALTER TABLE other ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES parent (id) NOT VALID',
  'ALTER TABLE other ADD COLUMN z int, ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES parent (id)',
  'ALTER TABLE child ALTER COLUMN n SET NOT NULL, VALIDATE CONSTRAINT child_fk',
  'ALTER TABLE child VALIDATE CONSTRAINT child_fk',
  'ALTER TABLE child DROP CONSTRAINT child_fk',
  'ALTER TABLE child DROP COLUMN pid',
  'ALTER TABLE child DROP COLUMN n',
  'ALTER TABLE parent DROP CONSTRAINT parent_pkey CASCADE',
  'ALTER TABLE parent DROP CONSTRAINT parent_u CASCADE',
  'ALTER TABLE parent DROP COLUMN id CASCADE',
  'ALTER TABLE parent ALTER COLUMN id TYPE bigint',
  'ALTER TABLE child ALTER COLUMN pid TYPE bigint',
  'ALTER TABLE child ALTER COLUMN n TYPE bigint',
  'ALTER TABLE part ATTACH PARTITION loose FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE part DETACH PARTITION part_1',
  'ALTER TABLE part DETACH PARTITION part_d',
  'DROP TABLE grandchild',
  'DROP TABLE child CASCADE',
  'DROP TABLE parent CASCADE',
  'DROP TABLE tree',
  'DROP TABLE part_1',
  'DROP TABLE part_d',
  'TRUNCATE parent CASCADE',
  'TRUNCATE parent, child, grandchild, by_u',
  'CREATE OR REPLACE VIEW v AS SELECT id, n FROM other',
  'CREATE OR REPLACE VIEW v2 AS SELECT id FROM other',
  'CREATE VIEW v2 AS SELECT id FROM other',
  'DROP VIEW v',
  'ALTER VIEW v SET SCHEMA public',
  'REFRESH MATERIALIZED VIEW mv',
  'CREATE INDEX i ON other (pid)',
  'DROP INDEX other_n',
  'CREATE TRIGGER t2 AFTER INSERT ON other FOR EACH ROW EXECUTE FUNCTION tf()',
  'DROP TRIGGER tg ON other',
  'DROP FUNCTION tf() CASCADE',
  'CREATE POLICY p2 ON other USING (EXISTS (SELECT 1 FROM parent))',
  'DROP POLICY pol ON other',
  'DROP RULE keep ON loose',
  'ALTER SEQUENCE sq RESTART',
  'ALTER SEQUENCE sq SET SCHEMA public',
  'DROP SEQUENCE sq',
  'ALTER DOMAIN dom ADD CONSTRAINT dc CHECK (VALUE > 0)',
  'ALTER DOMAIN dom ADD CONSTRAINT dc CHECK (VALUE > 0) NOT VALID',
  'ALTER DOMAIN dom SET NOT NULL',
  'ALTER DOMAIN dom DROP NOT NULL',
  'DROP DOMAIN dom CASCADE',
  'COMMENT ON TABLE other IS NULL',
  'GRANT SELECT ON other TO PUBLIC',
  'INSERT INTO child VALUES (1, 1, 1)',
  'UPDATE parent SET n = 1',
  'ALTER TABLE dotted DROP CONSTRAINT dotted_fk',
  'CREATE TABLE x (r int REFERENCES "a.b" (id))',
  'DROP TABLE "a.b" CASCADE',
  'CREATE OR REPLACE VIEW "v.w" AS SELECT id FROM other',
  'CREATE TABLE x PARTITION OF split FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE split ATTACH PARTITION joins FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE split DETACH PARTITION split_1',
  'DROP TABLE split_1 CASCADE',
  'DROP TABLE split CASCADE',
  'DROP TABLE half',
  'TRUNCATE split CASCADE',
  'ALTER TABLE half ADD FOREIGN KEY (home) REFERENCES home (id)',
  'DROP FOREIGN TABLE far',
  'DROP FOREIGN TABLE wide_far',
  'ALTER TABLE half DROP COLUMN home',
  'ALTER TABLE half ALTER COLUMN home TYPE bigint',
  'ALTER TABLE inhp ALTER COLUMN a TYPE bigint',
  'TRUNCATE elder CASCADE',
  'ALTER TABLE split ATTACH PARTITION ready FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE ring ATTACH PARTITION link FOR VALUES FROM (10) TO (20)',
  'CREATE TABLE x PARTITION OF ring FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE split ATTACH PARTITION mid FOR VALUES FROM (10) TO (20)',
  'ALTER TABLE older ADD FOREIGN KEY (a) REFERENCES home (id)',
  'SET CONSTRAINTS ALL DEFERRED',
  'SET CONSTRAINTS ALL IMMEDIATE',
  'ALTER OPERATOR = (int, int) SET (RESTRICT = eqsel)',
  'CREATE TEXT SEARCH CONFIGURATION c (COPY = simple)',
  'ALTER TEXT SEARCH CONFIGURATION ts ALTER MAPPING FOR word WITH simple',
  'CREATE SCHEMA s CREATE TABLE x (p int REFERENCES home) CREATE TABLE home (id int PRIMARY KEY)',
  'CREATE FOREIGN TABLE x PARTITION OF part FOR VALUES FROM (10) TO (20) SERVER nowhere',
  'DROP EXTENSION pg_stat_statements',
  'ALTER EXTENSION pg_stat_statements SET SCHEMA public',
  'DROP VIEW v CASCADE',
  'DROP TABLE other CASCADE',
  'ALTER TABLE other DROP COLUMN n CASCADE',
  'CREATE SCHEMA s CREATE TABLE x (id int PRIMARY KEY) CREATE TABLE y (id int REFERENCES x (id), p int REFERENCES m.parent (id))',
] as const

describe.each(matrix().map((s) => [s.major, s] as const))(
  'the locks a plan tells on PostgreSQL %i',
  (major, server) => {
    it('are at least the locks PostgreSQL takes, on every table', async () => {
      const db = `exdb_it_locks_${major}`
      await runAsSuperuser(server, 'postgres', [
        `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`,
        `CREATE DATABASE ${db}`,
      ])
      await loadParser(major)
      const client = await superuserClient(server, db)
      try {
        await client.query(SETUP)
        await client.query('INSERT INTO parent VALUES (1, 1, 1)')
        const text = { getTypeParser: () => (v: string) => v }
        const reader = {
          query: async (q: { text: string }) =>
            (await client.query({ text: q.text, types: text as never })).rows.map(
              (r) => new TargetRow(r),
            ),
        } as unknown as CatalogReader
        const sizes = await relationSizes(reader)
        const links = await relationLinks(reader)
        const relations = new Map<string, string>(
          (
            await client.query(
              "SELECT oid::text, relname::text AS name FROM pg_class WHERE relnamespace = 'm'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S', 'f')",
            )
          ).rows.map((r) => [r.oid, lockName({ schema: 'm', name: r.name })]),
        )
        const missing: string[] = []
        const invented: string[] = []
        // Told, but not by name: the test pins which, so that no name gets lost here.
        const onlyInWords = new Set<string>()
        // A table stands for its partitions and the tables that inherit from it.
        const byParent = new Set<string>()
        for (const sql of STATEMENTS) {
          await client.query('BEGIN')
          await client.query(sql)
          const taken = (
            await client.query(
              "SELECT relation::text AS oid, upper(mode) AS mode FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'",
            )
          ).rows.flatMap((r) => {
            const on = relations.get(r.oid)
            return on === undefined ? [] : [{ on, mode: rank(r.mode) }]
          })
          await client.query('ROLLBACK')
          const analysis = analyzeMigrationSql(major, `${sql};\n`)
          if (!analysis.ok) throw new Error(sql)
          const told = new LinkedLocks(sizes, links)
            .apply(analysis.statements, ['m'])
            .flatMap((s) => s.locks)
            .map((l) => {
              const on = lockedRelation(l.on)
              return on === null
                ? { ...l, unnamed: true }
                : { ...l, on: lockName({ ...on, schema: on.schema ?? 'm' }), unnamed: false }
            })
          // "tables that use dom", "table of other_n": the table is not named, the lock is.
          const unnamed = told.filter((l) => l.unnamed)
          for (const t of taken) {
            if (t.mode < MODES.indexOf('SHARE')) continue
            const covers = (l: { mode: LockMode }) => MODES.indexOf(l.mode) >= t.mode
            if (told.some((l) => l.on === t.on && covers(l))) continue
            const parent =
              links?.partitions.find((p) => p.partition === t.on)?.parent ??
              links?.inheritors.find((i) => i.child === t.on)?.parent
            if (unnamed.some(covers)) onlyInWords.add(`${sql}: ${t.on}`)
            else if (told.some((l) => l.on === parent && covers(l))) byParent.add(`${sql}: ${t.on}`)
            else missing.push(`${sql}: ${MODES[t.mode]} on ${t.on}`)
          }
          for (const l of told) {
            // Nobody waits for it, and a constraint that is valid already is not read again.
            if (l.mode === 'ROW SHARE') continue
            if ([...relations.values()].includes(l.on) && !taken.some((t) => t.on === l.on))
              invented.push(`${sql}: ${l.mode} on ${l.on}`)
          }
        }
        expect.soft(missing).toEqual([])
        expect.soft(invented).toEqual([])
        expect
          .soft([...byParent].sort())
          .toEqual([
            'ALTER TABLE half ADD FOREIGN KEY (home) REFERENCES home (id): m.half_1',
            'ALTER TABLE half ALTER COLUMN home TYPE bigint: m.half_1',
            'ALTER TABLE half DROP COLUMN home: m.half_1',
            'ALTER TABLE inhp ALTER COLUMN a TYPE bigint: m.heir',
            ...(major < 18
              ? []
              : ['ALTER TABLE older ADD FOREIGN KEY (a) REFERENCES home (id): m.junior']),
            'ALTER TABLE split ATTACH PARTITION mid FOR VALUES FROM (10) TO (20): m.mid_1',
            'DROP TABLE half: m.half_1',
            'TRUNCATE elder CASCADE: m.younger',
            'TRUNCATE split CASCADE: m.split_1',
          ])
        expect
          .soft([...onlyInWords].sort())
          .toEqual([
            'ALTER DOMAIN dom ADD CONSTRAINT dc CHECK (VALUE > 0): m.dt',
            'ALTER DOMAIN dom SET NOT NULL: m.dt',
            'ALTER EXTENSION pg_stat_statements SET SCHEMA public: m.pg_stat_statements',
            'ALTER EXTENSION pg_stat_statements SET SCHEMA public: m.pg_stat_statements_info',
            'ALTER TABLE other DROP COLUMN n CASCADE: m.v',
            'DROP DOMAIN dom CASCADE: m.dt',
            'DROP EXTENSION pg_stat_statements: m.pg_stat_statements',
            'DROP EXTENSION pg_stat_statements: m.pg_stat_statements_info',
            'DROP FUNCTION tf() CASCADE: m.other',
            'DROP INDEX other_n: m.other',
            'DROP TABLE other CASCADE: m."v.w"',
            'DROP TABLE other CASCADE: m.v',
            'DROP TABLE split CASCADE: m.split_1',
          ])
      } finally {
        await client.end()
        await runAsSuperuser(server, 'postgres', [`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`])
      }
    }, 60_000)
  },
)

describe.each(matrix().map((s) => [s.major, s] as const))(
  'DETACH PARTITION … CONCURRENTLY on PostgreSQL %i',
  (major, server) => {
    it('takes the partition for itself at the end', async () => {
      const db = `exdb_it_detach_${major}`
      await runAsSuperuser(server, 'postgres', [
        `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`,
        `CREATE DATABASE ${db}`,
      ])
      await loadParser(major)
      const [changing, reading] = [
        await superuserClient(server, db),
        await superuserClient(server, db),
      ]
      try {
        await changing.query(`CREATE TABLE home (id int PRIMARY KEY);
          CREATE TABLE p (k int PRIMARY KEY, home int REFERENCES home (id)) PARTITION BY RANGE (k);
          CREATE TABLE p_1 PARTITION OF p FOR VALUES FROM (0) TO (10);
          CREATE TABLE p_2 PARTITION OF p FOR VALUES FROM (10) TO (20)`)
        // The first transaction passes each of these; the second waits for it.
        for (const [partition, held, mode, waited] of [
          ['p_1', 'p_1', 'ACCESS SHARE', 'AccessExclusiveLock'],
          ['p_2', 'home', 'ROW EXCLUSIVE', 'ShareRowExclusiveLock'],
        ]) {
          await reading.query('BEGIN')
          await reading.query(`LOCK TABLE ${held} IN ${mode} MODE`)
          const done = changing.query(`ALTER TABLE p DETACH PARTITION ${partition} CONCURRENTLY`)
          const waiting = () =>
            reading.query(
              `SELECT mode FROM pg_locks WHERE NOT granted AND relation = '${held}'::regclass`,
            )
          await expect
            .poll(async () => (await waiting()).rows, { timeout: 20_000 })
            .toEqual([{ mode: waited }])
          await reading.query('COMMIT')
          await done
        }
        const analysis = analyzeMigrationSql(
          major,
          'ALTER TABLE p DETACH PARTITION p_1 CONCURRENTLY;\n',
        )
        if (!analysis.ok) throw new Error('not analyzed')
        const key = { name: 'k', inherited: false, key: '', columns: ['home'], referenced: ['id'] }
        const links = {
          foreignKeys: [{ ...key, from: 'public.p', to: 'public.home' }],
          partitions: [],
          inheritors: [],
          views: new Set<string>(),
          checkedDomains: new Set<string>(),
          computedDomains: new Set<string>(),
          derivedDomains: [],
          rowColumns: new Set<string>(),
          types: new Map(),
        }
        const [told] = new LinkedLocks(new Map(), links).apply(analysis.statements, ['public'])
        expect(told?.locks.map((l) => [l.on, l.mode, l.severity])).toEqual([
          ['p', 'SHARE UPDATE EXCLUSIVE', 'low'],
          ['p_1', 'ACCESS EXCLUSIVE', 'high'],
          ['public.home', 'SHARE ROW EXCLUSIVE', 'medium'],
        ])
      } finally {
        await reading.end()
        await changing.end()
        await runAsSuperuser(server, 'postgres', [`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`])
      }
    }, 60_000)
  },
)

describe('a plan with a lock on a second table', () => {
  let w: World
  beforeAll(async () => {
    w = await migrationWorld('exdb_it_mig_second_lock', serverFor(17))
  }, 240_000)
  afterAll(async () => {
    await w?.close()
  })

  it('names the table a new foreign key references, and the one a dropped table referenced', async () => {
    const t = await w.registerTarget('second-lock', 'nonprod')
    const base = w.ulid()
    const op = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: base,
            name: 'items',
            up: 'CREATE TABLE public.items (id int PRIMARY KEY);\n',
          }),
        ],
      }),
    )
    expect(op).toMatchObject({ state: 'succeeded' })
    const summary = (body: unknown) =>
      (body as { analysis: { summary: Record<string, unknown> } }).analysis.summary
    const notes = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id: notes,
          name: 'notes',
          up: 'CREATE TABLE public.notes (id int, item int REFERENCES public.items (id));\n',
          dependsOn: [base],
        }),
      ],
    })
    expect(summary(plan.body)).toMatchObject({
      lockSeverity: 'medium',
      strongestLock: { mode: 'SHARE ROW EXCLUSIVE', on: 'public.items', onNewTable: false },
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    const gone = await w.plan(t, {
      bundles: [
        w.bundle({
          id: w.ulid(),
          name: 'no-notes',
          declared: 'destructive',
          up: 'DROP TABLE public.notes;\n',
          dependsOn: [notes],
        }),
      ],
    })
    const statement = (
      gone.body['analysis'] as {
        perMigration: { statements: { lock: { objects: string[] } }[] }[]
      }
    ).perMigration[0]?.statements[0]
    expect(statement?.lock.objects).toEqual(['public.notes', 'public.items'])
  })
})
