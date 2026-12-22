import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isDocsPath, needsHeavyJobs } from '../ci/changes.ts'

/**
 * The structure of the workflows that the process relies on (pull-requests.md
 * §5, versioning.md §5). CI also runs actionlint on every workflow; these
 * tests pin the properties a syntax check cannot see.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (name: string) => readFileSync(`${ROOT}.github/workflows/${name}`, 'utf8')
/** The workflow without comment lines. */
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')

/** Top-level job ids and each job's text. */
function jobs(workflow: string): Map<string, string> {
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + 7)
  const out = new Map<string, string>()
  const parts = body.split(/^ {2}(?=[a-z][a-z0-9-]*:$)/m).filter((p) => p.trim().length > 0)
  for (const part of parts) {
    const id = part.slice(0, part.indexOf(':'))
    out.set(id, part)
  }
  return out
}

const HEAVY = ['postgres', 'browser', 'image', 'go', 'node-pg', 'backup-lab', 'node-host-scenarios']
const ALWAYS = ['changes', 'workflows', 'typescript']

describe('ci.yml', () => {
  const ci = read('ci.yml')
  const all = jobs(ci)

  it('has the expected jobs', () => {
    expect([...all.keys()].sort()).toEqual([...ALWAYS, ...HEAVY, 'ci-ok'].sort())
  })

  it('makes ci-ok depend on every other job and always run', () => {
    const ok = all.get('ci-ok') ?? ''
    expect(ok).toContain('if: always()')
    const needs =
      /needs: \[(.*)\]/
        .exec(ok)?.[1]
        ?.split(',')
        .map((s) => s.trim()) ?? []
    expect(needs.sort()).toEqual([...all.keys()].filter((j) => j !== 'ci-ok').sort())
    // Only heavy jobs may be skipped, and only for documentation-only changes.
    expect(ok).toContain('changes|workflows|typescript) ;;')
    expect(ok).toContain('if [ "$heavy" = false ]; then may_skip=true; fi')
  })

  it('skips only the heavy jobs, and only by the changes job', () => {
    for (const id of HEAVY) {
      const job = all.get(id) ?? ''
      expect(job, id).toContain("needs: changes\n    if: needs.changes.outputs.heavy == 'true'\n")
    }
    for (const id of ALWAYS) expect(all.get(id) ?? '', id).not.toMatch(/^ {4}if:/m)
  })

  it('caches only the Bun download cache, keyed on the lockfile', () => {
    const caches = ci.match(/uses: actions\/cache@/g) ?? []
    expect(caches.length).toBeGreaterThan(0)
    expect(
      ci.match(
        /path: ~\/\.bun\/install\/cache\n {10}key: bun-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('bun\.lock'\) \}\}/g,
      ),
    ).toHaveLength(caches.length)
    expect(ci).not.toContain('restore-keys')
  })
})

describe('docs-only classification', () => {
  it('treats documentation, issue forms and the PR template as docs', () => {
    expect(
      needsHeavyJobs([
        'exponetdb-docs/12-operations/versioning.md',
        'README.md',
        'CLAUDE.md',
        '.github/ISSUE_TEMPLATE/bug.yml',
        '.github/pull_request_template.md',
        '.github/labels.yml',
      ]),
    ).toBe(false)
  })

  it('runs everything for code, workflows, shipped documents or an unknown diff', () => {
    expect(isDocsPath('exponetdb-docs/12-operations/node-runbook.md')).toBe(false)
    expect(isDocsPath('THIRD_PARTY_NOTICES.md')).toBe(false)
    expect(isDocsPath('apps/cli/README.md')).toBe(false)
    expect(isDocsPath('.github/workflows/ci.yml')).toBe(false)
    expect(needsHeavyJobs(['exponetdb-docs/a.md', 'apps/server/src/a.ts'])).toBe(true)
    expect(needsHeavyJobs([])).toBe(true)
  })
})

