import { MAX_TITLE_LENGTH, parseTitle } from '../release/conventional.ts'

/**
 * The pull-request checks (exponetdb-docs/12-operations/pull-requests.md):
 * derived labels, the title, the required sections, provenance and frozen
 * files, as one pure function over what GitHub reports about a pull request.
 * `tooling/pr/main.ts` feeds it from the API and applies the result.
 */

export interface PrFile {
  readonly filename: string
  /** added | removed | modified | renamed | copied | changed | unchanged */
  readonly status: string
  readonly additions: number
  readonly deletions: number
  readonly previousFilename?: string | undefined
}

export interface PrCommit {
  readonly sha: string
  readonly message: string
  readonly authorName: string
  readonly authorEmail: string
  readonly committerName: string
}

export interface PrInput {
  readonly title: string
  readonly body: string
  readonly draft: boolean
  readonly baseRef: string
  readonly labels: readonly string[]
  readonly files: readonly PrFile[]
  readonly commits: readonly PrCommit[]
  /** Problems of the frozen-history check against the base commit (empty: intact). */
  readonly frozenProblems: readonly string[]
}

export interface Finding {
  readonly level: 'error' | 'warning'
  readonly check: string
  readonly message: string
}

export interface PrResult {
  readonly findings: readonly Finding[]
  /** Every derived label the pull request should carry. */
  readonly derived: readonly string[]
  readonly add: readonly string[]
  readonly remove: readonly string[]
}

// ---------------------------------------------------------------------------
// Areas, size and risk

/** Path prefix → area, first match per rule set; a file may yield several areas. */
export const AREA_RULES: readonly (readonly [string, string])[] = [
  ['apps/server/src/interfaces/mcp/', 'mcp'],
  ['apps/server/', 'server'],
  ['apps/web/', 'web'],
  ['apps/design-system/', 'ui'],
  ['apps/cli/', 'cli'],
  ['agent/node/', 'node-agent'],
  ['packages/contracts/', 'contracts'],
  ['packages/control-store/', 'control-store'],
  ['packages/auth/', 'auth'],
  ['packages/policy/', 'policy'],
  ['packages/operations/', 'operations'],
  ['packages/application/', 'application'],
  ['packages/migrations/', 'migrations'],
  ['packages/migrations-engine/', 'migrations'],
  ['packages/registry/', 'registry'],
  ['packages/postgres/', 'postgres'],
  ['packages/backups/', 'backups'],
  ['packages/nodes/', 'nodes'],
  ['packages/audit/', 'audit'],
  ['packages/secrets/', 'secrets'],
  ['packages/observability/', 'observability'],
  ['packages/diagnostics/', 'diagnostics'],
  ['packages/sdk/', 'sdk'],
  ['packages/kernel/', 'kernel'],
  ['packages/testkit/', 'tooling'],
  ['packages/ui/', 'ui'],
  ['packages/ui-patterns/', 'ui'],
  ['packages/ui-data/', 'ui'],
  ['packages/tokens/', 'ui'],
  ['packages/icons/', 'ui'],
  ['exponetdb-docs/', 'docs'],
  ['.github/', 'ci'],
  ['tooling/', 'tooling'],
  ['bun.lock', 'dependencies'],
  ['package.json', 'dependencies'],
  ['agent/node/go.mod', 'dependencies'],
  ['Dockerfile', 'server'],
]

export const AREAS: readonly string[] = [...new Set(AREA_RULES.map(([, a]) => a))].sort()

export function areasOf(paths: readonly string[]): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    if (/^[^/]+\.md$/.test(p)) out.add('docs')
    for (const [prefix, area] of AREA_RULES) {
      const hit = prefix.endsWith('/') ? p.startsWith(prefix) : p === prefix
      if (hit) out.add(area)
    }
  }
  return [...out].sort()
}

/** Files whose line counts say nothing about review effort. */
export function isBulkFile(path: string): boolean {
  return (
    path === 'bun.lock' ||
    /(?:^|\/)generated\//.test(path) ||
    path.endsWith('.snap') ||
    path.startsWith('tooling/golden/') ||
    /(?:^|\/)__screenshots__\//.test(path) ||
    /\.(?:png|jpe?g|webp|svg|woff2?)$/.test(path)
  )
}

export const SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const
export type Size = (typeof SIZES)[number]

