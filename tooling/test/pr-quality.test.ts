import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseLabels, planSync } from '../pr/labels.ts'
import {
  AREAS,
  areasOf,
  DERIVED_FLAGS,
  evaluate,
  OWNER,
  type PrCommit,
  type PrFile,
  type PrInput,
  provenanceFindings,
  renderComment,
  riskOf,
  SIZES,
  STICKY_FLAGS,
  sections,
  sizeOf,
} from '../pr/quality.ts'
import { COMPONENT_IDS } from '../release/components.ts'
import { TYPES } from '../release/conventional.ts'
import { breakingLabel, LABEL, majorLabel } from '../release/train.ts'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

const BODY = `## Outcome

Release train for every component.

## Changes

- tooling/release

## Database / Control Store bundles

None.

## Contracts

None.

## Gates

- bun run check: green

## Docs

versioning.md

## Rollback

Revert the merge.

## Evidence

Tests.

## Open

None.
`

const commit = (over: Partial<PrCommit> = {}): PrCommit => ({
  sha: 'a1b2c3d4e5f6',
  message: 'feat(tooling): a thing\n\nDeveloped by @davdxpx',
  authorName: OWNER.name,
  authorEmail: OWNER.email,
  committerName: OWNER.name,
  ...over,
})

const file = (filename: string, over: Partial<PrFile> = {}): PrFile => ({
  filename,
  status: 'modified',
  additions: 5,
  deletions: 1,
  ...over,
})

const input = (over: Partial<PrInput> = {}): PrInput => ({
  title: 'feat(tooling): release train with bundled versions',
  body: BODY,
  draft: false,
  baseRef: 'main',
  labels: [],
  files: [file('tooling/release/main.ts')],
  commits: [commit()],
  frozenProblems: [],
  ...over,
})

const errors = (r: ReturnType<typeof evaluate>) =>
  r.findings.filter((f) => f.level === 'error').map((f) => `${f.check}: ${f.message}`)

describe('derived labels', () => {
  it('maps paths to areas', () => {
    expect(
      areasOf([
        'apps/server/src/interfaces/mcp/tools.ts',
        'packages/migrations-engine/src/a.ts',
        'exponetdb-docs/README.md',
        'CLAUDE.md',
        'bun.lock',
      ]),
    ).toEqual(['dependencies', 'docs', 'mcp', 'migrations', 'server'])
    expect(areasOf(['agent/node/internal/helper/x.go'])).toEqual(['node-agent'])
    expect(areasOf(['packages/tokens/src/a.ts', 'apps/design-system/a.tsx'])).toEqual(['ui'])
  })

  it('measures size without lockfile, generated files and golden data', () => {
    expect(sizeOf([file('a.ts', { additions: 8, deletions: 2 })])).toBe('XS')
    expect(sizeOf([file('a.ts', { additions: 90, deletions: 0 })])).toBe('S')
    expect(sizeOf([file('a.ts', { additions: 300, deletions: 0 })])).toBe('M')
    expect(sizeOf([file('a.ts', { additions: 900, deletions: 0 })])).toBe('L')
    expect(sizeOf([file('a.ts', { additions: 1001, deletions: 0 })])).toBe('XL')
    expect(
      sizeOf([
        file('bun.lock', { additions: 5000 }),
        file('packages/contracts/generated/openapi.json', { additions: 5000 }),
        file('tooling/golden/fp1.json', { additions: 5000 }),
      ]),
    ).toBe('XS')
  })

  it('rates risk from paths, breaking and security', () => {
    expect(riskOf(['exponetdb-docs/a.md', 'apps/server/test/a.test.ts'], false, false)).toBe('low')
    expect(riskOf(['apps/web/src/a.tsx'], false, false)).toBe('medium')
    expect(riskOf(['packages/auth/src/a.ts'], false, false)).toBe('high')
    expect(riskOf(['.github/workflows/ci.yml'], false, false)).toBe('high')
    expect(riskOf(['exponetdb-docs/a.md'], true, false)).toBe('high')
  })

  it('adds what is derived and removes stale derived labels, never manual ones', () => {
    const r = evaluate(
      input({
        labels: ['area: web', 'size: XL', 'release: now', 'needs-decision', 'stacked'],
        files: [
          file('packages/control-store/migrations/01J_x/up.sql', { status: 'added' }),
          file('packages/contracts/src/a.ts'),
        ],
      }),
    )
    expect(r.derived).toEqual([
      'area: contracts',
      'area: control-store',
      'contracts: change',
      'control-store: bundle',
      'risk: high',
      'size: S',
      'type: feat',
    ])
    expect(r.remove).toEqual(['area: web', 'size: XL', 'stacked'])
    expect(r.add).not.toContain('release: now')
    expect(r.add).toContain('control-store: bundle')
  })

  it('marks a breaking or security title with the sticky labels', () => {
    expect(evaluate(input({ title: 'feat(cli)!: drop a flag' })).add).toContain('breaking')
    expect(evaluate(input({ title: 'security(auth): refuse a replay' })).add).toContain('security')
    expect(evaluate(input({ labels: ['breaking'] })).remove).not.toContain('breaking')
  })
})

