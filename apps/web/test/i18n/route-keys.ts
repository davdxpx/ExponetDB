import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Static analysis for the catalog chunks (`src/lib/i18n/chunks.ts`): which message keys each
 * route can show. A route shows what the modules reachable from its own route file and from
 * the route files of its layouts (`__root`, `_app`, `_session`, the target layout) render;
 * reachability follows every relative `import`, `export … from` and `import()`, except an
 * `import type` or `export type`, which vanishes in the build. A module uses
 * a key when its text holds the key as a string literal (a `t('…')` call, a map of keys) or a
 * template literal that starts with a key's prefix (`refusal.reason.${…}`), which counts every
 * key with that prefix. The analysis over-approximates on purpose: a route may load more than
 * it needs, never less.
 */

export const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const SRC = resolve(WEB, 'src')
const ROUTES = resolve(SRC, 'routes')

const IMPORT =
  /(?:import|export)\s[^'"]*?from\s*'(\.[^']+)'|import\(\s*'(\.[^']+)'\s*\)|^import\s+'(\.[^']+)'/gm
/**
 * A statement of types only. Not `import { type A } from`: with `verbatimModuleSyntax` the build
 * keeps that one as `import {} from`, so its module is still loaded.
 */
const TYPE_ONLY = /^(?:import|export)\s+type\s+(?!from\s*')[\w$*{]/
/** A match may begin at an earlier `export type A = …` without a `from`; the last one counts. */
const statementOf = (match: string): string =>
  match.split(/\b(?=(?:import|export)\b[\s{*(])/).at(-1) ?? ''
const LITERAL = /'([a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+)'/g
const TEMPLATE_PREFIX = /`([a-zA-Z][a-zA-Z0-9]*\.(?:[a-zA-Z0-9_]+\.)*)\$\{/g

const textCache = new Map<string, string>()
function textOf(file: string): string {
  let text = textCache.get(file)
  if (text === undefined) {
    text = readFileSync(file, 'utf8')
    textCache.set(file, text)
  }
  return text
}

/** The relative module specifiers a source text loads when it runs. */
export function loadedSpecifiers(text: string): string[] {
  return [...text.matchAll(IMPORT)]
    .filter((match) => !TYPE_ONLY.test(statementOf(match[0])))
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter((spec) => spec !== undefined)
}

/** The relative imports of a module, resolved to files under `src` (messages are left out). */
export function importsOf(file: string): string[] {
  const out: string[] = []
  for (const spec of loadedSpecifiers(textOf(file))) {
    const target = resolve(dirname(file), spec)
    // The catalog itself is data, not a renderer of keys.
    if (target.includes('/lib/i18n/messages/') || target.endsWith('/lib/i18n/en.ts')) continue
    if (target.includes('/lib/i18n/chunks/')) continue
    if (existsSync(target)) out.push(target)
  }
  return out
}

/** Every module reachable from `roots`. */
export function reachable(roots: readonly string[]): Set<string> {
  const seen = new Set<string>()
  const stack = [...roots]
  while (stack.length > 0) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const next of importsOf(file)) if (!seen.has(next)) stack.push(next)
  }
  return seen
}

/** The keys of `all` a module uses (literals and template prefixes). */
export function keysUsedBy(
  file: string,
  all: ReadonlySet<string>,
  sorted: readonly string[],
): Set<string> {
  const used = new Set<string>()
  const text = textOf(file)
  for (const match of text.matchAll(LITERAL)) {
    const key = match[1] as string
    if (all.has(key)) used.add(key)
  }
  for (const match of text.matchAll(TEMPLATE_PREFIX)) {
    const prefix = match[1] as string
    for (const key of sorted) if (key.startsWith(prefix)) used.add(key)
  }
  return used
}

export interface RouteFile {
  /** Path of the route file under `src/routes`, such as `_app/changes/plans/$planId.tsx`. */
  readonly id: string
  readonly file: string
  /** A concrete path the route matches, with sample values for its parameters. */
  readonly samplePath: string
  /** The route files that render around it, the route itself last. */
  readonly chain: readonly string[]
}

const LAYOUTS = new Set(['__root.tsx'])

/** Every route file with its sample path and its layout chain. */
export function routeFiles(): RouteFile[] {
  const ids = readdirSync(ROUTES, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.tsx'))
    .sort()
  const known = new Set(ids)
  return ids
    .filter((id) => !LAYOUTS.has(id))
    .map((id) => {
      const parts = id.replace(/\.tsx$/, '').split('/')
      const chain = [resolve(ROUTES, '__root.tsx')]
      for (let i = 1; i < parts.length; i++) {
        const layout = `${parts.slice(0, i).join('/')}.tsx`
        if (known.has(layout)) chain.push(resolve(ROUTES, layout))
      }
      chain.push(resolve(ROUTES, id))
      // A dot in a file name separates segments; a trailing `_` leaves the layout, not the address.
      const segments = parts
        .flatMap((p) => p.split('.'))
        .filter((p) => !p.startsWith('_') && p !== 'index')
        .map((p) => p.replace(/_$/, ''))
        .map((p) => (p === '$' ? 'x' : p.startsWith('$') ? `s${p.length}` : p))
      return { id, file: resolve(ROUTES, id), samplePath: `/${segments.join('/')}`, chain }
    })
}

export function relativeToWeb(file: string): string {
  return relative(WEB, file)
}

/** The modules mounted outside the route tree (`main.tsx` and what it reaches, routes excluded). */
export function outsideRoutes(): Set<string> {
  const seen = new Set<string>()
  const stack = [resolve(SRC, 'main.tsx')]
  while (stack.length > 0) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const next of importsOf(file)) {
      if (next.includes('/routes/') || next.endsWith('/routeTree.gen.ts')) continue
      if (!seen.has(next)) stack.push(next)
    }
  }
  return seen
}

/** The first argument of every `t(…)` call in a module, as source text. */
export function translateArguments(file: string): string[] {
  const text = textOf(file)
  const args: string[] = []
  for (const match of text.matchAll(/(?<![\w.$])t\(/g)) {
    let depth = 0
    let i = (match.index ?? 0) + 2
    const start = i
    let quote: string | undefined
    for (; i < text.length; i++) {
      const c = text[i] as string
      if (quote !== undefined) {
        if (c === '\\') i++
        else if (c === quote) quote = undefined
        continue
      }
      if (c === "'" || c === '"' || c === '`') quote = c
      else if (c === '(' || c === '[' || c === '{') depth++
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break
        depth--
      } else if (c === ',' && depth === 0) break
    }
    args.push(text.slice(start, i).trim())
  }
  return args
}

const KEY_LITERAL = /^'[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_-]+)+'$/
const KEY_TEMPLATE = /^`[a-zA-Z][a-zA-Z0-9]*\.(?:[a-zA-Z0-9_]+\.)*\$\{[^`]*\}[^`]*`$/
/**
 * A constant of literal keys: `DOWN_NOTE`, a map entry (`STATE_KEYS[state]`), a field of one
 * (`SAMPLING_KEYS[problem].title`), with an optional key-literal fallback (`?? 'health.unknown'`)
 * or cast.
 */
const KEY_MAP =
  /^[A-Z][A-Z0-9_]*(?:\[[^\]]+\]|\.[A-Za-z0-9_]+)*(?:\s*\?\?\s*'[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_-]+)+')?(?:\s+as\s+MessageKey)?$/
/** A helper named for what it returns (`seriesLabelKey(x)`), defined beside its literal keys. */
const KEY_FUNCTION = /^[a-z][A-Za-z0-9]*Key(?:Of)?\(.*\)(?:\s+as\s+MessageKey)?$/s

/**
 * Whether the analysis can see the keys a `t()` argument may take: a key literal, a key
 * template (its prefix counts every key under it), a conditional between key literals, a
 * constant map of key literals, or a `…Key()` helper. Anything else must be in the allowlist of
 * `catalog-chunks.test.ts` with the reason its keys are still visible (REV-WEB-CATALOG-SPLIT F-4).
 */
export function classifiable(argument: string): boolean {
  const arg = argument.replace(/\s+as\s+MessageKey$/, '').trim()
  if (KEY_LITERAL.test(arg) || KEY_TEMPLATE.test(arg)) return true
  if (KEY_MAP.test(argument.trim()) || KEY_FUNCTION.test(argument.trim())) return true
  const conditional = /^[^?]+\?\s*('[^']+')\s*:\s*('[^']+')$/s.exec(arg)
  if (conditional !== null)
    return KEY_LITERAL.test(conditional[1] ?? '') && KEY_LITERAL.test(conditional[2] ?? '')
  return false
}