export function sizeOf(files: readonly PrFile[]): Size {
  const lines = files
    .filter((f) => !isBulkFile(f.filename))
    .reduce((n, f) => n + f.additions + f.deletions, 0)
  if (lines <= 10) return 'XS'
  if (lines <= 100) return 'S'
  if (lines <= 400) return 'M'
  if (lines <= 1000) return 'L'
  return 'XL'
}

const HIGH_RISK = [
  'packages/control-store/migrations/',
  'packages/auth/',
  'packages/policy/',
  'packages/secrets/',
  'packages/audit/',
  'packages/contracts/',
  'packages/migrations-engine/',
  'agent/node/internal/helper/',
  'agent/node/internal/capabilities/',
  'apps/server/src/interfaces/gateway/',
  'Dockerfile',
  '.github/workflows/',
]

function isTestPath(p: string): boolean {
  return (
    /(?:^|\/)(?:test|tests|testdata|fixtures)\//.test(p) ||
    /(?:\.test\.[cm]?[jt]sx?|_test\.go)$/.test(p)
  )
}

export type Risk = 'low' | 'medium' | 'high'

export function riskOf(paths: readonly string[], breaking: boolean, security: boolean): Risk {
  const code = paths.filter((p) => !isTestPath(p))
  if (breaking || security || code.some((p) => HIGH_RISK.some((h) => p.startsWith(h)))) {
    return 'high'
  }
  if (code.some((p) => /^(?:apps|packages|agent)\//.test(p) || p === 'bun.lock')) return 'medium'
  return 'low'
}

// ---------------------------------------------------------------------------
// Labels

export const DERIVED_PREFIXES = ['type: ', 'area: ', 'size: ', 'risk: '] as const
export const DERIVED_FLAGS = [
  'control-store: bundle',
  'contracts: change',
  'frozen-touch',
  'stacked',
] as const
/** Labels the check adds when it sees the reason but never removes (a person may set them too). */
export const STICKY_FLAGS = ['breaking', 'security'] as const

export function isDerived(label: string): boolean {
  return (
    DERIVED_PREFIXES.some((p) => label.startsWith(p)) ||
    (DERIVED_FLAGS as readonly string[]).includes(label)
  )
}

const BUNDLE_DIR = 'packages/control-store/migrations/'

// ---------------------------------------------------------------------------
// Sections

export const SECTIONS = {
  required: ['Outcome', 'Changes', 'Gates', 'Rollback'],
  optional: ['Database / Control Store bundles', 'Contracts', 'Docs', 'Evidence', 'Open'],
} as const

/** `## Heading` → its text without HTML comments, trimmed. */
export function sections(body: string): Map<string, string> {
  const out = new Map<string, string>()
  const clean = body.replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '')
  const parts = clean.split(/^##[ \t]+/m)
  for (const part of parts.slice(1)) {
    const nl = part.indexOf('\n')
    const heading = (nl < 0 ? part : part.slice(0, nl)).trim()
    const text = nl < 0 ? '' : part.slice(nl + 1).trim()
    out.set(heading.toLowerCase(), text)
  }
  return out
}

const CONSTITUTION_EXCEPTION = /^Constitution-Exception: C-\d+: .+; expires: .+; ADR: \S+$/

// ---------------------------------------------------------------------------
// Provenance (CLAUDE.md "Git": the owner is the author; the app exponet-bot only cuts releases)

/**
 * Attribution, not names (CLAUDE.md "Git"): no assistant or bot as author or
 * co-author, no session links or ids, no "generated with" badges. Product
 * facts stay allowed: MCP clients such as "Claude Desktop", the vendor's
 * name, its OAuth client metadata URLs (`claude.ai/oauth/…`) and the file
 * name `CLAUDE.md`. The same set applies to the title, the description and
 * every commit message.
 */
export const ATTRIBUTION: readonly (readonly [RegExp, string])[] = [
  [
    /^\s*Co-Authored-By:.*(?:claude|anthropic|\[bot\]|noreply@)/im,
    'a Co-Authored-By trailer of an assistant or a bot',
  ],
  [/^\s*Claude-Session:/im, 'a session trailer'],
  [/claude\.ai\/code\b/i, 'a link to an assistant session'],
  [/\bsession_[0-9A-Za-z]{16,}\b/, 'a session identifier'],
  [/noreply@anthropic\.com/i, "an assistant's e-mail address"],
  [/🤖|Generated (?:with|by) \[?Claude/i, 'a "generated with" badge'],
  [
    /\b(?:written|generated|authored|created|coded|developed|co-authored) (?:by|with) (?:Claude|an AI assistant)\b/i,
    'an assistant named as an author',
  ],
]

const MACHINE_AUTHOR = /claude|anthropic|\[bot\]|noreply@github\.com$/i

export const OWNER = { name: '𝕏0L0™', email: 'davdxpx@gmail.com' } as const

export function provenanceFindings(
  title: string,
  body: string,
  commits: readonly PrCommit[],
): Finding[] {
  const out: Finding[] = []
  for (const [where, text] of [
    ['title', title],
    ['description', body],
  ] as const) {
    for (const [re, what] of ATTRIBUTION) {
      if (re.test(text)) {
        out.push({ level: 'error', check: 'provenance', message: `The ${where} carries ${what}.` })
      }
    }
  }
  for (const c of commits) {
    const short = c.sha.slice(0, 7)
    for (const [re, what] of ATTRIBUTION) {
      if (re.test(c.message)) {
        out.push({
          level: 'error',
          check: 'provenance',
          message: `Commit ${short} carries ${what}.`,
        })
      }
    }
    if (MACHINE_AUTHOR.test(c.authorName) || MACHINE_AUTHOR.test(c.authorEmail)) {
      out.push({
        level: 'error',
        check: 'provenance',
        message: `Commit ${short} is authored by "${c.authorName} <${c.authorEmail}>"; commits are authored by ${OWNER.name} (only release commits are the app's).`,
      })
    } else if (c.authorName !== OWNER.name || c.authorEmail !== OWNER.email) {
      out.push({
        level: 'warning',
        check: 'provenance',
        message: `Commit ${short} is authored by "${c.authorName} <${c.authorEmail}>", not ${OWNER.name} <${OWNER.email}>.`,
      })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// The evaluation

export function evaluate(input: PrInput): PrResult {
  const findings: Finding[] = []
  const paths = input.files.flatMap((f) =>
    f.previousFilename === undefined ? [f.filename] : [f.filename, f.previousFilename],
  )
  const derived = new Set<string>()
  const sticky = new Set<string>()

  // Title
  const parsed = parseTitle(input.title)
  if (!parsed.ok) {
    findings.push({
      level: 'error',
      check: 'title',
      message: `${parsed.problem}. The title becomes the changelog entry: \`<type>(<scope>)!: <description>\`, at most ${MAX_TITLE_LENGTH} characters, types feat, fix, perf, security, revert, refactor, docs, test, ci, build, chore, style.`,
    })
  }
  const title = parsed.ok ? parsed.title : undefined
  if (title !== undefined) derived.add(`type: ${title.type}`)
  const breaking = title?.breaking === true || input.labels.includes('breaking')
  const security = title?.type === 'security'
  if (title?.breaking === true) sticky.add('breaking')
  if (security) sticky.add('security')
  // Sticky labels outlive a retitle; say what they still do (review P3-3).
  if (title !== undefined && !security && input.labels.includes('security')) {
    findings.push({
      level: 'warning',
      check: 'labels',
      message:
        'The label `security` is set but the title is not `security:`: the merge is still released at once and listed under Security. Remove the label if that is not meant.',
    })
  }
  if (title !== undefined && title.type !== 'feat' && input.labels.includes('major-feature')) {
    findings.push({
      level: 'warning',
      check: 'labels',
      message:
        'The label `major-feature` counts only on a `feat:` title (a new functional area); on this title it changes nothing.',
    })
  }
  if (title !== undefined && !title.breaking && input.labels.includes('breaking')) {
    findings.push({
      level: 'warning',
      check: 'labels',
      message:
        'The label `breaking` is set but the title has no `!`: every component the change touches gets a breaking release (narrow it with `breaking: <component>`).',
    })
  }

  // Areas, size, risk
  for (const a of areasOf(paths)) derived.add(`area: ${a}`)
  derived.add(`size: ${sizeOf(input.files)}`)
  derived.add(`risk: ${riskOf(paths, breaking, security || input.labels.includes('security'))}`)

  // Control Store bundles and contracts
  const newBundles = input.files.filter(
    (f) => f.status === 'added' && f.filename.startsWith(BUNDLE_DIR),
  )
  if (newBundles.length > 0) derived.add('control-store: bundle')
  const contracts = paths.some((p) => p.startsWith('packages/contracts/') && !isTestPath(p))
  if (contracts) derived.add('contracts: change')

  // Frozen history: frozen bundles, golden vectors, pinned tool versions
  if (input.frozenProblems.length > 0) {
    derived.add('frozen-touch')
    findings.push({
      level: 'error',
      check: 'frozen',
      message: `This change rewrites frozen history (CLAUDE.md "frozen"; \`bun run golden:history\`). A frozen bundle, golden vector or pinned tool version never changes; add a new bundle, vector or contract version instead:\n${input.frozenProblems.map((p) => `  - ${p}`).join('\n')}`,
    })
  }

  // Stacked pull requests
  if (input.baseRef !== 'main') {
    derived.add('stacked')
    findings.push({
      level: 'warning',
      check: 'stacked',
      message: `The base is \`${input.baseRef}\`, not \`main\`: a stacked pull request. Merge its base first; CI and the release train only count merges into main.`,
    })
  }

  // Provenance (drafts too)
  findings.push(...provenanceFindings(input.title, input.body, input.commits))

  // Sections (ready pull requests only)
  if (!input.draft) {
    const s = sections(input.body)
    for (const name of SECTIONS.required) {
      const text = s.get(name.toLowerCase())
      if (text === undefined) {
        findings.push({
          level: 'error',
          check: 'sections',
          message: `The section "## ${name}" is missing.`,
        })
      } else if (text.length === 0) {
        findings.push({
          level: 'error',
          check: 'sections',
          message: `The section "## ${name}" is empty.`,
        })
      }
    }
    for (const name of SECTIONS.optional) {
      if (!s.has(name.toLowerCase())) {
        findings.push({
          level: 'warning',
          check: 'sections',
          message: `The section "## ${name}" is missing (write "None." when it does not apply).`,
        })
      }
    }
    const need = (name: string, why: string) => {
      if ((s.get(name.toLowerCase()) ?? '').replace(/^(?:none|n\/a)\.?$/i, '').length === 0) {
        findings.push({
          level: 'error',
          check: 'sections',
          message: `${why}: the section "## ${name}" must say what changed.`,
        })
      }
    }
    if (newBundles.length > 0)
      need('Database / Control Store bundles', 'The change adds a Control Store bundle')
    if (contracts) need('Contracts', 'The change touches packages/contracts')
  }

  // Constitution exceptions
  for (const line of input.body.split('\n')) {
    const l = line.trim()
    if (/^constitution[- ]exception\s*:/i.test(l) && !CONSTITUTION_EXCEPTION.test(l)) {
      findings.push({
        level: 'error',
        check: 'constitution',
        message:
          'A constitution exception is written `Constitution-Exception: C-<n>: <reason>; expires: <date or wave>; ADR: <link>` (security articles have no exception path).',
      })
    }
  }

  const want = [...derived].sort()
  const add = [...want, ...sticky].filter((l) => !input.labels.includes(l))
  const remove = input.labels.filter((l) => isDerived(l) && !derived.has(l))
  return { findings, derived: want, add: [...new Set(add)].sort(), remove }
}

export const COMMENT_MARKER = '<!-- exponetdb-pr-quality -->'

/** The one bot comment per pull request, updated in place. */
export function renderComment(result: PrResult, draft: boolean): string {
  const errors = result.findings.filter((f) => f.level === 'error')
  const warnings = result.findings.filter((f) => f.level === 'warning')
  const lines = [
    COMMENT_MARKER,
    `### PR checks: ${errors.length === 0 ? 'passed' : `${errors.length} problem${errors.length === 1 ? '' : 's'}`}${draft ? ' (draft: title, provenance and frozen files only)' : ''}`,
    '',
  ]
  if (errors.length > 0)
    lines.push('**Must fix**', '', ...errors.map((f) => `- [${f.check}] ${f.message}`), '')
  if (warnings.length > 0)
    lines.push('**Note**', '', ...warnings.map((f) => `- [${f.check}] ${f.message}`), '')
  lines.push(`Labels: ${result.derived.map((l) => `\`${l}\``).join(' ')}`)
  lines.push('', 'Rules: `exponetdb-docs/12-operations/pull-requests.md`.')
  return lines.join('\n')
}