describe('release.yml', () => {
  const release = read('release.yml')

  it('cuts daily at a fixed minute that is not :00', () => {
    const cron = /cron: '(\d+) (\d+) \* \* \*'/.exec(release)
    expect(cron).not.toBeNull()
    expect(Number(cron?.[1])).not.toBe(0)
  })

  it('separates drafts from cuts and keeps the bot credentials in the release environment', () => {
    // Drafts and cuts never share a group: a pending cut is never replaced by a drafts run.
    expect(release).toContain('group: release-drafts\n      cancel-in-progress: true')
    expect(release).toContain('group: release-cut\n      cancel-in-progress: false')
    expect(release).not.toMatch(/^concurrency:/m)
    expect(release).toContain('environment: release')
    const open = '$' + '{{'
    expect(release).toContain(`client-id: ${open} vars.BOT_CLIENT_ID }}`)
    expect(release).toContain(`private-key: ${open} secrets.BOT_APP_KEY }}`)
    expect(release).toContain(
      `RELEASE_IDENTITY: ${open} steps.app.outputs.token != '' && 'app' || 'fallback' }}`,
    )
  })

  it('refuses a missing or unprotected release environment and runs automatically only when switched on', () => {
    const pre = jobs(release).get('preflight') ?? ''
    expect(pre).not.toMatch(/^ {4}environment:/m)
    expect(pre).toContain('environments/release/deployment-branch-policies')
    expect(pre).toContain('[ "$branches" != "branch:main" ]')
    expect(pre).toContain('[ "$' + '{TRAIN:-}" != on ]')
    for (const id of ['drafts', 'cut']) {
      expect(jobs(release).get(id) ?? '', id).toContain('needs: preflight')
    }
  })

  it('takes the immediate path only after a green CI run of a push to main', () => {
    expect(release).toContain("github.event.workflow_run.conclusion == 'success'")
    expect(release).toContain("github.event.workflow_run.event == 'push'")
  })

  it('passes inputs through the environment, never into the script text', () => {
    // Every `run: |` block: the lines indented deeper than its `run:` line.
    const lines = release.split('\n')
    const scripts: string[] = []
    lines.forEach((line, n) => {
      const m = /^( *)run: \|$/.exec(line)
      if (m === null) return
      const indent = (m[1] ?? '').length
      const body: string[] = []
      for (const next of lines.slice(n + 1)) {
        if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break
        body.push(next)
      }
      scripts.push(body.join('\n'))
    })
    expect(scripts.length).toBe(5)
    for (const script of scripts) expect(script).not.toContain('$' + '{{')
  })

  it('builds the agent package without write access and attaches it without running it', () => {
    const all = jobs(release)
    const build = all.get('agent-package') ?? ''
    expect(build).toContain('    permissions:\n      contents: read\n    steps:')
    expect(build).toContain('ref: refs/tags/$' + '{{ needs.cut.outputs.agent_tag }}')
    const attach = all.get('agent-attach') ?? ''
    expect(attach).toContain('needs: [cut, agent-package, agent-sign]')
    expect(attach).toContain('ref: main')
    expect(attach).not.toContain('packaging/')
    expect(attach).toMatch(/group: agent-attach-\S.*\n {6}cancel-in-progress: false/)
    // Checked before it is signed, signed before it is attached.
    const order = ['--dry-run', 'uses: actions/attest@', 'name: Attach to the release']
    const at = order.map((o) => attach.indexOf(o))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at).not.toContain(-1)
    for (const job of [build, attach]) {
      expect(code(job)).not.toMatch(/^ {4}environment:/m)
      expect(code(job)).not.toContain('secrets.')
    }
  })

  it('shows the release key to one job that runs only the release tool of main', () => {
    const all = jobs(release)
    const sign = all.get('agent-sign') ?? ''
    expect(sign).toContain(
      '    environment: agent-release\n    permissions:\n      contents: read\n',
    )
    expect(sign).toContain("needs.cut.outputs.agent_sign == 'true'")
    expect(sign).toContain('ref: main')
    expect(sign).not.toContain('packaging/')
    // In the environment of its one step, after every action but the last.
    const step = sign.slice(sign.indexOf('- name: Sign the manifest'))
    expect(step.match(/secrets\./g)).toHaveLength(1)
    expect(sign.match(/secrets\./g)).toHaveLength(1)
    for (const [name, job] of all) {
      if (name === 'agent-sign') continue
      expect(code(job), name).not.toMatch(/AGENT_RELEASE_KEY|environment: agent-release/)
    }
  })

  it('never deploys or pushes an image', () => {
    expect(code(release)).not.toMatch(/docker (?:push|login)|publish-image|coolify|\bssh\b/i)
  })
})

describe('publish-image.yml', () => {
  it('stays manual', () => {
    const publish = read('publish-image.yml')
    const on = publish.slice(publish.indexOf('\non:\n'), publish.indexOf('\npermissions:'))
    expect(on).toContain('workflow_dispatch:')
    expect(on).not.toMatch(/\n {2}(?:push|workflow_run|schedule|release):/)
  })
})

describe('pr-quality.yml', () => {
  it('never runs the pull request code with a privileged token', () => {
    const pr = read('pr-quality.yml')
    expect(code(pr)).not.toContain('pull_request_target')
    expect(pr).toContain('name: PR checks')
  })
})

describe('the proposed ruleset (pull-requests.md §7)', () => {
  const ruleset = JSON.parse(
    readFileSync(`${ROOT}exponetdb-docs/12-operations/rulesets/main.json`, 'utf8'),
  ) as {
    bypass_actors: { actor_type: string }[]
    rules: {
      type: string
      parameters?: {
        required_status_checks?: { context: string; integration_id: number }[]
        allowed_merge_methods?: string[]
      }
    }[]
  }

  it('requires the check names the workflows really report', () => {
    const checks =
      ruleset.rules.find((r) => r.type === 'required_status_checks')?.parameters
        ?.required_status_checks ?? []
    expect(checks.map((c) => c.context)).toEqual(['ci-ok', 'PR checks'])
    expect(read('ci.yml')).toMatch(/\n {2}ci-ok:\n[\s\S]*?\n {4}name: ci-ok\n/)
    expect(read('pr-quality.yml')).toContain('name: PR checks')
    // GitHub Actions' app id: no other app can satisfy the check.
    expect(new Set(checks.map((c) => c.integration_id))).toEqual(new Set([15368]))
  })

  it('blocks deletion and force pushes, allows merge commits only, and lets only the app bypass', () => {
    const types = ruleset.rules.map((r) => r.type)
    expect(types).toEqual(expect.arrayContaining(['deletion', 'non_fast_forward', 'pull_request']))
    expect(
      ruleset.rules.find((r) => r.type === 'pull_request')?.parameters?.allowed_merge_methods,
    ).toEqual(['merge'])
    // The file grants no bypass at all: GitHub refuses to import an actor it
    // cannot resolve, and the app's id is specific to the installation. The
    // only bypass is exponet-bot, added by the owner after the import, as
    // pull-requests.md §7 says.
    expect(ruleset.bypass_actors).toEqual([])
    const doc = readFileSync(`${ROOT}exponetdb-docs/12-operations/pull-requests.md`, 'utf8')
    expect(doc).toContain('bypass: only exponet-bot')
    expect(doc).toContain('adds exponet-bot under **Bypass')
  })
})
