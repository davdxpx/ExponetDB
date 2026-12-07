import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Row holds before the audit chain (maturation review REV-BG R9-1, R10-1;
 * operations-engine.md §8, "One lock order for identities, grants, work and
 * audit").
 *
 * A row written with a foreign key takes the referenced row's key share. When
 * that happens after the transaction took the audit chain, and another path
 * holds the referenced row for update and then wants the chain, the two
 * deadlock. In code the rule lives in `RowHold` (`packages/registry`): a write
 * that references an identity or a grant takes a hold and checks that the
 * referenced row was held (`hold.requireIdentity`, `hold.requireGrant`).
 *
 * This check finds every SQL write, in TypeScript sources and in the Control
 * Store migrations' functions, that sets a column referencing
 * `auth.identities` or `breakglass.grants` in a break-glass or notification
 * table (or any table referencing `breakglass.grants`). The tables and columns
 * are read from the migrations, so a new table is covered when it is created.
 * Each such write must either be preceded, in its enclosing function, by a
 * `hold.require…` call, or be named in `ALLOWED` with the reason it is safe by
 * its order. An `ALLOWED` entry that no longer matches a write fails as well.
 */

export interface AllowedWrite {
  /** `<repository-relative file>::<enclosing function>::<table>` */
  readonly key: string
  readonly reason: string
}

export const ALLOWED: readonly AllowedWrite[] = [
  {
    key: 'packages/auth/src/ceremonies/self-service.ts::revokeOtherSessions::breakglass.revocations',
    reason:
      'the person is locked for update first in the same transaction and the revoked grants are theirs; written before its audit event',
  },
  {
    key: 'packages/application/src/application.ts::#boundReauth::breakglass.activation_proofs',
    reason: 'its own transaction, which writes no audit event',
  },
  {
    key: 'packages/registry/src/notify.ts::acknowledgeNotification::notify.acknowledgements',
    reason:
      'the acknowledgement row (the acknowledging person) is inserted before the transaction appends notification.acknowledged, so its key share comes before the audit chain',
  },
  {
    key: 'packages/registry/src/breakglass.ts::countBreakGlassUse::breakglass.uses',
    reason:
      'an acceptance locks the grant for update before it writes the operation and the audit chain (REV-BG R7-1); the plan and the operation are its own',
  },
  {
    key: '01M93WN10PSR255YCCAVMG5VK7_breakglass-lifecycle::breakglass.revoke_for_identity::breakglass.revocations',
    reason:
      'runs from end_for_identity after the person is locked for update, or from the triggers of a sign-out, a disable or a binding change, which lock the person first; before their audit events',
  },
  {
    key: '01M93WN10PSR255YCCAVMG5VK7_breakglass-lifecycle::breakglass.bump_signout_epoch::breakglass.signout_epochs',
    reason:
      'called after the person is locked for update (end_for_identity, a sign-out everywhere)',
  },
  {
    key: '01M93WN10PSR255YCCAVMG5VK7_breakglass-lifecycle::breakglass.lock_active_owner::breakglass.signout_epochs',
    reason: 'the person was locked for share by the same function a statement earlier',
  },
]

const ROOT = join(import.meta.dirname, '..', '..')
const GUARDED_REFERENCES = ['auth.identities', 'breakglass.grants'] as const

/** A column name without its quotes. */
const bare = (column: string) => column.trim().replace(/^"|"$/g, '')

/** Table → the columns referencing an identity or a grant, from the migrations. */
export function guardedColumns(migrations: readonly string[]): Map<string, Set<string>> {
  const all = new Map<string, Map<string, string>>()
  const add = (table: string, column: string, target: string) => {
    let columns = all.get(table)
    if (columns === undefined) {
      columns = new Map()
      all.set(table, columns)
    }
    columns.set(column, target)
  }
  const refs = GUARDED_REFERENCES.map((r) => {
    const [schema, table] = r.split('.')
    return `"?${schema}"?\\s*\\.\\s*"?${table}"?`
  }).join('|')
  const target = (raw: string) => raw.replace(/[\s"]/g, '')
  for (const sql of migrations) {
    for (const m of sql.matchAll(
      /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?("?[a-z_]+"?\s*\.\s*"?[a-z_]+"?)\s*\(([\s\S]*?)\n\);/gi,
    )) {
      const table = (m[1] ?? '').replace(/[\s"]/g, '')
      const body = m[2] ?? ''
      for (const r of body.matchAll(
        new RegExp(`^\\s*("?[a-z_]+"?)\\s[^\\n]*REFERENCES\\s+(${refs})(?![A-Za-z0-9_])`, 'gm'),
      )) {
        add(table, bare(r[1] ?? ''), target(r[2] ?? ''))
      }
    }
    for (const m of sql.matchAll(
      new RegExp(
        `ALTER TABLE\\s+(?:ONLY\\s+)?("?[a-z_]+"?\\s*\\.\\s*"?[a-z_]+"?)\\s+ADD COLUMN\\s+(?:IF NOT EXISTS\\s+)?("?[a-z_]+"?)[^;]*?REFERENCES\\s+(${refs})(?![A-Za-z0-9_])`,
        'g',
      ),
    )) {
      add(target(m[1] ?? ''), bare(m[2] ?? ''), target(m[3] ?? ''))
    }
  }
  const guarded = new Map<string, Set<string>>()
  for (const [table, columns] of all) {
    const inScope =
      table.startsWith('breakglass.') ||
      table.startsWith('notify.') ||
      [...columns.values()].includes('breakglass.grants')
    if (inScope) guarded.set(table, new Set(columns.keys()))
  }
  return guarded
}

export interface GuardedWrite {
  readonly key: string
  readonly where: string
  readonly held: boolean
}

/** `schema.table`, also quoted (`"notify"."notifications"`) or spaced (`notify . notifications`). */
function identifier(qualified: string): string {
  const [schema = '', table = ''] = qualified.split('.')
  return `"?${schema}"?\\s*\\.\\s*"?${table}"?`
}

/** A column name without its quotes. */

const HOLD_CHECK = /\bhold\.require(?:Identity|Grant)\(/
const METHOD =
  /^ {2}(?:(?:public|private|protected|static|async|override)\s+)*(?!(?:if|for|while|switch|catch|return|await|throw|new|const|let|super)\b)(#?[A-Za-z0-9_$]+)\s*(?:<[^>\n]*>)?\(/gm
const SQL_FUNCTION =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+("?[a-z_]+"?\s*\.\s*"?[a-z_]+"?)\s*\(/gi

/**
 * Where a position of a TypeScript source belongs: a top-level function (also an arrow function
 * bound to a constant), a method of a top-level class, or a module-level constant (a SQL text
 * kept in a `const` and used elsewhere). The body runs from the start of the function to the
 * position, so a hold check counts only when it comes first.
 */
type Enclosing =
  | { readonly kind: 'function'; readonly name: string; readonly start: number }
  | { readonly kind: 'constant'; readonly name: string }
  | { readonly kind: 'top' }

function enclosingTs(text: string, at: number): Enclosing {
  const before = text.slice(0, at)
  // The last statement that starts in the first column before the position.
  const starts = [...before.matchAll(/^(?![\s})\]]|\/\/|\/\*|\*)\S.*$/gm)]
  const statement = starts.at(-1)
  if (statement === undefined) return { kind: 'top' }
  const line = statement[0]
  const start = statement.index ?? 0
  const fn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/.exec(
    line,
  )
  if (fn !== null) return { kind: 'function', name: fn[1] ?? '<anonymous>', start }
  const cls = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/.exec(line)
  if (cls !== null) {
    const methods = [...before.slice(start).matchAll(METHOD)]
    const method = methods.at(-1)
    return method === undefined
      ? { kind: 'top' }
      : { kind: 'function', name: method[1] ?? '<method>', start: start + (method.index ?? 0) }
  }
  const binding = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)/.exec(line)
  if (binding !== null) {
    const name = binding[1] ?? '<constant>'
    // An arrow function or a function expression bound to the name is a function.
    const head = text.slice(start, at)
    const isFunction =
      /^[^=]*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]*)?=>|[A-Za-z0-9_$]+\s*=>)/.test(
        head.replace(/\n/g, ' '),
      )
    return isFunction ? { kind: 'function', name, start } : { kind: 'constant', name }
  }
  return { kind: 'top' }
}

/** One write site: the function it runs in (resolving a module-level constant to its uses). */
function sitesOf(
  name: string,
  text: string,
  at: number,
  depth = 0,
): { readonly fn: string; readonly line: number; readonly held: boolean }[] {
  const line = text.slice(0, at).split('\n').length
  const enclosing = enclosingTs(text, at)
  if (enclosing.kind === 'function') {
    return [{ fn: enclosing.name, line, held: HOLD_CHECK.test(text.slice(enclosing.start, at)) }]
  }
  if (enclosing.kind === 'top' || depth > 3) return [{ fn: '<top>', line, held: false }]
  // A SQL text in a module-level constant: every use of the constant in this file is a write
  // site. One with no use here (exported and used elsewhere) cannot be resolved: it is reported
  // under the constant's name and needs an explicit allowance.
  const uses = [...text.matchAll(new RegExp(`\\b${enclosing.name}\\b`, 'g'))].filter((u) => {
    const at = u.index ?? 0
    // Not the declaration itself, and not inside the constant's own text.
    if (/(?:const|let|var)\s+$/.test(text.slice(Math.max(0, at - 16), at))) return false
    const e = enclosingTs(text, at)
    return !(e.kind === 'constant' && e.name === enclosing.name)
  })
  if (uses.length === 0) return [{ fn: `const ${enclosing.name}`, line, held: false }]
  return uses.flatMap((u) => sitesOf(name, text, u.index ?? 0, depth + 1))
}

/** The guarded writes of one source text (TypeScript or a migration's SQL). */
export function guardedWrites(
  name: string,
  text: string,
  kind: 'ts' | 'sql',
  guarded: Map<string, Set<string>>,
): GuardedWrite[] {
  const out: GuardedWrite[] = []
  for (const [table, columns] of guarded) {
    const write = new RegExp(
      `\\b(INSERT\\s+INTO|UPDATE)\\s+${identifier(table)}(?![A-Za-z0-9_])`,
      'gi',
    )
    for (const m of text.matchAll(write)) {
      const at = m.index ?? 0
      const rest = text.slice(at + m[0].length)
      const isInsert = (m[1] ?? '').toUpperCase().startsWith('INSERT')
      let setsGuarded: boolean
      if (isInsert) {
        const list = /^\s*\(([^)]*)\)/.exec(rest.replace(/^\s*AS\s+"?[a-z_]+"?/i, ''))
        // Without a column list every column is written.
        setsGuarded =
          list === null ||
          list[1]
            ?.split(',')
            .map(bare)
            .some((c) => columns.has(c)) === true
      } else {
        const set =
          /^\s*(?:"?[a-z_]+"?\s+)?SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|\bFROM\b|`|;|$)/i.exec(
            rest,
          )
        const assigned = set?.[1] ?? ''
        setsGuarded = [...columns].some((c) => new RegExp(`(?:\\b|")${c}"?\\s*=`).test(assigned))
      }
      if (!setsGuarded) continue
      if (kind === 'sql') {
        const before = text.slice(0, at)
        const fn = [...before.matchAll(SQL_FUNCTION)].at(-1)
        const fnName = fn === undefined ? '<top>' : (fn[1] ?? '').replace(/[\s"]/g, '')
        out.push({
          key: `${name}::${fnName}::${table}`,
          where: `${name}:${before.split('\n').length}`,
          held: false,
        })
        continue
      }
      for (const site of sitesOf(name, text, at)) {
        out.push({
          key: `${name}::${site.fn}::${table}`,
          where: `${name}:${site.line}`,
          held: site.held,
        })
      }
    }
  }
  return out
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'generated', 'test'].includes(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(path, out)
    else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) out.push(path)
  }
  return out
}

export interface RowHoldInput {
  readonly migrations: readonly { readonly bundle: string; readonly sql: string }[]
  readonly sources: readonly { readonly path: string; readonly text: string }[]
}

/** Reads the repository: every migration's up.sql and every product TypeScript source. */
export function repositoryInput(root: string = ROOT): RowHoldInput {
  const dir = join(root, 'packages', 'control-store', 'migrations')
  const migrations = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'up.sql')))
    .map((e) => ({ bundle: e.name, sql: readFileSync(join(dir, e.name, 'up.sql'), 'utf8') }))
  const sources: { path: string; text: string }[] = []
  for (const area of ['packages', 'apps']) {
    for (const pkg of readdirSync(join(root, area))) {
      const src = join(root, area, pkg, 'src')
      if (!existsSync(src)) continue
      for (const file of sourceFiles(src)) {
        sources.push({ path: relative(root, file), text: readFileSync(file, 'utf8') })
      }
    }
  }
  return { migrations, sources }
}

/** The problems of a repository input; empty when every guarded write is held or allowed. */
export function rowHoldProblems(
  input: RowHoldInput,
  allowed: readonly AllowedWrite[] = ALLOWED,
): string[] {
  const guarded = guardedColumns(input.migrations.map((m) => m.sql))
  const problems: string[] = []
  if (guarded.size === 0) problems.push('row holds: no guarded table found in the migrations')
  const writes = [
    ...input.sources.flatMap((s) => guardedWrites(s.path, s.text, 'ts', guarded)),
    ...input.migrations.flatMap((m) => guardedWrites(m.bundle, m.sql, 'sql', guarded)),
  ]
  const allowedKeys = new Set(allowed.map((a) => a.key))
  for (const w of writes) {
    if (w.held || allowedKeys.has(w.key)) continue
    problems.push(
      `row holds: ${w.where} writes a column referencing an identity or a grant without a RowHold check before it (${w.key}); take a hold (holdRows) and call hold.requireIdentity/requireGrant, or allow it in tooling/checks/row-holds.ts with the reason it is safe by its order`,
    )
  }
  const seen = new Set(writes.map((w) => w.key))
  for (const a of allowed) {
    if (!seen.has(a.key)) problems.push(`row holds: allowed write no longer exists: ${a.key}`)
  }
  return problems
}

if (import.meta.main) {
  const problems = rowHoldProblems(repositoryInput())
  for (const p of problems) console.error(p)
  if (problems.length > 0) process.exit(1)
  console.log('row holds: every guarded write is held or allowed')
}
