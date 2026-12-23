import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROLE_NAMES } from '@exponetdb/postgres'
import {
  createDatabase,
  dropDatabase,
  runAsSuperuser,
  runPsql,
  SUPABASE_ALIASES,
  SUPABASE_FILES,
  serverFor,
  supabaseTargetStatements,
  withRolesHeld,
  withSuperuser,
} from '@exponetdb/testkit'
import { type ServerType, serve } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld, OWNER_ROLE } from './support/mcp-int-world.ts'

/**
 * The CLI as a real process for the new commands of Wave 9 Part A (order
 * A1, A7, A8, §11): a person's CLI, holding a token for the audience `api`
 * issued by the real authorization code flow and consent, against serve's
 * public app over HTTP and the real worker, on real PostgreSQL 17:
 *
 * - A8: `cluster bootstrap-sql` for two databases before their registration,
 *   with the project's execution roles and the legacy ledger read, run with
 *   psql twice; `cluster declare-tier` plans, and applying it asks for a
 *   fresh confirmation (exit 3 without input);
 * - A7: `migration import scratch-check` is ready on the prepared targets;
 * - A1: `migration import analyze` from the project file (`layout:
 *   legacy+bundles`, the project's `baseline:<slug>`, `--hints` with a
 *   multi-file alias and the ledgers), `plan apply`, `migration import
 *   report`, `resolve` and `baseline --apply`, on the real-shape Supabase
 *   history; the observer reads the ledger only through the bootstrap
 *   SQL's grant.
 *
 * It then reads the imported database with the commands for one database (README §11) and accepts
 * a change made outside ExponetDB, and it stores a migration, follows it and discards it.
 *
 * The CLI talks REST only; the test reads the databases as a superuser only
 * to check independently. EXDB_CLI_BIN runs it against an installed CLI.
 */
const CLI_MAIN = fileURLToPath(new URL('../../cli/src/main.ts', import.meta.url))
const INSTALLED_CLI = process.env['EXDB_CLI_BIN']
const CLI_COMMAND: readonly [string, readonly string[]] =
  INSTALLED_CLI === undefined || INSTALLED_CLI === ''
    ? ['bun', ['--conditions=@exponetdb/source', CLI_MAIN]]
    : [INSTALLED_CLI, []]

const pg17 = serverFor(17)
const BASELINE = 'acme-supabase-2026'
/** The test servers are shared: their ExponetDB roles keep the test kit's connection limit. */
const shared = (script: string) =>
  script.replaceAll(/CONNECTION LIMIT [0-9]+/g, 'CONNECTION LIMIT 32')

let w: McpWorld
let listener: ServerType
let base = ''
let home = ''
let repo = ''
let importedDb = ''
let scratchDb = ''
const paths = { imported: '', scratch: '' }

