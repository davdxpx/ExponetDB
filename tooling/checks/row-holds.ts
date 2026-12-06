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
    reason: 'the acknowledging person only, in a transaction that writes no audit event',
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
  const refs = GUARDED_REFERENCES.map((r) => r.replace('.', '\\.')).join('|')
  for (const sql of migrations) {
    for (const m of sql.matchAll(/CREATE TABLE\s+([a-z_]+\.[a-z_]+)\s*\(([\s\S]*?)\n\);/g)) {
      const [, table = '', body = ''] = m
      for (const r of body.matchAll(
        new RegExp(`^\\s*([a-z_]+)\\s[^\\n]*REFERENCES\\s+(${refs})\\b`, 'gm'),
      )) {
        add(table, r[1] ?? '', r[2] ?? '')
      }
    }
    for (const m of sql.matchAll(
      new RegExp(
        `ALTER TABLE\\s+(?:ONLY\\s+)?([a-z_]+\\.[a-z_]+)\\s+ADD COLUMN\\s+(?:IF NOT EXISTS\\s+)?([a-z_]+)[^;]*?REFERENCES\\s+(${refs})\\b`,
        'g',
      ),
    )) {
      add(m[1] ?? '', m[2] ?? '', m[3] ?? '')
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

const TS_FUNCTION =
  /(?:function\s+(#?[A-Za-z0-9_$]+)\s*[<(])|(?:^ {2}(?:(?:public|private|protected|static|async)\s+)*(?!(?:if|for|while|switch|catch|return|await|throw|new|const|let)\b)(#?[A-Za-z0-9_$]+)\s*(?:<[^>\n]*>)?\()/gm
const SQL_FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_]+\.[a-z_]+)\s*\(/gi

/** The guarded writes of one source text (TypeScript or a migration's SQL). */
export function guardedWrites(
  name: string,
  text: string,
  kind: 'ts' | 'sql',
  guarded: Map<string, Set<string>>,
): GuardedWrite[] {
  const out: GuardedWrite[] = []
  for (const [table, columns] of guarded) {
    const escaped = table.replace('.', '\\.')
    const write = new RegExp(`\\b(INSERT\\s+INTO|UPDATE)\\s+${escaped}\\b`, 'gi')
    for (const m of text.matchAll(write)) {
      const at = m.index ?? 0
      const rest = text.slice(at + m[0].length)
      const isInsert = (m[1] ?? '').toUpperCase().startsWith('INSERT')
      let setsGuarded: boolean
      if (isInsert) {
        const list = /^\s*\(([^)]*)\)/.exec(rest.replace(/^\s*AS\s+[a-z_]+/i, ''))
        // Without a column list every column is written.
        setsGuarded =
          list === null ||
          list[1]
            ?.split(',')
            .map((c) => c.trim())
            .some((c) => columns.has(c)) === true
      } else {
        const set =
          /^\s*(?:[a-z_]+\s+)?SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|\bFROM\b|`|;|$)/i.exec(
            rest,
          )
        const assigned = set?.[1] ?? ''
        setsGuarded = [...columns].some((c) => new RegExp(`\\b${c}\\s*=`).test(assigned))
      }
      if (!setsGuarded) continue
      const before = text.slice(0, at)
      const fns = [...before.matchAll(kind === 'ts' ? TS_FUNCTION : SQL_FUNCTION)]
      const fn = fns.at(-1)
      const fnName = fn === undefined ? '<top>' : (fn[1] ?? fn[2] ?? '<top>')
      const body = fn === undefined ? before : before.slice(fn.index ?? 0)
      const line = before.split('\n').length
      out.push({
        key: `${name}::${fnName}::${table}`,
        where: `${name}:${line}`,
        held: kind === 'ts' && /\bhold\.require(?:Identity|Grant)\(/.test(body),
      })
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
