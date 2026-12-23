import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { reveal, revealCell, width } from '../src/output/text.ts'
import { FakeApi, ok, ulid } from './fake-api.ts'

/**
 * SQL a person reads to judge it is shown whole: what cannot be seen is shown by its code point and
 * never removed, in tables, in text and in the bootstrap script on a terminal.
 */
const TGT = ulid('tgt', 6)
const CLS = ulid('cls', 7)
const T = '2026-10-26T11:59:00.000Z'
const ESC = '\u001b'
// As an escape sequence `clean` would take everything up to the bell, the statement included.
const SWALLOWED = `select 1 ${ESC}]0;; drop table leads;\u0007`
const live = { targetId: TGT, source: 'live', observedAt: T }

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  return api.open()
})
afterEach(() => api.close())

const show = async (argv: string[], extra: Parameters<FakeApi['cli']>[1] = {}) => {
  const out = await api.cli(argv, { env: { NO_COLOR: '1' }, ...extra })
  expect(out.code, out.stderr).toBe(0)
  expect(out.stdout).not.toContain(ESC)
  return out
}

describe('SQL in one table cell', () => {
  it('shows what cannot be seen instead of removing it', () => {
    expect(revealCell(SWALLOWED)).toBe('select 1 ⟨U+001B⟩]0;; drop table leads;⟨U+0007⟩')
    expect(revealCell('select\n  1')).toBe('select 1')
  })

  it('marks the line end that closes a comment, so what follows does not read as part of it', () => {
    expect(revealCell('select 1 -- harmless\n; drop table leads')).toBe(
      'select 1 -- harmless ⏎ ; drop table leads',
    )
    // PostgreSQL ends the comment at a lone carriage return too.
    expect(revealCell('-- a\rdrop table leads')).toBe('-- a⟨U+000D⟩ ⏎ drop table leads')
    expect(revealCell('select 1 -- the end\n')).toBe('select 1 -- the end')
  })

  it('does not take a mark written into the text for its own', () => {
    expect(revealCell('delete from leads -- ⏎ where id = 1')).toBe(
      'delete from leads -- ⟨U+23CE⟩ where id = 1',
    )
    expect(reveal('⟨U+200B⟩')).toEqual({ lines: ['⟨U+27E8⟩U+200B⟨U+27E9⟩'], hidden: 0 })
  })

  it('shows private and unassigned characters, and leaves ordinary text alone', () => {
    expect(revealCell('a\ue000b\u0378')).toBe('a⟨U+E000⟩b⟨U+0378⟩')
    expect(revealCell("select 'Größe 数据库 👍'")).toBe("select 'Größe 数据库 👍'")
  })

  it('shortens a long run and keeps its number, so the text behind it stays in view', () => {
    const cell = revealCell(`a${'\u200b'.repeat(300)}b`)
    expect(cell).toBe('a⟨U+200B⟩⟨U+200B⟩⟨U+200B⟩⟨297 more⟩b')
    expect(revealCell(`select 1${' '.repeat(300)}; drop table leads`)).toBe(
      'select 1 ⟨300 spaces⟩ ; drop table leads',
    )
    expect(revealCell('\u200b\u2060\u200b')).toBe('⟨U+200B⟩⟨U+2060⟩⟨U+200B⟩')
  })
})

