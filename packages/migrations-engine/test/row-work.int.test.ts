import { LinkedLocks, lintBundles, onNewTable } from '@exponetdb/migrations/lint'
import {
  type CatalogReader,
  provenNotNullColumns,
  relationLinks,
  relationSizes,
  TargetRow,
} from '@exponetdb/postgres'
import { analyzeMigrationSql, loadParser } from '@exponetdb/postgres/parser'
import { matrix, runAsSuperuser, serverFor, superuserClient } from '@exponetdb/testkit'
import { describe, expect, it } from 'vitest'
import { rowWork } from '../src/analysis.ts'

/**
 * The work a plan tells, against the work PostgreSQL does: every statement below runs in a
 * transaction; a new file of a table is a rewrite, a new file of an index a build, and the rows
 * its scans returned are a read.
 */
const SETUP = `CREATE SCHEMA m;
SET search_path = m;
CREATE DOMAIN positive AS int CHECK (VALUE > 0);
CREATE DOMAIN plain AS int;
CREATE DOMAIN preset AS int DEFAULT 5;
CREATE DOMAIN drawn AS float DEFAULT random();
CREATE DOMAIN derived AS positive;
CREATE TABLE r (id int PRIMARY KEY);
INSERT INTO r SELECT generate_series(1, 100);
CREATE TABLE t (id int PRIMARY KEY, a int, b varchar(10), e int, f int NOT NULL, p positive,
  CONSTRAINT proof CHECK (a IS NOT NULL));
INSERT INTO t SELECT g, g, 'x', g, g, 1 FROM generate_series(1, 100) g;
CREATE INDEX t_a ON t (a);
CREATE UNIQUE INDEX t_u ON t (f);
ALTER TABLE t ADD CONSTRAINT t_fk FOREIGN KEY (a) REFERENCES r (id) NOT VALID;
ALTER TABLE t ADD CONSTRAINT later CHECK (a > -5) NOT VALID, ADD FOREIGN KEY (f) REFERENCES r (id);
CREATE TABLE part (id int, k int) PARTITION BY RANGE (k);
CREATE TABLE part_1 PARTITION OF part FOR VALUES FROM (0) TO (500);
CREATE TABLE part_d PARTITION OF part DEFAULT;
INSERT INTO part SELECT g, g FROM generate_series(1, 100) g;
INSERT INTO part VALUES (1, 9000);
CREATE TABLE loose (id int, k int);
INSERT INTO loose SELECT g, g + 600 FROM generate_series(1, 100) g;
CREATE MATERIALIZED VIEW mv AS SELECT id FROM r;
CREATE DOMAIN dated AS timestamptz DEFAULT now();
CREATE DOMAIN lowered AS text DEFAULT lower('A');
CREATE TABLE elder (id int);
CREATE TABLE heir () INHERITS (elder);
INSERT INTO heir SELECT generate_series(1, 100);
CREATE TABLE gen (a int, g int GENERATED ALWAYS AS (a * 2) STORED);
INSERT INTO gen SELECT generate_series(1, 100);
CREATE TABLE ready (id int, k int);
CREATE INDEX ready_i ON ready (id);
CREATE TABLE top (id int, k int) PARTITION BY RANGE (k);
CREATE TABLE top_1 PARTITION OF top FOR VALUES FROM (0) TO (500);
INSERT INTO top SELECT g, g FROM generate_series(1, 100) g;
CREATE INDEX top_i ON ONLY top (id);
CREATE INDEX top_1_i ON top_1 (id);
ALTER TABLE top_1 ADD CONSTRAINT later CHECK (id > 0) NOT VALID;
CREATE TYPE pair AS (x int);
CREATE TABLE pairs (a pair, b pair, CONSTRAINT proof CHECK (a IS NOT NULL));
INSERT INTO pairs SELECT ROW(1)::pair, ROW(1)::pair FROM generate_series(1, 100);
CREATE TABLE cut (id int, a int, CONSTRAINT proof CHECK (a IS NOT NULL)) PARTITION BY RANGE (id);
CREATE TABLE cut_1 PARTITION OF cut FOR VALUES FROM (0) TO (500);
INSERT INTO cut SELECT g, g FROM generate_series(1, 100) g;
CREATE TABLE small (a int);
CREATE DOMAIN outer_plain AS plain;
CREATE FUNCTION unproven() RETURNS void LANGUAGE sql AS 'ALTER TABLE m.t DROP CONSTRAINT proof';
CREATE SCHEMA n;
CREATE DOMAIN n.hidden AS int CHECK (VALUE > 0);
CREATE TYPE mood AS ENUM ('a');
CREATE TABLE bare (id int, k int) PARTITION BY RANGE (k);
ANALYZE`

