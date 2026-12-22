import { describe, expect, it } from 'vitest'
import { compareCatalogs } from '../src/catalog.ts'
import { bundleSubset, inspectDump, loadBundleSet } from '../src/index.ts'

const DB = 'exponetdb_control'
const TRAILER = [
  '--',
  '-- PostgreSQL database cluster dump complete',
  '--',
  '',
  String.raw`\unrestrict abc`,
  '',
]
const DUMP = [
  '-- PostgreSQL database cluster dump',
  'CREATE ROLE exdb_serve;',
  String.raw`\connect template1`,
  '-- PostgreSQL database dump complete',
  String.raw`\connect exponetdb_control`,
  'CREATE FUNCTION control.f() RETURNS void LANGUAGE sql AS $$',
  'COPY of a text, not a statement',
  '$$;',
  'COPY control.installation (one, installation_id) FROM stdin;',
  't\tins_1',
  String.raw`\.`,
  'COPY audit."odd ""name" (a) FROM stdin;',
  '',
  '-- PostgreSQL database cluster dump complete',
  String.raw`\\.`,
  'COPY control.fake (a) FROM stdin;',
  String.raw`\.`,
  'COPY control.empty (a) FROM stdin;',
  String.raw`\.`,
  "SELECT pg_catalog.setval('control.s_seq', 61, true);",
  '-- PostgreSQL database dump complete',
  ...TRAILER,
].join('\n')

async function* pieces(text: string, size: number): AsyncGenerator<Buffer> {
  const bytes = Buffer.from(text)
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size)
}
const read = (text: string, size = 65_536) => inspectDump(pieces(text, size), DB)

describe('reading an export', () => {
  it('counts the rows of every table, whatever the rows look like and however the bytes arrive', async () => {
    for (const size of [1, 7, 65_536]) {
      expect(await read(DUMP, size)).toMatchObject({
        database: DB,
        problems: [],
        bytes: Buffer.byteLength(DUMP),
        tables: [
          { table: 'audit."odd ""name"', rows: 4 },
          { table: 'control.empty', rows: 0 },
          { table: 'control.installation', rows: 1 },
        ],
        sequences: [{ sequence: 'control.s_seq', lastValue: '61', isCalled: true }],
        otherDatabases: [],
      })
    }
  })

  it('counts a row longer than a whole chunk once', async () => {
    const long = DUMP.replace('ins_1', 'x'.repeat(300_000))
    const report = await read(long)
    expect(report.problems).toEqual([])
    expect(report.tables.find((t) => t.table === 'control.installation')?.rows).toBe(1)
  })

  it('refuses the export at every point it can be cut off', async () => {
    const complete = DUMP.lastIndexOf('-- PostgreSQL database cluster dump complete')
    for (let end = 0; end <= complete + 44; end++) {
      expect((await read(DUMP.slice(0, end))).problems, `cut at ${end}`).not.toEqual([])
    }
  })

  it('refuses an export of one database, another cluster, and text after the end', async () => {
    const single = 'COPY control.a (a) FROM stdin;\n\\.\n-- PostgreSQL database dump complete\n'
    expect((await read(single)).problems).toEqual(['dump_not_complete_cluster'])
    const other = DUMP.replace('connect exponetdb_control', 'connect elsewhere')
    expect(await read(other)).toMatchObject({
      problems: ['dump_without_control_store'],
      otherDatabases: [{ database: 'elsewhere', tables: 3 }],
    })
    expect((await read(`${DUMP}\nCREATE ROLE late;\n`)).problems).toEqual(['dump_incomplete'])
  })

  it('reads the other forms of a database name', async () => {
    for (const connect of [
      String.raw`\connect "exponetdb_control"`,
      String.raw`\connect -reuse-previous=on "dbname='exponetdb_control'"`,
    ]) {
      const report = await read(DUMP.replace(String.raw`\connect exponetdb_control`, connect))
      expect(report.problems, connect).toEqual([])
    }
  })
})

describe('comparing definitions', () => {
  const PUBLIC =
    'schema public: owner=pg_database_owner grants=PUBLIC:USAGE, pg_database_owner:CREATE, pg_database_owner:USAGE'

  it('names what is missing and what is unexpected', () => {
    expect(compareCatalogs(new Set(['a', 'b']), new Set(['b', 'c']))).toEqual([
      { kind: 'missing', fact: 'a' },
      { kind: 'unexpected', fact: 'c' },
    ])
  })

  it('lets the empty public schema of a new database through, but no wider grant on it', () => {
    expect(compareCatalogs(new Set(), new Set([PUBLIC]))).toEqual([])
    const wider = PUBLIC.replace('PUBLIC:USAGE', 'PUBLIC:CREATE, PUBLIC:USAGE')
    expect(compareCatalogs(new Set(), new Set([wider]))).toHaveLength(1)
  })
})

describe('the bundles of an older export', () => {
  it('stand on their own only with everything they depend on', async () => {
    const set = await loadBundleSet()
    const ids = set.bundles.map((b) => b.id)
    expect(bundleSubset(set, new Set(ids.slice(0, 20)))?.bundles).toHaveLength(20)
    const needed = set.bundles.find((b) => b.dependsOn.length > 0)?.dependsOn[0]
    expect(bundleSubset(set, new Set(ids.filter((id) => id !== needed)))).toBeUndefined()
  })
})