describe('checks', () => {
  it('passes a complete pull request', () => {
    expect(errors(evaluate(input()))).toEqual([])
  })

  it('refuses a title that is not a changelog entry', () => {
    expect(errors(evaluate(input({ title: 'Update stuff' })))[0]).toContain('title:')
  })

  it('requires the sections of the template on ready pull requests, not on drafts', () => {
    const body = BODY.replace(
      /## Gates\n\n- bun run check: green\n/,
      '## Gates\n\n<!-- commands -->\n',
    ).replace(/## Rollback[\s\S]*?## Evidence/, '## Evidence')
    const r = errors(evaluate(input({ body })))
    expect(r).toEqual([
      'sections: The section "## Gates" is empty.',
      'sections: The section "## Rollback" is missing.',
    ])
    expect(errors(evaluate(input({ body, draft: true })))).toEqual([])
  })

  it('wants the bundle and contracts sections filled when the change has them', () => {
    const r = errors(
      evaluate(
        input({
          files: [
            file('packages/control-store/migrations/01J_x/up.sql', { status: 'added' }),
            file('packages/contracts/src/a.ts'),
          ],
        }),
      ),
    )
    expect(r).toEqual([
      'sections: The change adds a Control Store bundle: the section "## Database / Control Store bundles" must say what changed.',
      'sections: The change touches packages/contracts: the section "## Contracts" must say what changed.',
    ])
  })

  it('is red with an explanation when frozen history changes, also as a draft', () => {
    const r = evaluate(
      input({
        draft: true,
        frozenProblems: ['packages/control-store/migrations/01J_a: file up.sql changed'],
      }),
    )
    expect(r.add).toContain('frozen-touch')
    expect(errors(r)[0]).toContain('rewrites frozen history')
    expect(errors(r)[0]).toContain('01J_a: file up.sql changed')
  })

  it('warns when a sticky label outlives the title that set it', () => {
    const r = evaluate(input({ title: 'fix(auth): a', labels: ['security'] }))
    expect(r.findings.find((f) => f.check === 'labels')?.level).toBe('warning')
  })

  it('warns about a stacked pull request', () => {
    const r = evaluate(input({ baseRef: 'feat/other' }))
    expect(r.add).toContain('stacked')
    expect(r.findings.find((f) => f.check === 'stacked')?.level).toBe('warning')
  })

  it('checks the constitution exception line', () => {
    const ok = `${BODY}\nConstitution-Exception: C-12: the lab needs it; expires: Wave 12; ADR: exponetdb-docs/01-architecture/adr/0041.md\n`
    expect(errors(evaluate(input({ body: ok })))).toEqual([])
    const bad = `${BODY}\nConstitution-Exception: C-12 because\n`
    expect(errors(evaluate(input({ body: bad })))[0]).toContain('constitution:')
    const lower = `${BODY}\nconstitution-exception: C-12 because\n`
    expect(errors(evaluate(input({ body: lower })))[0]).toContain('constitution:')
  })

  it('renders one comment with a marker', () => {
    const text = renderComment(evaluate(input({ title: 'bad' })), false)
    expect(text.startsWith('<!-- exponetdb-pr-quality -->')).toBe(true)
    expect(text).toContain('1 problem')
  })
})

describe('provenance', () => {
  it('refuses attribution in the pull request text, not product names', () => {
    const f = (body: string, title = 'feat: a') =>
      provenanceFindings(title, body, []).map((x) => x.message)
    expect(f('https://claude.ai/code/session_01AbCdEfGhIjKlMnOpQrSt')).toEqual([
      'The description carries a link to an assistant session.',
      'The description carries a session identifier.',
    ])
    expect(f('Co-Authored-By: Claude <noreply@anthropic.com>')).toHaveLength(2)
    expect(f('🤖 Generated with [a tool](x)')).toHaveLength(1)
    expect(f('Written by Claude in one evening')).toEqual([
      'The description carries an assistant named as an author.',
    ])
    // Product facts and the instructions file are fine (review REV-REL P2-5).
    expect(f('Updates CLAUDE.md and .claude/rules')).toEqual([])
    expect(f('', 'fix(mcp): Claude Desktop sends no resource parameter')).toEqual([])
    expect(f('The CIMD URL https://claude.ai/oauth/mcp-oauth-client-metadata changed')).toEqual([])
    expect(f('Anthropic changed the redirect URI of its client')).toEqual([])
    expect(f('Co-Authored-By: Jane Doe <jane@example.invalid>')).toEqual([])
  })

  it('refuses assistant or bot authors and trailers in commits; warns about other authors', () => {
    const fs = provenanceFindings('feat: a', '', [
      commit({ message: 'fix: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>' }),
      commit({
        sha: 'b2',
        authorName: 'dependabot[bot]',
        authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
      }),
      commit({ sha: 'c3', message: 'fix: c\n\nClaude-Session: x' }),
      commit({ sha: 'e5', message: 'fix: e\n\nWritten by Claude in a session' }),
      commit({ sha: 'd4', authorName: 'Someone', authorEmail: 'someone@example.invalid' }),
    ])
    expect(fs.map((f) => `${f.level} ${f.message.slice(0, 30)}`)).toEqual([
      'error Commit a1b2c3d carries a Co-Au',
      'error Commit a1b2c3d carries an assi',
      'error Commit b2 is authored by "depe',
      'error Commit c3 carries a session tr',
      'error Commit e5 carries an assistant',
      'warning Commit d4 is authored by "Some',
    ])
  })
})

describe('sections parsing', () => {
  it('ignores HTML comments and keeps headings case-insensitive', () => {
    const s = sections('## Outcome\n<!-- what -->\n\n## gates\nok\n')
    expect(s.get('outcome')).toBe('')
    expect(s.get('gates')).toBe('ok')
  })
})

describe('labels.yml', () => {
  const labels = parseLabels(readFileSync(`${ROOT}.github/labels.yml`, 'utf8'))
  const names = new Set(labels.map((l) => l.name))

  it('lists every label the checks, the release train and the issue forms use', () => {
    const used = [
      ...Object.keys(TYPES).map((t) => `type: ${t}`),
      ...AREAS.map((a) => `area: ${a}`),
      ...SIZES.map((s) => `size: ${s}`),
      ...['low', 'medium', 'high'].map((r) => `risk: ${r}`),
      ...DERIVED_FLAGS,
      ...STICKY_FLAGS,
      ...Object.values(LABEL),
      ...COMPONENT_IDS.flatMap((c) => [majorLabel(c), breakingLabel(c)]),
    ]
    const forms = readdirSync(`${ROOT}.github/ISSUE_TEMPLATE`).filter(
      (f) => f.endsWith('.yml') && f !== 'config.yml',
    )
    for (const form of forms) {
      const text = readFileSync(`${ROOT}.github/ISSUE_TEMPLATE/${form}`, 'utf8')
      const m = /^labels: \[(.*)\]$/m.exec(text)
      expect(m, `${form} has a labels line`).not.toBeNull()
      used.push(...(m?.[1] ?? '').split(',').map((l) => l.trim().replace(/^"|"$/g, '')))
    }
    expect(used.filter((l) => !names.has(l))).toEqual([])
  })

  it('refuses malformed entries', () => {
    expect(() => parseLabels('- name: "a"\n  color: "zzzzzz"\n  description: "x"\n')).toThrow(/hex/)
    expect(() => parseLabels('- name: "a"\n  color: "000000"\n')).toThrow(/lacks/)
    expect(() => parseLabels('- name: a\n')).toThrow(/labels.yml:1/)
    expect(() =>
      parseLabels(
        '- name: "a"\n  color: "000000"\n  description: ""\n- name: "A"\n  color: "000000"\n  description: ""\n',
      ),
    ).toThrow(/twice/)
  })

  it('plans creations and updates, and deletions only with --prune', () => {
    const wanted = [
      { name: 'a', color: '000000', description: 'x' },
      { name: 'b', color: '111111', description: 'y' },
    ]
    const existing = [
      { name: 'A', color: '000000', description: 'x' },
      { name: 'z', color: '222222', description: null },
    ]
    expect(planSync(wanted, existing, false)).toEqual({
      create: [wanted[1]],
      update: [{ from: 'A', to: wanted[0] }],
      remove: [],
    })
    expect(planSync(wanted, existing, true).remove).toEqual(['z'])
  })
})