const STATEMENTS = [
  'ALTER TABLE t ADD COLUMN n int',
  'ALTER TABLE t ADD COLUMN n int NOT NULL DEFAULT 5',
  'ALTER TABLE t ADD COLUMN n timestamptz DEFAULT now()',
  'ALTER TABLE t ADD COLUMN n uuid DEFAULT gen_random_uuid()',
  'ALTER TABLE t ADD COLUMN n serial',
  'ALTER TABLE t ADD COLUMN n int GENERATED ALWAYS AS IDENTITY',
  'ALTER TABLE t ADD COLUMN n int GENERATED ALWAYS AS (a * 2) STORED',
  'ALTER TABLE t ADD COLUMN n positive',
  'ALTER TABLE t ADD COLUMN n m.derived',
  'ALTER TABLE t ADD COLUMN n positive[]',
  'ALTER TABLE t ADD COLUMN n plain DEFAULT 3',
  'ALTER TABLE t ADD COLUMN n preset',
  'ALTER TABLE t ADD COLUMN n drawn',
  'ALTER TABLE t ADD COLUMN n drawn DEFAULT 5',
  'ALTER TABLE t ADD COLUMN n dated',
  'ALTER TABLE t ADD COLUMN n lowered',
  'ALTER TABLE t ADD COLUMN n int CHECK (n > 0)',
  'ALTER TABLE t ADD COLUMN n int UNIQUE',
  'ALTER TABLE t ADD COLUMN n int REFERENCES r',
  'ALTER TABLE t ADD COLUMN n int DEFAULT 3 REFERENCES r',
  'ALTER TABLE t ALTER COLUMN f TYPE bigint',
  'ALTER TABLE t ALTER COLUMN b TYPE varchar(20)',
  'ALTER TABLE t ALTER COLUMN b TYPE varchar(5)',
  'ALTER TABLE t ALTER COLUMN e SET NOT NULL',
  'ALTER TABLE t ALTER COLUMN e DROP NOT NULL',
  'ALTER TABLE elder ADD CHECK (id > 0)',
  'ALTER TABLE elder ADD COLUMN n serial',
  'ALTER TABLE ONLY top ADD UNIQUE (id, k)',
  'ALTER INDEX top_i ATTACH PARTITION top_1_i',
  'ALTER TABLE t ALTER COLUMN a SET DEFAULT 5',
  'ALTER TABLE t DROP COLUMN b',
  'ALTER TABLE t ADD CHECK (a > -9)',
  'ALTER TABLE t ADD CHECK (a > -9) NOT VALID',
  'ALTER TABLE t VALIDATE CONSTRAINT later',
  'ALTER TABLE t VALIDATE CONSTRAINT t_fk',
  'ALTER TABLE t ADD UNIQUE (a)',
  'ALTER TABLE t ADD EXCLUDE (a WITH =)',
  'ALTER TABLE t ADD CONSTRAINT q UNIQUE USING INDEX t_u',
  'ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES r',
  'ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES r NOT VALID',
  'ALTER TABLE t SET (fillfactor = 50)',
  'ALTER TABLE t SET UNLOGGED',
  'ALTER TABLE t ENABLE ROW LEVEL SECURITY',
  'CREATE INDEX i ON t (b)',
  'CREATE INDEX i ON part (id)',
  'CREATE INDEX i ON ONLY part (id)',
  'REINDEX TABLE t',
  'CLUSTER t USING t_a',
  "UPDATE t SET b = 'q'",
  'DELETE FROM t WHERE e < 3',
  'ALTER TABLE part ATTACH PARTITION loose FOR VALUES FROM (600) TO (800)',
  'CREATE TABLE part_2 PARTITION OF part FOR VALUES FROM (600) TO (800)',
  'ALTER TABLE part ADD COLUMN n float DEFAULT random()',
  'ALTER TABLE part ADD CHECK (id > 0)',
  'ALTER TABLE part ADD PRIMARY KEY (id, k)',
]

