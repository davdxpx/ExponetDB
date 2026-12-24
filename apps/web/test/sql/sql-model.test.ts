import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { completionItems, sqlIdentifier } from '../../src/features/sql/completion.ts'
import {
  addTab,
  classificationDiagnostics,
  closeTab,
  draftDefaults,
  hiddenCharacterCount,
  LINK_MAX_CHARS,
  lineColumnAt,
  MAX_TABS,
  manifestText,
  manifestWithRollback,
  newTab,
  newUlid,
  parseDependencies,
  parseSqlLink,
  postgresMajorOf,
  queryVerdict,
  rollbackOf,
  suggestedCompatibility,
  type TabsState,
  verifySkeleton,
} from '../../src/features/sql/sql-model.ts'
import { loadTabs, saveTabs, storageKey } from '../../src/features/sql/tab-storage.ts'
import {
  RECENT_TARGETS_PREFIX,
  readRecentTargets,
  rememberTarget,
} from '../../src/features/target/recent-storage.ts'
import { leaveForSignIn } from '../../src/lib/session/session.ts'
import { forgetSqlTabs } from '../../src/lib/storage/sql-tabs.ts'
import { BIDI, classifyText, TAG, ZWSP } from './support.tsx'

const WORDS = {
  statement: (n: number, label: string, classes: string) => `S${n} ${label} ${classes}`,
  noClass: 'none',
  parseError: 'parse',
}

afterEach(() => {
  vi.restoreAllMocks()
  try {
    window.localStorage.clear()
  } catch {
    // no storage
  }
})

describe('deep links', () => {
  it('reads sql and mode as plain strings and never as JSON', () => {
    expect(parseSqlLink('?sql=1')).toEqual({ mode: undefined, sql: { kind: 'text', sql: '1' } })
    expect(parseSqlLink('?sql=%7B%22a%22%3A1%7D&mode=draft')).toEqual({
      mode: 'draft',
      sql: { kind: 'text', sql: '{"a":1}' },
    })
    expect(parseSqlLink('?mode=write').mode).toBeUndefined()
    expect(parseSqlLink('').sql).toEqual({ kind: 'none' })
  })

  it('normalizes line breaks and refuses a text over the bound instead of cutting it', () => {
    expect(parseSqlLink(`?sql=${encodeURIComponent('a\r\nb\rc')}`).sql).toEqual({
      kind: 'text',
      sql: 'a\nb\nc',
    })
    const long = parseSqlLink(`?sql=${'x'.repeat(LINK_MAX_CHARS + 1)}`)
    expect(long.sql).toEqual({ kind: 'too_long', length: LINK_MAX_CHARS + 1 })
  })

  it('counts hidden, control and direction characters but not line breaks or tabs', () => {
    expect(hiddenCharacterCount(`a\tb\nc`)).toBe(0)
    expect(hiddenCharacterCount(`${BIDI}x${ZWSP}${TAG}`)).toBe(4)
  })
})

describe('positions', () => {
  it('maps UTF-16 offsets to lines and editor columns', () => {
    const text = 'SELECT 1;\n😀 x; DROP TABLE t'
    expect(lineColumnAt(text, 0)).toEqual({ line: 1, column: 1 })
    expect(lineColumnAt(text, 10)).toEqual({ line: 2, column: 1 })
    // The emoji is two UTF-16 units: the editor's column counts both.
    expect(lineColumnAt(text, 13)).toEqual({ line: 2, column: 4 })
    expect(lineColumnAt(text, 999)).toEqual({ line: 2, column: text.length - 10 + 1 })
  })

  it('marks every statement that needs a look over its range, and nothing for another text', () => {
    const text = 'SELECT 1;\n\nDROP TABLE public.t'
    const result = classifyText(text)
    const marks = classificationDiagnostics(text, text, result, WORDS, 'query')
    // A plain read is not a finding (UXT-1 round 2 F-18): only the DROP is marked.
    expect(marks).toEqual([
      {
        line: 3,
        column: 1,
        endLine: 3,
        endColumn: 20,
        severity: 'warning',
        message: 'S2 DROP TABLE write, destructive',
      },
    ])
    expect(classificationDiagnostics(`${text} `, text, result, WORDS, 'query')).toEqual([])
  })

  it('marks a statement without a class as a warning, never as information', () => {
    const text = 'SELECT f()'
    const base = classifyText(text)
    const result = { ...base, statements: base.statements.map((s) => ({ ...s, classes: [] })) }
    const [mark] = classificationDiagnostics(text, text, result, WORDS, 'query')
    expect(mark?.severity).toBe('warning')
    expect(mark?.message).toBe('S1 SELECT none')
  })

  it('takes a SELECT the read path admits as a plain read in Query mode, not in a draft', () => {
    // The server calls every SELECT procedural: a view in it could run any code.
    const text = 'SELECT * FROM public.v'
    const result = classifyText(text)
    expect(result.statements[0]).toMatchObject({ procedural: true, readOnlyPath: true })
    expect(classificationDiagnostics(text, text, result, WORDS, 'query')).toEqual([])
    expect(classificationDiagnostics(text, text, result, WORDS, 'draft')).toHaveLength(1)
  })

  it('marks a parse error at its position', () => {
    const text = 'SELECT\nFROM'
    const result = {
      ...classifyText(''),
      status: 'parse_error' as const,
      parseError: { reason: 'syntax' as const, position: { line: 2, column: 1, offset: 7 } },
    }
    expect(classificationDiagnostics(text, text, result, WORDS, 'query')).toEqual([
      { line: 2, column: 1, severity: 'error', message: 'parse' },
    ])
  })
})