interface Run {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

async function cli(
  args: readonly string[],
  options: {
    drive?: boolean
    /**
     * Maturation D-12: a production apply from the CLI needs a step-up; the person confirms the
     * one the CLI prints (link and code on stderr) in the browser, as a person at the terminal.
     */
    confirmStepUp?: boolean
    /** What the command reads with `--stdin`. */
    stdin?: string
  } = {},
): Promise<Run> {
  const child = spawn(CLI_COMMAND[0], [...CLI_COMMAND[1], ...args], {
    cwd: repo,
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      EXPONETDB_CONFIG_DIR: join(home, 'config'),
      NO_COLOR: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end(options.stdin ?? '')
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    stdout += d
  })
  child.stderr.setEncoding('utf8').on('data', (d: string) => {
    stderr += d
  })
  let running = true
  const done = new Promise<number>((resolve) => {
    child.on('close', (code) => {
      running = false
      resolve(code ?? -1)
    })
  })
  if (options.drive === true || options.confirmStepUp === true) {
    let confirmed = false
    while (running) {
      const stepUp = /step-up#id=(stu_[0-9A-Z]{26})[\s\S]*?Code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(
        stderr,
      )
      if (options.confirmStepUp === true && !confirmed && stepUp !== null) {
        confirmed = true
        await w.owner.reauth()
        const answer = await w.owner.browser.call('POST', `/api/v1/step-ups/${stepUp[1]}/confirm`, {
          userCode: stepUp[2],
        })
        expect(answer.status, answer.text).toBe(200)
      }
      if (options.drive === true) await w.drive()
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  return { code: await done, stdout, stderr }
}

const json = (r: Run) => JSON.parse(r.stdout)

/** A nonprod environment of the world's product and a target on `database` in it. */
async function registerTarget(slug: string, database: string): Promise<string> {
  await w.planAndApply(`/api/v1/products/${w.ids.product}/environments`, {
    slug,
    displayName: slug,
    tier: 'nonprod',
  })
  const environments = await w.owner.browser.call(
    'GET',
    `/api/v1/products/${w.ids.product}/environments`,
  )
  const environmentId = environments.body.items.find((e: { slug: string }) => e.slug === slug).id
  const dbs = await w.owner.browser.call('GET', `/api/v1/clusters/${w.ids.cluster}/databases`)
  const databaseId = dbs.body.items.find((d: { name: string }) => d.name === database).id
  const planned = await w.owner.browser.call('POST', '/api/v1/targets', {
    projectId: w.ids.project,
    environmentId,
    databaseId,
  })
  expect(planned.status, planned.text).toBe(201)
  await w.owner.reauth()
  const applied = await w.owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  if (applied.body.state === 'awaiting_approval') {
    await w.owner.reauth()
    const approved = await w.owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/approve`,
      { planHash: planned.body.planHash, acknowledgeSelfApproval: true },
    )
    expect(approved.status, approved.text).toBe(200)
  }
  await w.drive()
  return `${w.ids.slug}/platform/${slug}`
}

/** A free local port (the CLI checks that the server's OAuth issuer is the origin it calls). */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((r) => probe.close(() => r()))
  return port
}

beforeAll(async () => {
  const port = await freePort()
  base = `http://localhost:${port}`
  w = await mcpWorld('exdb_cli_import', { origin: base })
  listener = serve({ fetch: w.app.fetch, hostname: '127.0.0.1', port })
  await new Promise((r) => setTimeout(r, 50))
  // The import manages `public` only (the ledger's schema stays outside).
  await w.planAndApply(`/api/v1/projects/${w.ids.project}/change-plans`, {
    managedScope: { includeSchemas: ['public'], excludeSchemas: [] },
  })
  // The imported database as the history left it, its ledgers in the real shape; the observer's
  // read of them comes from the bootstrap SQL below, not from the fixture.
  importedDb = await createDatabase(pg17, `${w.ids.slug}_legacy`)
  scratchDb = await createDatabase(pg17, `${w.ids.slug}_scratch`)
  const observerGrant = /^GRANT (USAGE|SELECT) ON .*exponetdb_observer$/
  await runAsSuperuser(pg17, importedDb, [
    `GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER_ROLE}`,
    ...supabaseTargetStatements(OWNER_ROLE, ROLE_NAMES.observer).filter(
      (s) => !observerGrant.test(s),
    ),
  ])
  await runAsSuperuser(pg17, scratchDb, [`GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER_ROLE}`])

  // The person's CLI: the token store a `login` leaves, with a token from the real code flow.
  home = await mkdtemp(join(tmpdir(), 'exdb-cli-import-'))
  repo = join(home, 'repo')
  await mkdir(repo)
  await mkdir(join(home, 'config'), { mode: 0o700 })
  // What `login --preset admin` asks for that these commands use (nodes.read reads cluster operations).
  const scope = [
    'targets.read',
    'nodes.read',
    'diagnostics.read',
    'schema.read',
    'schema.manage',
    'migrations.read',
    'migrations.plan',
    'migrations.import',
    'migrations.apply:nonprod',
    'registry.manage',
    'audit.read',
    'access.read',
    'access.manage',
    'policy.manage',
  ] as const
  const tokens = await w.apiTokens(scope, ['nonprod', 'prod'])
  const now = Date.now()
  await writeFile(
    join(home, 'config', 'credentials.json'),
    JSON.stringify({
      version: 1,
      credentials: {
        [base]: {
          server: base,
          clientId: 'exponetdb-cli',
          accessToken: tokens.access_token,
          accessExpiresAt: now + 600_000,
          refreshToken: tokens.refresh_token,
          scope: tokens.scope,
          obtainedAt: now,
        },
      },
    }),
    { mode: 0o600 },
  )
  const added = await cli(['profile', 'add', 'owner', '--server', base, '--auth', 'oauth', '--use'])
  expect(added.code, added.stderr).toBe(0)
}, 300_000)

afterAll(async () => {
  await new Promise<void>((r) => (listener === undefined ? r() : listener.close(() => r())))
  await w?.stop()
  if (home !== '') await rm(home, { recursive: true, force: true })
  for (const database of [importedDb, scratchDb]) {
    if (database !== '') await dropDatabase(pg17, database).catch(() => undefined)
  }
})

describe('the CLI for an external cluster and a legacy import', () => {
  it('A8: writes the bootstrap SQL before registration, which psql runs twice; declaring the tier needs a fresh confirmation', async () => {
    const written = await cli([
      'cluster',
      'bootstrap-sql',
      w.ids.cluster,
      '--database',
      `${importedDb},${scratchDb}`,
      '--project',
      w.ids.project,
      '--ledger',
      'supabase,applied_migrations',
      '--file',
      'bootstrap.sql',
      '--json',
    ])
    expect(written.code, written.stdout + written.stderr).toBe(0)
    expect(json(written).data).toMatchObject({
      pendingDatabases: [importedDb, scratchDb].sort(),
      executionRoles: [{ name: OWNER_ROLE, bypassRlsExcused: false }],
      legacyLedgers: ['applied_migrations', 'supabase'],
    })
    const script = await readFile(join(repo, 'bootstrap.sql'), 'utf8')
    expect(script).not.toMatch(/PASSWORD/)
    for (let i = 0; i < 2; i++) {
      // The script alters the shared ExponetDB roles: under the test kit's role lock.
      const ran = await withRolesHeld(pg17, () => runPsql(pg17, shared(script)))
      expect(ran.stderr).not.toMatch(/ERROR/)
      expect(ran.status).toBe(0)
    }
    const read = await withSuperuser(pg17, importedDb, async (c) => {
      const r = await c.query(
        `SELECT pg_catalog.has_table_privilege('exponetdb_observer', 'supabase_migrations.schema_migrations', 'SELECT') AS supabase,
                pg_catalog.has_table_privilege('exponetdb_observer', 'public.applied_migrations', 'SELECT') AS runner`,
      )
      return r.rows[0]
    })
    expect(read).toEqual({ supabase: true, runner: true })

    // Registered by the person with the CLI (the worker runs while the CLI waits).
    for (const database of [importedDb, scratchDb]) {
      // The cluster hosts a production target: --yes alone is refused (maturation D-12)...
      const unattended = await cli([
        'cluster',
        'database',
        'register',
        w.ids.cluster,
        database,
        '--apply',
        '--yes',
        '--no-input',
        '--json',
      ])
      expect([unattended.code, json(unattended).error.code]).toEqual([3, 'REAUTH_REQUIRED'])
      // ...and applies with the person's step-up confirmed in the browser.
      const registered = await cli(
        ['cluster', 'database', 'register', w.ids.cluster, database, '--apply', '--yes', '--json'],
        { drive: true, confirmStepUp: true },
      )
      expect(registered.code, registered.stdout + registered.stderr).toBe(0)
      expect(json(registered).data).toMatchObject({
        state: 'succeeded',
        verificationOutcome: 'passed',
      })
    }

    const declared = await cli([
      'cluster',
      'declare-tier',
      w.ids.cluster,
      '--tier',
      'prod',
      '--json',
    ])
    expect(declared.code, declared.stdout + declared.stderr).toBe(0)
    expect(json(declared).data).toMatchObject({
      kind: 'registry.cluster.declare_tier',
      subject: { clusterId: w.ids.cluster, tier: 'prod' },
    })
    // --yes is the CLI's own production confirmation; it never replaces the re-authentication.
    const unconfirmed = await cli([
      'plan',
      'apply',
      json(declared).planId,
      '--yes',
      '--no-input',
      '--json',
    ])
    expect([unconfirmed.code, json(unconfirmed).error.code]).toEqual([3, 'REAUTH_REQUIRED'])
  }, 180_000)

  it('A7: the scratch preflight is ready on the prepared targets', async () => {
    paths.imported = await registerTarget('legacy', importedDb)
    paths.scratch = await registerTarget('scratch', scratchDb)
    const checked = await cli([
      'migration',
      'import',
      'scratch-check',
      '--target',
      paths.imported,
      '--scratch',
      paths.scratch,
      '--json',
    ])
    expect(checked.code, checked.stdout + checked.stderr).toBe(0)
    const data = json(checked).data
    expect(data.checks.map((c: { check: string; status: string }) => [c.check, c.status])).toEqual([
      ['scratch_usable', 'pass'],
      ['identity', 'pass'],
      ['empty', 'pass'],
      ['extensions', 'pass'],
      ['outside_scope', 'pass'],
      ['execution_role', 'pass'],
    ])
    expect(data.ready).toBe(true)
  }, 180_000)

  it('A1: analyzes from the project file, reports, resolves and baselines the real-shape history', async () => {
    await writeFile(
      join(repo, 'exponetdb.project.yaml'),
      [
        'schema: exponetdb.project/v1',
        `project: ${w.ids.slug}/platform`,
        'layout: legacy+bundles',
        'executionRoles:',
        `  owner: ${OWNER_ROLE}`,
        'managedScope:',
        '  includeSchemas: [public]',
        '  excludeSchemas: []',
        'lintProfile: standard',
        'bundleRoots:',
        '  - migrations',
        'legacy:',
        '  directory: legacy',
        `  baseline: baseline:${BASELINE}`,
        '',
      ].join('\n'),
    )
    await mkdir(join(repo, 'legacy'))
    await mkdir(join(repo, 'migrations'))
    for (const f of SUPABASE_FILES) await writeFile(join(repo, 'legacy', f.name), f.text)
    await writeFile(
      join(repo, 'hints.yaml'),
      [
        'aliases:',
        ...Object.entries(SUPABASE_ALIASES).map(
          ([name, stems]) => `  ${name}: [${stems.join(', ')}]`,
        ),
        'ledgers: [supabase, applied_migrations]',
        '',
      ].join('\n'),
    )
    // A change made after the registration and before the analysis (as on the first real
    // target): drift reports it against the registration snapshot until the baseline verifies.
    await runAsSuperuser(pg17, importedDb, ['CREATE TABLE public.acme_after_registration (id int)'])
    const driftBefore = await cli(['drift', 'check', paths.imported, '--json'])
    expect(driftBefore.code, driftBefore.stdout + driftBefore.stderr).toBe(0)
    expect(json(driftBefore).data).toMatchObject({ status: 'drifted' })
    const analyzed = await cli([
      'migration',
      'import',
      'analyze',
      '--target',
      paths.imported,
      '--scratch',
      paths.scratch,
      '--hints',
      'hints.yaml',
      '--json',
    ])
    expect(analyzed.code, analyzed.stdout + analyzed.stderr).toBe(0)
    const plan = json(analyzed)
    expect(plan.data).toMatchObject({ kind: 'migration.import.replay', decision: 'allow' })
    const reportId = String(plan.data.change.content.reportId)
    // The project's baseline, given as baseline:<slug> in the project file.
    expect(plan.data.change.content.baselineId).toBe(`baseline:${BASELINE}`)
    const replayed = await cli(['plan', 'apply', plan.planId, '--json'], { drive: true })
    expect(replayed.code, replayed.stdout + replayed.stderr).toBe(0)
    expect(json(replayed).data).toMatchObject({ state: 'succeeded', applyOutcome: 'applied' })

    const reported = await cli([
      'migration',
      'import',
      'report',
      reportId,
      '--target',
      paths.imported,
      '--json',
    ])
    expect(reported.code, reported.stderr).toBe(0)
    const report = json(reported).data
    expect(report.state).toBe('open')
    const item = (id: string) =>
      report.items.find((i: { legacyId: string }) => i.legacyId === id) as
        | { itemId: string; state: string; evidenceStrength: string; evidence: string[] }
        | undefined
    // The ledgers were read through the bootstrap SQL's grant: content evidence, not names.
    expect(item('legacy:0100_accounts')).toMatchObject({
      state: 'recorded_present',
      evidenceStrength: 'medium',
      evidence: expect.arrayContaining(['supabase:statements_normalized']),
    })
    for (const stem of ['0103_notes', '0104_notes_index']) {
      expect(item(`legacy:${stem}`)).toMatchObject({ state: 'recorded_present' })
    }
    expect(item('legacy:0107_settings')).toMatchObject({
      state: 'unrecorded_present',
      evidenceStrength: 'weak',
    })
    const table = await cli(['migration', 'import', 'report', reportId, '--target', paths.imported])
    expect(table.code).toBe(0)
    expect(table.stdout).toContain('0100_accounts')
    expect(table.stdout).not.toContain('\u001b[')

    // A person decides what needs a decision, with a note.
    const open = report.items.filter(
      (i: { decision: unknown; state: string }) =>
        i.decision === null &&
        ['recorded_missing', 'unrecorded_missing', 'ambiguous'].includes(i.state),
    )
    expect(open.length).toBeGreaterThan(0)
    for (const i of open as { itemId: string; legacyId: string }[]) {
      const resolved = await cli([
        'migration',
        'import',
        'resolve',
        reportId,
        String(i.itemId),
        '--target',
        paths.imported,
        '--state',
        i.legacyId.startsWith('drift:') ? 'unrecorded_present' : 'recorded_missing',
        '--note',
        'reviewed by the CLI test',
        '--json',
      ])
      expect(resolved.code, resolved.stdout + resolved.stderr).toBe(0)
    }
    const baselined = await cli(
      [
        'migration',
        'import',
        'baseline',
        reportId,
        '--target',
        paths.imported,
        '--apply',
        '--json',
      ],
      { drive: true },
    )
    expect(baselined.code, baselined.stdout + baselined.stderr).toBe(0)
    expect(json(baselined).data).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    const ledger = await withSuperuser(pg17, importedDb, async (c) => {
      const r = await c.query(
        'SELECT migration_id, checksum_provenance FROM exponetdb.schema_migrations ORDER BY migration_id',
      )
      return new Map(r.rows.map((x) => [String(x.migration_id), String(x.checksum_provenance)]))
    })
    expect(ledger.get('legacy:0100_accounts')).toBe('legacy_applied_statements')
    expect(ledger.get('legacy:0107_settings')).toBe('legacy_file_at_import')
    expect(ledger.get(`baseline:${BASELINE}`)).toBeDefined()

    // Follow-up 3: the verified baseline is the drift reference (F4); its run is shown (F2) and
    // can be run again as a planned operation (F3).
    const driftAfter = await cli(['drift', 'check', paths.imported, '--json'])
    expect(driftAfter.code, driftAfter.stdout + driftAfter.stderr).toBe(0)
    const after = json(driftAfter).data
    expect(after.status).toBe('clean')
    expect(after.counts.resolved).toBeGreaterThan(0)
    expect(after.baselineFingerprint).toBe(after.currentFingerprint)
    const shown = await cli([
      'migration',
      'show',
      `baseline:${BASELINE}`,
      '--target',
      paths.imported,
      '--json',
    ])
    expect(shown.code, shown.stdout + shown.stderr).toBe(0)
    expect(json(shown).data.verifications.at(-1)).toMatchObject({
      migrationId: `baseline:${BASELINE}`,
      status: 'passed',
      structural: { status: 'passed', failed: 0 },
      engine: { status: 'passed' },
    })
    const reverified = await cli(
      ['migration', 'verify', `baseline:${BASELINE}`, '--target', paths.imported, '--json'],
      { drive: true },
    )
    expect(reverified.code, reverified.stdout + reverified.stderr).toBe(0)
    expect(json(reverified).data).toMatchObject({
      kind: 'migration.verify',
      state: 'succeeded',
      verificationOutcome: 'passed',
      verifications: [{ migrationId: `baseline:${BASELINE}`, status: 'passed' }],
    })
    // Nothing of a token in any output.
    for (const r of [analyzed, replayed, reported, baselined, shown, reverified]) {
      expect(r.stdout + r.stderr).not.toMatch(/ex(at|rt)_/)
    }
  }, 300_000)

  it('reads one database: settings, roles, objects, locks, health over time and past drift checks', async () => {
    const read = async (...args: string[]) => {
      const r = await cli([...args, '--json'])
      expect(r.code, args.join(' ') + r.stdout + r.stderr).toBe(0)
      return json(r).data
    }
    const settings = await read('target', 'settings', paths.imported, '--search', 'server_version')
    expect(settings.settings).toContainEqual(
      expect.objectContaining({ name: 'server_version', value: expect.stringMatching(/^17/) }),
    )
    const roles = await read('target', 'roles', paths.imported)
    expect(roles.roles.map((r: { name: string }) => r.name)).toContain(OWNER_ROLE)
    const objects = await read(
      ...['schema', 'list', paths.imported, '--kinds', 'table', '--name', 'acme_after'],
    )
    expect(objects.items).toMatchObject([
      { kind: 'table', schema: 'public', name: 'acme_after_registration' },
    ])
    expect(await read('lock', 'list', paths.imported)).toMatchObject({ waits: [], source: 'live' })
    expect(await read('health', 'history', paths.imported)).toMatchObject({
      buckets: expect.any(Array),
    })
    const checks = await cli(['drift', 'list', paths.imported])
    expect(checks.code, checks.stderr).toBe(0)
    expect(checks.stdout).toMatch(/clean/)
    expect(checks.stdout).toMatch(/drifted/)
  }, 60_000)

  it('reads the whole installation: numbers, its own health, certificates, the audit chain, what blocks a removal', async () => {
    const read = async (...args: string[]) => {
      const r = await cli(args)
      expect(r.code, args.join(' ') + r.stdout + r.stderr).toBe(0)
      return r.stdout
    }
    expect(await read('overview')).toMatch(/Databases:\s+all:\s+[1-9]/)
    expect(await read('installation', 'health')).toContain('ExponetDB’s own database')
    expect(await read('certificate', 'list')).toMatch(/Agent root CA/)
    expect(await read('audit', 'chain')).toMatch(/verified .*sequence \d+/)
    const clusters = json(await cli(['cluster', 'list', '--json'])).data.items
    const blocked = await read('cluster', 'remove-check', clusters[0].id)
    expect(blocked).toMatch(/blocked/)
    expect(blocked).toMatch(/dbs_/)
    const shown = await read(
      'schema',
      'show',
      paths.imported,
      'table',
      'public.acme_after_registration',
    )
    expect(shown).toMatch(/Row level security:/)
  }, 60_000)

  it('reads who may do what: people, the review, grants, a client, the rules, notifications', async () => {
    const read = async (...args: string[]) => {
      const r = await cli(args)
      expect(r.code, args.join(' ') + r.stdout + r.stderr).toBe(0)
      return r.stdout
    }
    const people = json(await cli(['access', 'identities', '--json'])).data.items
    expect(await read('access', 'identity', people[0].id)).toMatch(/Passkeys:\s+\d/)
    expect(await read('access', 'review')).toMatch(/owner .*\n\s+Who:\s+idn_/)
    const grants = json(await cli(['access', 'grants', '--state', 'active', '--json'])).data.items
    expect(grants.length).toBeGreaterThan(0)
    expect(await read('access', 'grants')).toMatch(/Scopes:\s+\S+/)
    const client = await read('access', 'oauth-client', grants[0].client.id)
    expect(client).toMatch(/Name chosen by:\s+ExponetDB/)
    expect(client).toMatch(/Approved:\s+not needed: part of ExponetDB/)
    expect(await read('access', 'service-accounts')).toContain('No service accounts yet.')
    expect(await read('access', 'api-keys')).toContain('No API keys match.')
    expect(await read('policy', 'list')).toMatch(/data\.read\s+refuses/)
    expect(await read('policy', 'show', 'data.read')).toMatch(/mode: "/)
    expect(await read('notification', 'list')).toContain('0 not acknowledged')
    expect(await read('notification', 'channels')).toContain('degraded mode')
    expect(await read('plan', 'authorizations')).toContain('authorization window')
  }, 60_000)

  it('changes who may do what, a rule and a channel through plans, applied with the proof in the browser', async () => {
    const viewer = await w.invitePerson('cli.viewer@example.test', 'viewer', {
      kind: 'product',
      productId: w.ids.product,
    })
    const run = async (args: readonly string[], options: Parameters<typeof cli>[1] = {}) => {
      const r = await cli(args, options)
      expect(r.code, args.join(' ') + r.stdout + r.stderr).toBe(0)
      return r
    }
    const apply = async (r: Run) => {
      const planId = /plan apply (pln_[0-9A-Z]{26})/.exec(r.stdout)?.[1]
      expect(planId, r.stdout).toBeDefined()
      const applied = await run(['plan', 'apply', String(planId), '--yes', '--json'], {
        drive: true,
        confirmStepUp: true,
      })
      // The command line never gives the proof itself: it sends the person to the browser.
      expect(applied.stderr).toContain('step-up#id=')
      expect(json(applied).data).toMatchObject({ state: 'succeeded' })
    }
    const bindings = async () =>
      json(await run(['access', 'bindings', '--identity', viewer.identityId, '--json']))
        .data.items.filter((b: { state: string }) => b.state === 'active')
        .map((b: { roleId: string; id: string }) => [b.roleId, b.id])

    const bind = await run([
      ...['access', 'bind-role', viewer.identityId, '--role', 'developer'],
      ...['--target', paths.imported, '--ends-in', '2h', '--reason', 'Try the import'],
    ])
    expect(bind.stdout).toMatch(/Gets the role:\s+developer/)
    expect(bind.stdout).toMatch(/Applies to:\s+target tgt_/)
    expect(bind.stdout).toMatch(/Covers production:\s+no/)
    expect(bind.stdout).toMatch(/Reason:\s+Try the import/)
    expect(bind.stdout).toMatch(/Roles now:\s+viewer on product prd_/)
    expect(bind.stdout).not.toContain('not named by the server')
    expect((await bindings()).map(([role]: string[]) => role)).toEqual(['viewer'])
    await apply(bind)
    const held = await bindings()
    expect(held.map(([role]: string[]) => role).sort()).toEqual(['developer', 'viewer'])

    const remove = await run([
      ...['access', 'remove-role', held.find(([role]: string[]) => role === 'developer')[1]],
    ])
    expect(remove.stdout).toMatch(/Loses the role:\s+developer on target tgt_/)
    expect(remove.stdout).not.toContain('not named by the server')
    expect(remove.stderr).toContain(viewer.identityId)
    await apply(remove)
    // A denied plan names the rule.
    const owners = json(await run(['access', 'bindings', '--json'])).data.items
    const last = owners.find(
      (b: { roleId: string; state: string }) => b.roleId === 'owner' && b.state === 'active',
    )
    const denied = await cli(['access', 'remove-role', last.id])
    expect(denied.code).toBe(4)
    expect(denied.stdout + denied.stderr).toContain('access.last-owner')
    expect((await bindings()).map(([role]: string[]) => role)).toEqual(['viewer'])

    const rule = await run([
      ...['policy', 'change', 'data.read', '--target', paths.imported],
      ...['--set', 'mode=humans_only', '--set', 'sensitiveColumns=["public.customers.email"]'],
    ])
    expect(rule.stdout).toMatch(/mode now:\s+"by_tier"/)
    expect(rule.stdout).toMatch(/mode after:\s+"humans_only"/)
    expect(rule.stdout).toContain('["public.customers.email"]')
    await apply(rule)
    expect((await run(['policy', 'show', 'data.read'])).stdout).toContain('humans_only')

    const secret = 'n'.repeat(40)
    const channel = await run(['notification', 'add-channel', 'On call', '--stdin'], {
      stdin: `https://hooks.example.test/services/path-token\n${secret}\n`,
    })
    expect(channel.stdout).toContain('hooks.example.test')
    expect(channel.stdout).toContain('On call')
    for (const hidden of ['path-token', secret])
      expect(channel.stdout + channel.stderr).not.toContain(hidden)
    await apply(channel)
    const added = json(await run(['notification', 'channels', '--json'])).data.items[0]
    const off = await run([
      'notification',
      'change-channel',
      added.channelId,
      '--state',
      'disabled',
    ])
    expect(off.stderr).toContain('is On call (enabled).')
    expect(off.stdout).toMatch(/State:\s+disabled/)

    const erase = await run(['access', 'erase-identity', viewer.identityId])
    expect(erase.stderr).toContain(viewer.identityId)
    expect(erase.stdout).toMatch(/State now:\s+active/)
    expect(erase.stdout).toMatch(/Removed for good:/)
    const enable = await cli(['access', 'enable-identity', viewer.identityId])
    expect(enable.code).not.toBe(0)
  }, 120_000)

  it('accepts a change made outside ExponetDB: a plan, applied only when it is asked for', async () => {
    await runAsSuperuser(pg17, importedDb, ['CREATE TABLE public.acme_by_hand (id int)'])
    const drift = await cli(['drift', 'check', paths.imported, '--json'])
    expect(json(drift).data.status).toBe('drifted')
    const finding = json(drift).data.findings[0].id
    const planned = await cli(
      ['drift', 'accept', finding, '--reason', 'Added by hand on purpose', '--json'],
      { drive: true },
    )
    expect(planned.code, planned.stdout + planned.stderr).toBe(0)
    expect(json(planned).data).toMatchObject({ kind: 'drift.accept' })
    expect(json(await cli(['drift', 'check', paths.imported, '--json'])).data.status).toBe(
      'drifted',
    )
    const applied = await cli(['plan', 'apply', json(planned).planId, '--yes', '--json'], {
      drive: true,
      confirmStepUp: true,
    })
    expect(applied.code, applied.stdout + applied.stderr).toBe(0)
    expect(json(applied).data).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect(json(await cli(['drift', 'check', paths.imported, '--json'])).data.status).toBe('clean')
  }, 120_000)

  it('follows a stored migration: how far it is, its text, and discarding it', async () => {
    const project = paths.imported.split('/').slice(0, 2).join('/')
    const environment = paths.imported.split('/')[2] ?? ''
    const created = await cli(['migration', 'new', 'acme-never-applied', '--json'])
    expect(created.code, created.stdout + created.stderr).toBe(0)
    const { migrationId: id, path } = json(created).data
    const sql = 'CREATE TABLE public.acme_never_applied (id bigint PRIMARY KEY);\n'
    await writeFile(join(path, 'up.sql'), sql)
    const manifest = await readFile(join(path, 'migration.yaml'), 'utf8')
    await writeFile(
      join(path, 'migration.yaml'),
      manifest.replace('execution:\n', 'execution:\n  role: owner\n  searchPath: [public]\n'),
    )
    const stored = await cli(['migration', 'ingest', id, '--json'])
    expect(stored.code, stored.stdout + stored.stderr).toBe(0)

    const open = async () => {
      const r = await cli([
        ...['migration', 'promotion', project, '--environment', environment, '--json'],
      ])
      expect(r.code, r.stdout + r.stderr).toBe(0)
      return json(r).data.bundles.map((b: { migrationId: string }) => b.migrationId)
    }
    expect(await open()).toEqual([id])
    const table = await cli(['migration', 'promotion', project])
    expect(table.stdout).toMatch(new RegExp(`${id}\\s+acme-never-applied\\s+.*not applied`))
    const shown = await cli(['migration', 'bundle', 'show', project, id])
    expect(shown.stdout).toMatch(/1\s+\S+ ago|1\s+just now|1\s+0s ago/)
    const file = await cli(['migration', 'bundle', 'file', project, id, '--json'])
    expect(json(file).data).toMatchObject({ file: 'up.sql', revision: 1, text: sql })

    const discard = () =>
      cli(['migration', 'discard', project, id, '--reason', 'Never needed', '--json'])
    const first = await discard()
    expect(first.code, first.stdout + first.stderr).toBe(0)
    expect(json(first).data).toMatchObject({ migrationId: id, status: 'discarded' })
    expect(json(await discard()).data.status).toBe('unchanged')
    expect(await open()).toEqual([])
  }, 60_000)
})