const NN = 'ALTER TABLE t ALTER COLUMN a SET NOT NULL'

/** The last statement of each does what it says only because of the ones before it. */
const SEQUENCES: readonly (readonly [what: string, ...statements: string[]])[] = [
  ['nothing', NN],
  ['nothing', 'ALTER TABLE t DROP CONSTRAINT later', NN],
  [
    'nothing',
    'ALTER TABLE t ADD CONSTRAINT c CHECK (e IS NOT NULL)',
    'ALTER TABLE t ALTER COLUMN e SET NOT NULL',
  ],
  ['read', 'ALTER TABLE t DROP CONSTRAINT proof', NN],
  ['read', `${NN}, DROP CONSTRAINT proof`],
  ['read', 'ALTER TABLE t DROP COLUMN a CASCADE', 'ALTER TABLE t ADD COLUMN a int DEFAULT 1', NN],
  ['read', "DO $$ BEGIN EXECUTE 'ALTER TABLE m.t DROP CONSTRAINT proof'; END $$", NN],
  ['read', 'SELECT unproven()', NN],
  [
    'read',
    'ALTER TABLE cut DROP CONSTRAINT proof',
    'ALTER TABLE cut_1 ALTER COLUMN a SET NOT NULL',
  ],
  ['read', 'ALTER TABLE pairs ALTER COLUMN a SET NOT NULL'],
  [
    'read',
    'ALTER TABLE pairs ADD CONSTRAINT c CHECK (b IS NOT NULL)',
    'ALTER TABLE pairs ALTER COLUMN b SET NOT NULL',
  ],
  [
    'read',
    'ALTER TABLE ONLY elder ADD CONSTRAINT c CHECK (id IS NOT NULL) NO INHERIT',
    'ALTER TABLE elder ALTER COLUMN id SET NOT NULL',
  ],
  ['rewrite', 'ALTER DOMAIN plain ADD CHECK (VALUE > 0)', 'ALTER TABLE t ADD COLUMN n outer_plain'],
  [
    'rewrite',
    'DO $$ BEGIN CREATE DOMAIN m.made AS int CHECK (VALUE > 0); END $$',
    'ALTER TABLE t ADD COLUMN n made',
  ],
  ['rewrite', 'ALTER SCHEMA n RENAME TO n2', 'ALTER TABLE t ADD COLUMN n n2.hidden'],
  [
    'rewrite',
    'ALTER DOMAIN outer_plain RENAME TO other',
    'ALTER DOMAIN plain ADD CHECK (VALUE > 0)',
    'ALTER TABLE t ADD COLUMN n other',
  ],
  ['rewrite', `CREATE DOMAIN strict AS int NOT NULL`, `${NN}, ADD COLUMN n strict DEFAULT 1`],
  ['rewrite', 'ALTER TABLE t ADD COLUMN n serial, ALTER COLUMN e TYPE bigint'],
  ['read', 'ALTER TABLE t RENAME TO u', 'ALTER TABLE u VALIDATE CONSTRAINT later'],
  ['read', 'ALTER TABLE t SET SCHEMA n', 'ALTER TABLE n.t VALIDATE CONSTRAINT later'],
  ['read', 'DROP INDEX t_a', 'ALTER TABLE t VALIDATE CONSTRAINT later'],
  ['read', 'REINDEX INDEX t_a', 'ALTER TABLE t VALIDATE CONSTRAINT later'],
  [
    'rewrite',
    'ALTER TABLE m.small RENAME TO old',
    'ALTER TABLE m.t RENAME TO small',
    'ALTER TABLE m.small ALTER COLUMN a TYPE bigint',
  ],
  [
    'read',
    'ALTER TABLE m.loose RENAME TO loose_1',
    'CREATE TABLE m.loose (id int, k int) PARTITION BY RANGE (k)',
    'ALTER TABLE m.loose ATTACH PARTITION m.loose_1 DEFAULT',
    'ALTER TABLE m.loose ADD FOREIGN KEY (id) REFERENCES m.r (id)',
  ],
  [
    'read',
    'ALTER TABLE t ADD CONSTRAINT late FOREIGN KEY (e) REFERENCES r NOT VALID',
    'ALTER TABLE t VALIDATE CONSTRAINT late',
  ],
  [
    'nothing',
    'CREATE TABLE seeded (id int)',
    'CREATE TABLE child (id int, r int)',
    'INSERT INTO seeded VALUES (1)',
    'ALTER TABLE child ADD FOREIGN KEY (r) REFERENCES r (id)',
  ],
  [
    'read',
    'CREATE TABLE loose_2 (LIKE loose)',
    'ALTER TABLE bare ATTACH PARTITION loose DEFAULT',
    'ALTER TABLE bare ATTACH PARTITION loose_2 FOR VALUES FROM (0) TO (5)',
    'ALTER TABLE bare ADD CHECK (id > 0)',
  ],
  [
    'read',
    'CREATE TABLE loose_2 (LIKE part)',
    'ALTER TABLE part DETACH PARTITION part_d',
    'ALTER TABLE part ATTACH PARTITION loose_2 DEFAULT',
    'ALTER TABLE part ADD CHECK (id > 0)',
  ],
  [
    'nothing',
    'CREATE TABLE child (id int, r int)',
    'ALTER TABLE child ADD FOREIGN KEY (r) REFERENCES r (id)',
  ],
  ['nothing', 'ALTER TABLE cut DROP COLUMN a CASCADE', 'COMMENT ON TABLE t IS NULL'],
  ['nothing', 'ALTER TABLE elder ADD COLUMN a int', 'ALTER TABLE elder DROP COLUMN a', NN],
  [
    'nothing',
    'ALTER TABLE part DETACH PARTITION part_1',
    'DROP TABLE part_d',
    'ALTER TABLE part ADD CHECK (id > 0)',
  ],
  ['nothing', 'DO $$ BEGIN END $$', 'ALTER TABLE t ADD COLUMN n text'],
  ['nothing', 'DO $$ BEGIN END $$', 'ALTER TABLE t ADD COLUMN n mood'],
  [
    'nothing',
    'DO $$ BEGIN END $$',
    "CREATE TYPE made AS ENUM ('a')",
    'ALTER TABLE t ADD COLUMN n made',
  ],
  [
    'nothing',
    'ALTER TABLE t ADD COLUMN n int DEFAULT 1',
    'ALTER TABLE t ADD CONSTRAINT c CHECK (n IS NOT NULL) NOT VALID',
    'ALTER TABLE t VALIDATE CONSTRAINT c',
    'ALTER TABLE t ALTER COLUMN n SET NOT NULL',
  ],
  ['nothing', 'ALTER TABLE t RENAME TO u', 'ALTER TABLE u ALTER COLUMN a SET NOT NULL'],
  [
    'read',
    'ALTER TABLE t ADD CONSTRAINT c CHECK (e IS NOT NULL)',
    'ALTER TABLE t ALTER COLUMN e TYPE pair USING ROW(e)::pair',
    'ALTER TABLE t ALTER COLUMN e SET NOT NULL',
  ],
  [
    'read',
    'ALTER TABLE t RENAME CONSTRAINT proof TO proof2',
    'ALTER TABLE t VALIDATE CONSTRAINT later',
  ],
  ['read', 'ALTER TABLE IF EXISTS absent RENAME TO t', 'ALTER TABLE t VALIDATE CONSTRAINT later'],
  [
    'read',
    'CREATE TABLE np (id int, k int) PARTITION BY RANGE (k)',
    'ALTER TABLE np ATTACH PARTITION loose FOR VALUES FROM (0) TO (5000)',
    'ALTER TABLE np ADD CHECK (id > 0)',
  ],
  [
    'index',
    'CREATE TABLE np (id int, k int) PARTITION BY RANGE (k)',
    'ALTER TABLE np ATTACH PARTITION loose FOR VALUES FROM (0) TO (5000)',
    'CREATE INDEX i ON np (id)',
  ],
  [
    'read',
    'ALTER TABLE bare ATTACH PARTITION loose DEFAULT',
    'CREATE TABLE x PARTITION OF bare FOR VALUES FROM (0) TO (5)',
  ],
  [
    'read',
    'ALTER TABLE bare ATTACH PARTITION loose DEFAULT',
    'ALTER TABLE bare ADD CHECK (id > 0)',
  ],
  ['read', 'ALTER TABLE heir NO INHERIT elder', 'ALTER TABLE heir ADD CHECK (id > 0)'],
  [
    'read',
    'ALTER TABLE part RENAME TO part2',
    'CREATE TABLE x PARTITION OF part2 FOR VALUES FROM (600) TO (700)',
  ],
  ['nothing', 'ALTER TABLE top RENAME TO q', 'CREATE INDEX i ON ONLY q (id)'],
  [
    'read',
    'ALTER TABLE t RENAME TO u',
    'CREATE TABLE t (a int)',
    'ALTER TABLE u VALIDATE CONSTRAINT later',
  ],
  [
    'read',
    'ALTER TABLE small RENAME TO old',
    'ALTER TABLE t RENAME TO small',
    'ALTER TABLE small ADD CHECK (a > 0)',
  ],
]