describe('the query verdict', () => {
  it('holds back a write and lets a read or an unknown go to the server', () => {
    expect(queryVerdict(classifyText('DROP TABLE t'))).toEqual({
      kind: 'write',
      classes: ['write', 'destructive'],
    })
    expect(queryVerdict(classifyText('SELECT 1'))).toEqual({ kind: 'other' })
    expect(queryVerdict({ ...classifyText('x'), status: 'parse_error' })).toEqual({ kind: 'other' })
  })
})

describe('tabs and storage', () => {
  it('keeps at most MAX_TABS tabs and always one', () => {
    let state: TabsState = { tabs: [newTab('query')], active: '' }
    for (let i = 0; i < MAX_TABS + 5; i += 1) state = addTab(state, newTab('query', `SELECT ${i}`))
    expect(state.tabs).toHaveLength(MAX_TABS)
    const only = { tabs: [newTab('draft', 'x')], active: '' }
    const closed = closeTab(only, only.tabs[0]?.id ?? '', 'query')
    expect(closed.tabs).toHaveLength(1)
    expect(closed.tabs[0]?.sql).toBe('')
  })

  it('stores only the text per target and survives refused storage', () => {
    const state = addTab(
      { tabs: [newTab('query', 'SELECT 1')], active: '' },
      newTab('draft', 'x', 'link'),
    )
    saveTabs('idn_a', 'tgt_1', state)
    const raw = window.localStorage.getItem(storageKey('idn_a', 'tgt_1')) ?? ''
    expect(JSON.parse(raw)).toEqual({
      tabs: [
        { mode: 'query', sql: 'SELECT 1', origin: 'new' },
        { mode: 'draft', sql: 'x', origin: 'link' },
      ],
      active: 1,
    })
    expect(loadTabs('idn_a', 'tgt_1')?.tabs.map((tab) => tab.sql)).toEqual(['SELECT 1', 'x'])
    expect(loadTabs('idn_a', 'tgt_2')).toBeUndefined()

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => saveTabs('idn_a', 'tgt_1', state)).not.toThrow()
    expect(loadTabs('idn_a', 'tgt_1')).toBeUndefined()
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => forgetSqlTabs()).not.toThrow()
  })

  it('keeps the tabs per person: another person on this browser never sees them', () => {
    saveTabs('idn_a', 'tgt_1', { tabs: [newTab('query', 'SELECT secret')], active: '' })
    expect(window.localStorage.getItem('exdb.sql.tabs.idn_a.tgt_1')).not.toBeNull()
    expect(loadTabs('idn_a', 'tgt_1')?.tabs.map((tab) => tab.sql)).toEqual(['SELECT secret'])
    expect(loadTabs('idn_b', 'tgt_1')).toBeUndefined()
  })

  it('never reads a key of the older shape (by target only) and removes it', () => {
    window.localStorage.setItem(
      'exdb.sql.tabs.tgt_1',
      JSON.stringify({ tabs: [{ mode: 'query', sql: 'SELECT old', origin: 'new' }], active: 0 }),
    )
    expect(loadTabs('idn_a', 'tgt_1')).toBeUndefined()
    expect(window.localStorage.getItem('exdb.sql.tabs.tgt_1')).toBeNull()
  })

  it('removes every kept tab when the session is gone, and nothing else', () => {
    saveTabs('idn_a', 'tgt_1', { tabs: [newTab('query', 'SELECT 1')], active: '' })
    saveTabs('idn_b', 'tgt_2', { tabs: [newTab('draft', 'SELECT 2')], active: '' })
    window.localStorage.setItem('exdb.sql.tabs.tgt_3', '{}')
    window.localStorage.setItem('exdb.theme', 'dark')
    rememberTarget('idn_a', 'shop/platform/staging')
    expect(readRecentTargets('idn_a')).toEqual(['shop/platform/staging'])
    const clearCache = vi.fn()
    leaveForSignIn({ location: { pathname: '/login', hash: '', assign: vi.fn() }, clearCache })
    expect(clearCache).toHaveBeenCalledTimes(1)
    const left = Object.keys(window.localStorage)
    expect(left.filter((key) => key.startsWith('exdb.sql.tabs.'))).toEqual([])
    // The shell's recent targets of every person go with the session too.
    expect(left.filter((key) => key.startsWith(RECENT_TARGETS_PREFIX))).toEqual([])
    expect(readRecentTargets('idn_a')).toEqual([])
    expect(window.localStorage.getItem('exdb.theme')).toBe('dark')
    expect(loadTabs('idn_a', 'tgt_1')).toBeUndefined()
  })

  it('ignores stored entries of another shape', () => {
    window.localStorage.setItem(
      storageKey('idn_a', 'tgt_3'),
      JSON.stringify({ tabs: [{ mode: 'write', sql: 'x', origin: 'new' }, 'junk'], active: 9 }),
    )
    expect(loadTabs('idn_a', 'tgt_3')).toBeUndefined()
  })
})