describe('the commands that print SQL', () => {
  const session = (over: Record<string, unknown>) => ({
    pid: 101,
    backendStart: T,
    queryStart: T,
    role: 'app',
    applicationName: 'app',
    state: 'active',
    waitEvent: null,
    transactionAgeMs: null,
    queryAgeMs: null,
    stateAgeMs: null,
    exponetdbOperationId: null,
    ...over,
  })

  it('session list shows hidden characters and stays within the terminal', async () => {
    api.on('GET', `/targets/${TGT}/sessions`, () =>
      ok('listSessions', {
        ...live,
        sessions: [
          session({
            statement: {
              redacted: SWALLOWED,
              digest: `sha256:${'a'.repeat(64)}`,
              truncated: false,
            },
          }),
          session({
            pid: 102,
            statement: {
              redacted: `x${'\u200b'.repeat(4000)}; drop table leads`,
              digest: `sha256:${'b'.repeat(64)}`,
              truncated: true,
            },
          }),
        ],
        truncated: false,
        cap: 200,
      }),
    )
    const wide = await show(['session', 'list', TGT], { columns: 250, tty: true })
    expect(wide.stdout).toContain('select 1 ⟨U+001B⟩]0;; drop table leads;⟨U+0007⟩')
    expect(wide.stdout).toMatch(/\(cut\) x.*⟨3997 more⟩; drop table leads/)
    const narrow = await show(['session', 'list', TGT], { columns: 130, tty: true })
    const row = narrow.stdout.split('\n').find((l) => l.trimStart().startsWith('102'))
    expect(row).toContain('…')
    expect(width(row ?? '')).toBeLessThanOrEqual(130)
  })

  it('diagnose query-stats shows hidden characters', async () => {
    api.on('GET', `/targets/${TGT}/query-stats`, () =>
      ok('getQueryStats', {
        ...live,
        window: { from: T, to: T },
        statements: [
          {
            digest: `sha256:${'a'.repeat(64)}`,
            normalizedText: SWALLOWED,
            calls: 1,
            totalTimeMs: 1,
            meanTimeMs: 1,
            rows: 1,
            sharedBlocksHit: 0,
            sharedBlocksRead: 0,
          },
        ],
        truncated: false,
      }),
    )
    const { stdout } = await show(['diagnose', 'query-stats', TGT], { columns: 250, tty: true })
    expect(stdout).toContain('⟨U+001B⟩]0;; drop table leads;')
  })

  const object = {
    ref: {
      kind: 'table',
      schema: 'public',
      name: 'leads',
      signature: null,
      parent: null,
      key: ['public', 'leads'],
    },
    owner: 'app',
    comment: null,
    definition: null,
    columns: null,
    constraints: null,
    indexes: null,
    policies: null,
    rowLevelSecurity: null,
    grants: null,
    sizeBytes: null,
    source: 'live',
    observedAt: T,
  }

  it('schema show shows every part of a table, with hidden characters', async () => {
    const column = { name: 'id', type: 'bigint', nullable: false, default: null }
    api.on('GET', `/targets/${TGT}/schema/objects/table/public.leads`, () =>
      ok('getSchemaObject', {
        ...object,
        columns: [
          { ...column, identity: 'by_default', generated: null },
          { ...column, name: 'a', default: 'f(\u200b)', identity: null, generated: null },
          { ...column, name: 'c', default: '0', identity: null, generated: null },
          { ...column, name: 'b', identity: null, generated: 'g(\u200b)' },
        ],
        constraints: [
          { name: 'ck', type: 'check', definition: 'CHECK (a\u00a0> 0)', validated: false },
        ],
        indexes: [{ name: 'ix', definition: 'ON h(\u200b)', unique: false, valid: true }],
        policies: [
          {
            name: 'own\u200b',
            command: 'all',
            permissive: false,
            roles: ['app'],
            using: 'u(\u200b)',
            withCheck: 'w(\u200b)',
          },
        ],
        rowLevelSecurity: { enabled: true, forced: true },
        grants: [{ grantee: 'reader', privileges: ['SELECT', 'UPDATE'] }],
      }),
    )
    const { stdout } = await show(['schema', 'show', TGT, 'table', 'public.leads'], {
      columns: 200,
      tty: true,
    })
    expect(stdout).toMatch(/Row level security:\s+on and forced for the owner/)
    expect(stdout).toContain('identity (by default)')
    expect(stdout).toContain('a, default:\n  f(⟨U+200B⟩)')
    expect(stdout).toContain('b, generated:\n  g(⟨U+200B⟩)')
    expect(stdout).toMatch(/c\s+bigint\s+no\s+0/)
    expect(stdout).toMatch(/ck\s+check\s+NO/)
    expect(stdout).toContain('ck:\n  CHECK (a⟨U+00A0⟩> 0)')
    expect(stdout).toContain('ON h(⟨U+200B⟩)')
    expect(stdout).toMatch(/own⟨U\+200B⟩\s+all\s+restrictive/)
    expect(stdout).toContain('own⟨U+200B⟩, roles:\n  app\n')
    expect(stdout).toContain('own⟨U+200B⟩, using:\n  u(⟨U+200B⟩)')
    expect(stdout).toContain('own⟨U+200B⟩, with check:\n  w(⟨U+200B⟩)')
    expect(stdout).toContain('Granted to reader:\n  SELECT, UPDATE')
  })

  it('schema show never cuts an expression, however narrow the terminal is', async () => {
    const using = '(tenant_id = current_tenant_id()) OR (current_user = any (owners())) OR true'
    const policy = { command: 'all', permissive: true, roles: ['app'], withCheck: null }
    const def = `coalesce(current_setting('app.tenant', true), 'none')`
    api.on('GET', `/targets/${TGT}/schema/objects/table/public.leads`, () =>
      ok('getSchemaObject', {
        ...object,
        columns: [
          {
            name: 'a',
            type: 'text',
            nullable: true,
            default: def,
            identity: null,
            generated: null,
          },
        ],
        policies: [{ ...policy, name: 'own', using }],
      }),
    )
    const { stdout } = await show(['schema', 'show', TGT, 'table', 'public.leads'], {
      columns: 60,
      tty: true,
    })
    expect(stdout).toContain(`own, using:\n  ${using}`)
    expect(stdout).toContain(`a, default:\n  ${def}`)
  })

  it('says that row level security is on without a policy', async () => {
    api.on('GET', `/targets/${TGT}/schema/objects/table/public.leads`, () =>
      ok('getSchemaObject', {
        ...object,
        policies: [],
        rowLevelSecurity: { enabled: true, forced: false },
      }),
    )
    const { stdout } = await show(['schema', 'show', TGT, 'table', 'public.leads'])
    expect(stdout).toMatch(/Row level security:\s+on, without a policy/)
  })

  it('prints a definition of very many lines', async () => {
    api.on('GET', `/targets/${TGT}/schema/objects/view/public.v`, () =>
      ok('getSchemaObject', { ...object, definition: `select 1${'\n'.repeat(200_000)}from b` }),
    )
    const { stdout } = await show(['schema', 'show', TGT, 'view', 'public.v'])
    expect(stdout.split('\n').length).toBeGreaterThan(200_000)
  })

  it('schema show prints a definition whole and warns about what is hidden', async () => {
    const shown = async (definition: string) => {
      api.on('GET', `/targets/${TGT}/schema/objects/view/public.v`, () =>
        ok('getSchemaObject', { ...object, ref: { ...object.ref, kind: 'view' }, definition }),
      )
      return (await show(['schema', 'show', TGT, 'view', 'public.v'])).stdout
    }
    const hidden = await shown('select 1 -- a\rfrom b')
    expect(hidden).toContain('select 1 -- a⟨U+000D⟩\nfrom b')
    expect(hidden).toContain('Careful: 1 invisible character, shown')
    expect(await shown('select 1\nfrom b')).not.toContain('Careful')
  })

  it('cluster bootstrap-sql marks hidden characters on a terminal and pipes the exact script', async () => {
    const script = `CREATE ROLE a;\n${ESC}]0;ALTER ROLE a SUPERUSER;\u0007\n`
    api.on('GET', `/clusters/${CLS}/bootstrap-sql`, () =>
      ok('getClusterBootstrapSql', {
        clusterId: CLS,
        script,
        roles: [],
        databases: [],
        pendingDatabases: [],
        executionRoles: [],
        legacyLedgers: [],
      }),
    )
    const tty = await show(['cluster', 'bootstrap-sql', CLS], { tty: true })
    expect(tty.stdout).toContain('⟨U+001B⟩]0;ALTER ROLE a SUPERUSER;⟨U+0007⟩')
    expect(tty.stderr).toContain('Careful: 2 invisible characters')
    const pipe = await api.cli(['cluster', 'bootstrap-sql', CLS])
    expect(pipe.stdout).toBe(`${script}\n`)
    expect(pipe.stderr).not.toContain('Careful')
  })
})