describe.each(matrix().map((s) => [s.major, s] as const))(
  'work on existing rows on PostgreSQL %i',
  (major, server) => {
    it('is told as it happens', async () => {
      const db = `exdb_it_row_work_${major}`
      await runAsSuperuser(server, 'postgres', [
        `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`,
        `CREATE DATABASE ${db}`,
      ])
      await loadParser(major)
      const client = await superuserClient(serverFor(major), db)
      try {
        await client.query(SETUP)
        const text = { getTypeParser: () => (v: string) => v }
        const reader = {
          query: async (q: { text: string }) =>
            (await client.query({ text: q.text, types: text as never })).rows.map(
              (r) => new TargetRow(r),
            ),
        } as unknown as CatalogReader
        const sizes = await relationSizes(reader)
        const links = await relationLinks(reader)
        // A partitioned table is as large as its partitions together.
        expect(sizes.get('m.part')).toMatchObject({
          relkind: 'p',
          bytes: (sizes.get('m.part_1')?.bytes ?? 0) + (sizes.get('m.part_d')?.bytes ?? 0),
          rows: 101,
        })
        expect(sizes.get('m.t')).toMatchObject({ rows: 100 })
        expect(sizes.get('m.t')?.indexBytes).toBeGreaterThan(0)

        const files = async () =>
          new Map(
            (
              await client.query(
                `SELECT c.oid::text, c.relfilenode::text AS file, c.relkind::text AS kind,
                        coalesce(o.relname, c.relname)::text AS name,
                        pg_stat_get_xact_tuples_returned(c.oid)::int AS read
                   FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid
                   LEFT JOIN pg_class o ON o.oid = i.indrelid
                  WHERE c.relnamespace::regnamespace::text IN ('m', 'n', 'n2') AND c.relkind IN ('r', 'i', 'm')`,
              )
            ).rows.map((r) => [r.oid as string, r]),
          )
        const parents = new Map([
          ...(links?.partitions.map((p) => [p.partition, p.parent] as const) ?? []),
          ...(links?.inheritors.map((i) => [i.child, i.parent] as const) ?? []),
        ])
        const wrong: string[] = []
        const newer = major < 17 ? [] : ['ALTER TABLE gen ALTER COLUMN g SET EXPRESSION AS (a * 3)']
        for (const sql of [...STATEMENTS, ...newer]) {
          await client.query('BEGIN')
          const before = await files()
          await client.query(sql)
          const done = new Map<string, string>()
          const existing = new Set([...before.values()].map((f) => f.name))
          for (const [oid, f] of await files()) {
            if (!existing.has(f.name)) continue
            const on = parents.get(`m.${f.name}`) ?? `m.${f.name}`
            const old = before.get(oid)
            if (f.kind !== 'i' && f.file !== old?.file) done.set(on, 'rewrite')
            else if (f.kind === 'i' && f.file !== old?.file && done.get(on) !== 'rewrite')
              done.set(on, 'index')
            else if (f.kind !== 'i' && f.read > (old?.read ?? 0) && !done.has(on))
              done.set(on, 'read')
          }
          await client.query('ROLLBACK')
          const analysis = analyzeMigrationSql(major, `${sql};\n`)
          if (!analysis.ok) throw new Error(sql)
          const statements = new LinkedLocks(sizes, links).apply(analysis.statements, ['m'])
          const told = new Map(
            rowWork(statements, true).items.map((w) => {
              const on = w.relation.startsWith('m.') ? w.relation : `m.${w.relation}`
              return [parents.get(on) ?? on, w.work]
            }),
          )
          for (const on of new Set([...done.keys(), ...told.keys()])) {
            const [is, says] = [done.get(on) ?? 'nothing', told.get(on) ?? 'nothing']
            const fits =
              is === says ||
              // Only the old type tells; the plan says that it is possible.
              says === 'possible_rewrite' ||
              (says === 'change' && is === 'read')
            if (!fits) wrong.push(`${sql}: ${on} is ${is}, told ${says}`)
          }
        }
        expect(wrong).toEqual([])

        const relations = sizes
        const provenNotNull = await provenNotNullColumns(reader)
        const order = ['nothing', 'read', 'index', 'possible_rewrite', 'rewrite']
        for (const [expected, ...steps] of SEQUENCES) {
          const what = steps.join('; ')
          await client.query('BEGIN')
          const names = new Map([...(await files())].map(([oid, f]) => [oid, f.name as string]))
          for (const sql of steps.slice(0, -1)) await client.query(sql)
          const before = await files()
          await client.query(steps.at(-1) ?? '')
          const after = await files()
          const held = await client.query(
            `SELECT relation::text AS oid, bool_or(mode = 'AccessExclusiveLock') AS everything,
                    bool_or(mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock')) AS writes
               FROM pg_locks WHERE locktype = 'relation' AND pid = pg_backend_pid() GROUP BY 1`,
          )
          await client.query('ROLLBACK')
          let is = 'nothing'
          let worked: string | undefined
          for (const [oid, old] of before) {
            const now = after.get(oid)
            if (now === undefined || now.kind === 'i') continue
            const does =
              now.file !== old.file ? 'rewrite' : now.read > old.read ? 'read' : 'nothing'
            if (order.indexOf(does) <= order.indexOf(is)) continue
            is = does
            worked = oid
          }
          for (const [oid, made] of after) {
            const table = [...before].find(([, f]) => f.kind !== 'i' && f.name === made.name)
            if (made.kind !== 'i' || before.has(oid) || table === undefined) continue
            if (is === 'rewrite' || made.name === 'q') continue
            is = 'index'
            worked = table[0]
          }
          expect(is, `the server: ${what}`).toBe(expected)

          const id = '01MAG7Q8Z5N6P7Q8R9S0T1V2W3'
          const report = lintBundles(
            [
              {
                directory: `${id}_x`,
                files: new Map(
                  [
                    [
                      'migration.yaml',
                      `schema: exponetdb.migration/v1\nid: ${id}\nname: x\ndescription: A sequence of statements.\ndependsOn: []\nexecution:\n  transactional: true\n  role: owner\n  searchPath: [m]\ncompatibility:\n  declared: destructive\n  notes: x\nverification:\n  expectations: auto\n  runtimeChecks: none\n`,
                    ],
                    ['up.sql', `${steps.join(';\n')};\n`],
                  ].map(([name, text]) => [name, new TextEncoder().encode(text)] as never),
                ),
                projectDefaults: undefined,
              } as never,
            ],
            {
              major,
              project: null,
              tier: 'prod',
              catalog: {
                source: 'live',
                observedAt: '2026-12-23T00:00:00Z',
                relations,
                provenNotNull,
                links,
              } as never,
            },
          )
          expect(
            report.bundles[0]?.statements.length,
            JSON.stringify(report.bundles[0]?.findings),
          ).toBe(steps.length)
          const statements = report.bundles[0]?.statements ?? []
          const told = rowWork(statements, true, (i, l) => onNewTable(statements, ['m'], i, l))
          const last = told.items.filter((w) => w.statement === steps.length && w.bytes !== 0)
          const says = last.reduce(
            (m, w) => (order.indexOf(w.work) > order.indexOf(m) ? w.work : m),
            'nothing',
          )
          const fits = is === says || (is === 'rewrite' && says === 'possible_rewrite')
          if (!fits) wrong.push(`${what}: is ${is}, told ${says}`)
          if (worked === undefined || last.length === 0) continue
          const lock = held.rows.find((l) => l.oid === worked)
          const waits = lock?.everything ? 'everything' : lock?.writes ? 'writes' : 'nothing'
          for (const w of last) {
            // The other side of a foreign key has a lock of its own.
            if ((w.relation === 'm.r') !== (names.get(worked) === 'r')) continue
            if (w.blocks !== waits && w.blocks !== 'unknown') {
              wrong.push(`${what}: ${waits} waits, told ${w.blocks}`)
            }
            const size = sizes.get(`m.${names.get(worked)}`)?.bytes ?? null
            const own = names.get(worked) === 'heir' ? w.bytes : size
            if (w.bytes !== null && w.bytes !== own)
              wrong.push(`${what}: ${own} bytes, told ${w.bytes}`)
          }
        }
        expect(wrong).toEqual([])
      } finally {
        await client.end()
        await runAsSuperuser(server, 'postgres', [`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`])
      }
    }, 60_000)
  },
)