describe('the bundle draft', () => {
  it('makes ULIDs of the Crockford alphabet with the time first', () => {
    const id = newUlid(0, () => new Uint8Array(16))
    expect(id).toBe('0'.repeat(26))
    expect(newUlid()).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
  })

  it('keeps untrusted description lines inside the YAML block', () => {
    const text = manifestText({
      id: '01M4V3RV9F5XM2TB8KC6QZJ0NS',
      name: 'add-index',
      description: 'Line one\nid: 01XXXXXXXXXXXXXXXXXXXXXXXX\n\nschema: evil',
      dependsOn: ['01M4V2CT4N8PJ6GZ3YQ1RWK7HD'],
      transactional: false,
      compatibility: 'destructive',
      notes: 'Drops nothing in use',
    })
    const lines = text.split('\n')
    expect(lines.filter((line) => /^id: /.test(line))).toEqual(['id: 01M4V3RV9F5XM2TB8KC6QZJ0NS'])
    expect(lines.filter((line) => /^schema: /.test(line))).toEqual([
      'schema: exponetdb.migration/v1',
    ])
    expect(text).toContain('  schema: evil')
    expect(text).toContain('dependsOn:\n  - "01M4V2CT4N8PJ6GZ3YQ1RWK7HD"')
    expect(text).toContain('  transactional: false')
    expect(text).toContain('  declared: destructive\n  notes: |\n    Drops nothing in use')
  })

  describe('a rollback in the manifest (UXT-1 round 2 N-04)', () => {
    const ID = '01M4V3RV9F5XM2TB8KC6QZJ0NS'
    const base = {
      id: ID,
      name: 'add-notes',
      description: 'Adds the notes table.',
      dependsOn: [],
      transactional: true,
      compatibility: 'additive' as const,
      notes: '',
    }
    const UP = 'CREATE TABLE public.notes (id bigint);\n'
    const VERIFY = "SELECT to_regclass('public.notes') IS NOT NULL AS ok;\n"
    const DOWN = 'DROP TABLE public.notes;\n'
    /**
     * The bundles the draft and Revise send, as `fixtures/draft-bundles.json` holds them. The
     * server's own validation runs over that file in `tooling/test/web-draft-bundles.test.ts`
     * (REV-WEB1 R3-1: the Web may not import the migrations package); this test keeps the file
     * equal to what the Web App writes.
     */
    const bundle = (name: string, manifest: string, down?: string) => ({
      name,
      directory: `${ID}_add-notes`,
      projectDefaults: draftDefaults('migrator', ['public']),
      files: {
        'migration.yaml': manifest,
        'up.sql': UP,
        'verify.sql': VERIFY,
        ...(down === undefined ? {} : { 'down.sql': DOWN }),
      },
    })

    it('writes the bundles the server validates in the shared fixture', () => {
      const stored = manifestText({ ...base, rollback: { safety: 'safe', notes: '' } })
      const written = [
        bundle('without a rollback', manifestText(base)),
        bundle(
          'with a lossy rollback and notes',
          manifestText({
            ...base,
            rollback: { safety: 'lossy', notes: 'Rows written to notes are lost.' },
          }),
          DOWN,
        ),
        bundle(
          'a revision that changes the rollback',
          manifestWithRollback(stored, { safety: 'unsafe', notes: 'Cannot restore.' }),
          DOWN,
        ),
        bundle('a revision that removes the rollback', manifestWithRollback(stored, undefined)),
      ]
      const fixture = JSON.parse(
        readFileSync(resolve(import.meta.dirname, 'fixtures/draft-bundles.json'), 'utf8'),
      ) as { bundles: unknown[] }
      expect(fixture.bundles).toEqual(written)
    })

    it('writes a rollback block the server accepts, and none without a down.sql', () => {
      const withDown = manifestText({
        ...base,
        rollback: { safety: 'lossy', notes: 'Rows written to notes are lost.' },
      })
      expect(withDown).toContain(
        'rollback:\n  script: down.sql\n  safety: lossy\n  notes: |\n    Rows written to notes are lost.\n',
      )
      expect(manifestText(base)).not.toContain('rollback:')
    })

    it('replaces only the rollback block of a stored manifest and reads it back', () => {
      const stored = manifestText({ ...base, rollback: { safety: 'safe', notes: '' } })
      expect(rollbackOf(stored)).toEqual({ safety: 'safe', notes: '' })
      const changed = manifestWithRollback(stored, { safety: 'unsafe', notes: 'Cannot restore.' })
      expect(changed.match(/^rollback:/gm)).toHaveLength(1)
      expect(rollbackOf(changed)).toEqual({ safety: 'unsafe', notes: 'Cannot restore.' })
      expect(changed.replace(/rollback:[\s\S]*$/, '')).toBe(stored.replace(/rollback:[\s\S]*$/, ''))
      const removed = manifestWithRollback(stored, undefined)
      expect(removed).not.toContain('rollback:')
      expect(rollbackOf(removed)).toBeUndefined()
      // A key after the block survives.
      const middle = `${stored}source:\n  ticket: T-1\n`
      expect(manifestWithRollback(middle, undefined)).toContain('source:\n  ticket: T-1')
    })
  })

  it('generates a verify skeleton whose checks fail until replaced', () => {
    const skeleton = verifySkeleton(classifyText('SELECT 1; DROP TABLE t'))
    expect(skeleton).toContain('-- check: statement 2 (DROP TABLE) took effect')
    expect(skeleton).toContain('-- covers: 2')
    expect(skeleton).not.toContain('statement 1')
    expect(skeleton.match(/SELECT false AS ok;/g)).toHaveLength(1)
    expect(verifySkeleton(undefined)).toContain('SELECT false AS ok;')
    expect(verifySkeleton(undefined)).not.toMatch(/SELECT true/)
  })

  it('suggests a compatibility and checks dependencies without dropping bad ones', () => {
    expect(suggestedCompatibility(['write', 'destructive'])).toBe('destructive')
    expect(suggestedCompatibility(['write'])).toBe('additive')
    expect(parseDependencies('01M4V2CT4N8PJ6GZ3YQ1RWK7HD\n\nbaseline:shop-2026\nnope')).toEqual({
      valid: ['01M4V2CT4N8PJ6GZ3YQ1RWK7HD', 'baseline:shop-2026'],
      invalid: ['nope'],
    })
  })

  it('reads the PostgreSQL major of the placement', () => {
    expect(postgresMajorOf('17.4')).toBe(17)
    expect(postgresMajorOf('15.2')).toBeUndefined()
    expect(postgresMajorOf(null)).toBeUndefined()
  })
})

describe('completion', () => {
  it('quotes names that are not plain identifiers and filters by the qualifier', () => {
    expect(sqlIdentifier('orders')).toBe('orders')
    expect(sqlIdentifier('Order "x"')).toBe('"Order ""x"""')
    const refs = [
      { kind: 'table', schema: 'public', name: 'orders', key: [], parent: null, signature: null },
      { kind: 'table', schema: 'audit', name: 'orders', key: [], parent: null, signature: null },
      { kind: 'schema', schema: 'public', name: 'public', key: [], parent: null, signature: null },
    ]
    expect(completionItems(refs, 'public').map((item) => item.label)).toEqual(['orders'])
    expect(completionItems(refs, undefined).map((item) => `${item.kind}:${item.label}`)).toEqual([
      'table:orders',
      'table:orders',
      'schema:public',
    ])
  })
})
