import { mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/** `migration number`: the client side of the numbers a project reserves, against a fake server. */
let api: FakeApi
let repo = ''
const PRJ = ulid('prj', 1)
const ID = '01MAH87Q2JKX0156FZZGN353N3'

const cli = (argv: readonly string[]) => api.cli(argv, { cwd: repo })
const number = (n: number, over: object = {}) => ({
  number: n,
  migrationId: ID,
  name: 'add-index',
  note: null,
  state: 'reserved' as const,
  reservedAt: '2026-12-23T08:00:00.000Z',
  reservedBy: ulid('idn', 1),
  releasedAt: null,
  overtaken: false,
  skippedBefore: 0,
  ...over,
})
const sent = () => api.requests.find((r) => r.method === 'POST')?.body as Record<string, unknown>

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  repo = join(api.dir, 'repo')
  await mkdir(repo)
  expect((await cli(['init', '--project', 'demo/platform'])).code).toBe(0)
  api.on('GET', '/projects', () =>
    ok('listProjects', {
      items: [
        {
          id: PRJ,
          productId: ulid('prd', 2),
          slug: 'platform',
          path: 'demo/platform',
          displayName: 'Platform',
          evidenceOverride: {},
          managedScope: { includeSchemas: null, excludeSchemas: [] },
          revision: 1,
        },
      ],
      nextCursor: null,
    }),
  )
  api.on('POST', `/projects/${PRJ}/migration-numbers`, () =>
    ok('reserveMigrationNumber', {
      status: 'reserved',
      reservation: number(641),
      directory: `${ID}_add-index`,
      open: [number(640, { name: 'other', migrationId: ID.replace(/3$/, '4') })],
    }),
  )
})

afterEach(() => api.close())

describe('migration number', () => {
  it('reserves with an id of its own, so that a repeated request gets the same number', async () => {
    const r = await cli(['migration', 'number', 'reserve', 'add-index', '--after', '640'])
    expect(r.code, r.stderr).toBe(0)
    expect(sent()).toMatchObject({ name: 'add-index', after: 640 })
    expect(sent()['migrationId']).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
    expect(r.stdout).toContain('641')
    expect(r.stdout).toContain(`exponetdb migration new add-index --id ${ID}`)
    expect(r.stdout).toContain('other')
  })

  it('takes the highest legacy number when --after is not given', async () => {
    const config = join(repo, 'exponetdb.project.yaml')
    await mkdir(join(repo, 'legacy'))
    for (const f of ['0007_a.sql', '0012-b.sql', '0099_notes.md', 'x_0100.sql']) {
      await writeFile(join(repo, 'legacy', f), '')
    }
    await writeFile(
      config,
      [
        'schema: exponetdb.project/v1',
        'project: demo/platform',
        'layout: legacy+bundles',
        'executionRoles:',
        '  owner: demo_owner',
        'managedScope:',
        '  includeSchemas: [public]',
        '  excludeSchemas: []',
        'lintProfile: standard',
        'bundleRoots:',
        '  - migrations',
        'legacy:',
        '  directory: legacy',
        '  baseline: baseline:demo-2026',
        '',
      ].join('\n'),
    )
    const r = await cli(['migration', 'number', 'reserve', 'add-index'])
    expect(r.code, r.stderr).toBe(0)
    expect(sent()['after']).toBe(12)
    // A missing directory is said, not taken for "no number in use".
    await rename(join(repo, 'legacy'), join(repo, 'moved'))
    const missing = await cli(['migration', 'number', 'reserve', 'add-index'])
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain('--after')
    expect(api.requests.filter((q) => q.method === 'POST')).toHaveLength(1)
  })

  it('makes the bundle with the reserved id, once', async () => {
    const made = await cli(['migration', 'new', 'add-index', '--id', ID, '--json'])
    expect(made.code, made.stderr).toBe(0)
    const path = JSON.parse(made.stdout).data.path as string
    expect(path.endsWith(`${ID}_add-index`)).toBe(true)
    expect(await readdir(path)).toContain('migration.yaml')
    expect((await cli(['migration', 'new', 'again', '--id', ID])).code).toBe(EXIT.usage)
    expect((await cli(['migration', 'new', 'again', '--id', '../x'])).code).toBe(EXIT.usage)
  })

  it('shows gaps in the list and gives a number back', async () => {
    api.on('GET', `/projects/${PRJ}/migration-numbers`, () =>
      ok('listMigrationNumbers', {
        items: [
          number(641, { state: 'stored', skippedBefore: 2 }),
          number(638, { overtaken: true }),
        ],
        nextCursor: 'c2',
      }),
    )
    const list = await cli([
      'migration',
      'number',
      'list',
      '--project',
      'demo/platform',
      '--open',
      '--limit',
      '2',
    ])
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toMatch(/641.*stored.*2 before/)
    expect(list.stdout).toMatch(/638.*reserved.*overtaken/)
    expect(list.stdout).toContain(
      'migration number list --project demo/platform --open --cursor c2',
    )

    api.on('POST', `/projects/${PRJ}/migration-numbers/638/release`, () =>
      ok('releaseMigrationNumber', {
        status: 'released',
        reservation: number(638, { state: 'released', releasedAt: '2026-12-23T09:00:00.000Z' }),
      }),
    )
    const release = (n: string) =>
      cli(['migration', 'number', 'release', n, '--project', 'demo/platform'])
    const given = await release('0638')
    expect(given.code, given.stderr).toBe(0)
    expect((await release('6x')).code).toBe(EXIT.usage)
  })

  it('names the number that holds the name when the server refuses', async () => {
    api.on('POST', `/projects/${PRJ}/migration-numbers`, () =>
      refusal(409, 'MIGRATION_NUMBER_CONFLICT', {
        details: { reason: 'name_reserved', number: 640, migrationId: ID, name: 'add-index' },
      }),
    )
    const r = await cli(['migration', 'number', 'reserve', 'add-index'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('MIGRATION_NUMBER_CONFLICT')
    expect(r.stderr).toContain('640')
  })
})
