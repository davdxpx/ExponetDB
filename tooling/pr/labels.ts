import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GitHub, GitHubError, type Label } from '../release/github.ts'

/**
 * `.github/labels.yml` and its synchronization to the repository
 * (pull-requests.md §4).
 *
 *   bun tooling/pr/labels.ts check            parse the file (CI)
 *   bun tooling/pr/labels.ts sync [--prune] [--dry-run]
 *
 * The file is a plain subset of YAML, parsed strictly here: a list of
 * entries with `name`, `color` and `description`, each value double-quoted.
 */

export interface LabelSpec {
  readonly name: string
  readonly color: string
  readonly description: string
}

const ENTRY = /^- name: "((?:[^"\\]|\\.)*)"$/
const FIELD = /^ {2}(color|description): "((?:[^"\\]|\\.)*)"$/

function unquote(s: string): string {
  return s.replace(/\\(.)/g, '$1')
}

export function parseLabels(text: string): LabelSpec[] {
  const out: LabelSpec[] = []
  let current: { name: string; color?: string; description?: string } | undefined
  const close = (line: number) => {
    if (current === undefined) return
    if (current.color === undefined || current.description === undefined) {
      throw new Error(
        `labels.yml: "${current.name}" before line ${line} lacks color or description`,
      )
    }
    out.push({ name: current.name, color: current.color, description: current.description })
    current = undefined
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '')
    if (line === '' || line.startsWith('#')) return
    const entry = ENTRY.exec(line)
    if (entry !== null) {
      close(i + 1)
      current = { name: unquote(entry[1] ?? '') }
      return
    }
    const field = FIELD.exec(line)
    if (field !== null && current !== undefined) {
      const [, key, value = ''] = field
      if (key === 'color') current.color = unquote(value)
      else current.description = unquote(value)
      return
    }
    throw new Error(
      `labels.yml:${i + 1}: not "- name: \\"…\\"", "  color: \\"…\\"" or "  description: \\"…\\""`,
    )
  })
  close(lines.length)
  const seen = new Set<string>()
  for (const l of out) {
    if (!/^[0-9a-f]{6}$/.test(l.color))
      throw new Error(`labels.yml: "${l.name}" color "${l.color}" is not six lowercase hex digits`)
    if (l.name.length === 0 || l.name.length > 50)
      throw new Error(`labels.yml: "${l.name}" must be 1 to 50 characters`)
    if (l.description.length > 100)
      throw new Error(`labels.yml: "${l.name}" description exceeds 100 characters`)
    const key = l.name.toLowerCase()
    if (seen.has(key)) throw new Error(`labels.yml: "${l.name}" is listed twice`)
    seen.add(key)
  }
  return out
}

export interface SyncPlan {
  readonly create: readonly LabelSpec[]
  readonly update: readonly { readonly from: string; readonly to: LabelSpec }[]
  readonly remove: readonly string[]
}

export function planSync(
  wanted: readonly LabelSpec[],
  existing: readonly Label[],
  prune: boolean,
): SyncPlan {
  const byName = new Map(existing.map((l) => [l.name.toLowerCase(), l]))
  const create: LabelSpec[] = []
  const update: { from: string; to: LabelSpec }[] = []
  for (const w of wanted) {
    const e = byName.get(w.name.toLowerCase())
    if (e === undefined) create.push(w)
    else if (
      e.name !== w.name ||
      e.color.toLowerCase() !== w.color ||
      (e.description ?? '') !== w.description
    ) {
      update.push({ from: e.name, to: w })
    }
  }
  const names = new Set(wanted.map((w) => w.name.toLowerCase()))
  const remove = prune
    ? existing.filter((e) => !names.has(e.name.toLowerCase())).map((e) => e.name)
    : []
  return { create, update, remove }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

async function run(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [command, ...rest] = argv
  const wanted = parseLabels(readFileSync(join(ROOT, '.github', 'labels.yml'), 'utf8'))
  if (command === 'check') {
    console.log(`labels.yml: ${wanted.length} labels`)
    return 0
  }
  if (command !== 'sync') {
    console.error('usage: labels.ts check | sync [--prune] [--dry-run]')
    return 2
  }
  const token = env['GITHUB_TOKEN'] ?? ''
  const repository = env['GITHUB_REPOSITORY'] ?? ''
  if (token === '' || repository === '')
    throw new Error('sync needs GITHUB_TOKEN and GITHUB_REPOSITORY')
  const gh = new GitHub({ token, repository })
  const existing = await gh.all<Label>(gh.r('/labels'))
  const plan = planSync(wanted, existing, rest.includes('--prune'))
  const dry = rest.includes('--dry-run')
  for (const l of plan.create) {
    console.log(`create ${l.name}`)
    if (!dry) await gh.request('POST', gh.r('/labels'), l)
  }
  for (const u of plan.update) {
    console.log(`update ${u.from}${u.from === u.to.name ? '' : ` -> ${u.to.name}`}`)
    if (!dry) {
      await gh.request('PATCH', gh.r(`/labels/${encodeURIComponent(u.from)}`), {
        new_name: u.to.name,
        color: u.to.color,
        description: u.to.description,
      })
    }
  }
  for (const name of plan.remove) {
    console.log(`delete ${name}`)
    if (!dry) await gh.request('DELETE', gh.r(`/labels/${encodeURIComponent(name)}`))
  }
  console.log(
    `${plan.create.length} created, ${plan.update.length} updated, ${plan.remove.length} deleted, ${wanted.length - plan.create.length - plan.update.length} unchanged${dry ? ' (dry run)' : ''}`,
  )
  return 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof GitHubError || e instanceof Error ? e.message : e)
      process.exit(1)
    },
  )
}