const work = (sql: string, searchPath = ['m']) => {
  const analysis = analyzeMigrationSql(17, sql)
  if (!analysis.ok) throw new Error(sql)
  const sizes = new Map([['m.t', { relkind: 'r', bytes: 800, indexBytes: 200, rows: 10 }]])
  return rowWork(new LinkedLocks(sizes).apply(analysis.statements, searchPath), true)
}

describe('row work', () => {
  it('counts the locks held since earlier statements of the transaction', async () => {
    await loadParser(17)
    expect(
      work(
        'ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID;\nALTER TABLE m.t VALIDATE CONSTRAINT c;\n',
      ).items,
    ).toEqual([
      {
        statement: 2,
        relation: 'm.t',
        work: 'read',
        bytes: 800,
        rows: 10,
        extraBytes: 0,
        blocks: 'everything',
      },
    ])
    expect(work('ALTER TABLE t VALIDATE CONSTRAINT c;\n').items).toMatchObject([
      { blocks: 'nothing' },
    ])
  })

  it('knows that a lock reaches partitions and heirs, and their size', () => {
    const analysis = analyzeMigrationSql(
      17,
      'ALTER TABLE m.p ADD CONSTRAINT c CHECK (a > 0) NOT VALID;\nALTER TABLE m.p_1 VALIDATE CONSTRAINT c;\nALTER TABLE m.elder ADD CHECK (a > 0);\n',
    )
    if (!analysis.ok) throw new Error('syntax')
    const links = {
      foreignKeys: [],
      partitions: [{ parent: 'm.p', partition: 'm.p_1', isDefault: false }],
      inheritors: [{ parent: 'm.elder', child: 'm.heir' }],
      views: new Set<string>(),
      checkedDomains: new Set<string>(),
      computedDomains: new Set<string>(),
      derivedDomains: [],
      rowColumns: new Set<string>(),
      types: new Map(),
    }
    const sizes = new Map([
      ['m.elder', { bytes: 1, indexBytes: 0, rows: 1 }],
      ['m.heir', { bytes: 20, indexBytes: 0, rows: 5 }],
    ])
    const linked = new LinkedLocks(sizes, links).apply(analysis.statements, ['m'])
    expect(rowWork(linked, true).items).toMatchObject([
      { statement: 2, relation: 'm.p_1', bytes: null, blocks: 'everything' },
      { statement: 3, relation: 'm.elder', bytes: 21, rows: 6 },
    ])
  })

  it('tells the space of a rewrite, and nothing it does not know', () => {
    expect(work('ALTER TABLE t ADD COLUMN n serial;\n').items).toMatchObject([
      { work: 'rewrite', extraBytes: 1000, blocks: 'everything' },
    ])
    expect(work('CREATE INDEX i ON t (a);\n').items).toMatchObject([
      { work: 'index', extraBytes: null, blocks: 'writes' },
    ])
    expect(work('CLUSTER elsewhere;\n').items).toMatchObject([
      { bytes: null, rows: null, extraBytes: null },
    ])
    expect(work('UPDATE t SET a = 1 WHERE a = 2;\n').items).toMatchObject([
      { work: 'change', extraBytes: null, blocks: 'changed_rows' },
    ])
  })

  it('knows a domain an earlier statement made', () => {
    expect(
      work(
        'CREATE DOMAIN base AS int NOT NULL;\nCREATE DOMAIN d AS base;\nALTER TABLE t ADD COLUMN n d;\n',
      ).items,
    ).toMatchObject([{ statement: 3, work: 'rewrite' }])
    for (const change of [
      'ALTER DOMAIN d ADD CHECK (VALUE > 0)',
      'ALTER DOMAIN d SET NOT NULL',
      'ALTER DOMAIN d SET DEFAULT random()',
    ]) {
      expect(
        work(`CREATE DOMAIN d AS int;\n${change};\nALTER TABLE t ADD COLUMN n d;\n`).items.at(-1),
        change,
      ).toMatchObject({ statement: 3, work: 'rewrite' })
    }
    const made = 'CREATE DOMAIN d AS int NOT NULL;\n'
    expect(
      work(`${made}ALTER DOMAIN d RENAME TO e;\nALTER TABLE t ADD COLUMN n e;\n`).items,
    ).toMatchObject([{ statement: 3, work: 'rewrite' }])
    expect(
      work(`${made}ALTER DOMAIN d SET SCHEMA s;\nALTER TABLE t ADD COLUMN n s.d;\n`).items,
    ).toMatchObject([{ statement: 3, work: 'rewrite' }])
    const computed = 'CREATE DOMAIN d AS float DEFAULT random();\nALTER TABLE t ADD COLUMN n d'
    expect(work(`${computed};\n`).items).toMatchObject([{ work: 'rewrite' }])
    expect(work(`${computed} DEFAULT 1;\n`).items).toEqual([])
    expect(work('CREATE DOMAIN d AS int;\nALTER TABLE t ADD COLUMN n d;\n').items).toEqual([])
  })

  it('holds a hundred and counts the rest', () => {
    const many = work('CREATE INDEX ON t (a);\n'.repeat(103))
    expect([many.items.length, many.more]).toEqual([100, 3])
  })
})
