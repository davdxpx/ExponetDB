import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { isCanonicalUlid, newUlid } from '@exponetdb/kernel'
import {
  scratchCopyCommands,
  scratchResetSql,
  type ValidatedBundle,
  validateBundle,
} from '@exponetdb/migrations/format'
import { buildGraph } from '@exponetdb/migrations/graph'
import { type LintFinding, lintBundles, type Tier } from '@exponetdb/migrations/lint'
import type { ImportReport, MigrationStatus, PlanView, ScratchCheck } from '@exponetdb/sdk'
import { applyPlan, planResult } from '../cli/apply.ts'
import { apiFailure } from '../cli/dispatch.ts'
import { EXIT } from '../cli/exit.ts'
import { bodyFromFile, checkedBody } from '../cli/planning.ts'
import { arg, flag, listCommand, showCommand, TARGET_FLAG } from '../cli/reads.ts'
import { must, RemoteFailure } from '../cli/remote.ts'
import type { CommandInput, CommandSpec, FlagSpec, Remote, RunContext } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { PLAN_WAIT_FLAGS, WAIT_FLAGS, waits, watchOperation } from '../cli/watch.ts'
import { CliError } from '../errors.ts'
import { loadGrammar } from '../local/grammar.ts'
import {
  bundleRoots,
  currentProject,
  type LocalBundle,
  type LocalProject,
  readBundles,
} from '../local/project.ts'
import { ago, dash, header } from '../output/format.ts'
import { type Block, type CommandResult, result } from '../output/model.ts'
import { verificationFailureBlocks } from '../output/views.ts'
import { projectRef } from './registry.ts'

/**
 * Migrations ([`04-migrations/`](../../../../exponetdb-docs/04-migrations/README.md)):
 * authoring, lint, checksums and the graph run locally with the same pure
 * packages the server uses (no server, no database); status, plans,
 * applies, verifications, imports, resumes and rollbacks go through the
 * server, which decides everything. An apply exits 0 only when every
 * migration is applied and verified; a rollback or resume is always an
 * explicit new plan, never automatic.
 */
const READ = ['migrations.read']
const PLAN = ['migrations.plan']

const TARGET_REQUIRED: FlagSpec = { ...TARGET_FLAG, required: true }

const SCRATCH_CHECK_FLAGS: FlagSpec[] = [
  TARGET_REQUIRED,
  {
    name: 'scratch',
    type: 'string',
    placeholder: 'target',
    description: 'The scratch target (path or tgt_ id).',
    required: true,
  },
  {
    name: 'role',
    type: 'string',
    placeholder: 'alias',
    description: 'The execution role alias the replay runs as (the hints role; default owner).',
  },
  {
    name: 'hints',
    type: 'string',
    placeholder: 'path',
    description:
      'The analysis hints file: its role and notApplicable apply here too (the replay skips those files).',
  },
  {
    name: 'not-applicable',
    type: 'list',
    placeholder: 'files',
    description: 'Legacy files the replay skips, so the check does not read them either.',
  },
]

const PROJECT_FLAG: FlagSpec = {
  name: 'project',
  type: 'string',
  placeholder: 'project',
  description: 'The project: <product>/<project> or its prj_ id.',
  required: true,
}

const workdir = (ctx: RunContext) => ctx.global.workdir ?? ctx.io.cwd

// ----- local -----

interface Validated {
  readonly bundle: LocalBundle
  readonly validated: ValidatedBundle | undefined
  readonly error: string | undefined
}

function validateAll(bundles: readonly LocalBundle[]): Validated[] {
  return bundles.map((bundle) => {
    const r = validateBundle(bundle.input)
    if (r.ok) return { bundle, validated: r.value, error: undefined }
    const e = r.error
    return {
      bundle,
      validated: undefined,
      error:
        e.code === 'MIGRATION_BUNDLE_INVALID'
          ? `${e.code}: ${e.details.reason}${e.details.file === undefined ? '' : ` (${e.details.file})`}`
          : `${e.code}: ${e.details.errors.map((x) => `${x.path} ${x.message}`).join('; ')}`,
    }
  })
}

function graphOf(valid: readonly ValidatedBundle[], baselines: readonly string[]) {
  return buildGraph({
    migrations: valid.map((v) => ({ id: v.manifest.id, dependsOn: v.manifest.dependsOn })),
    baselines,
  })
}

const baselinesOf = (project: LocalProject) =>
  project.config.legacy === undefined ? [] : [project.config.legacy.baseline]

/** The highest number at the start of a legacy file name (`0641_name.sql`), if there is one. */
async function highestLegacyNumber(project: LocalProject): Promise<number | undefined> {
  if (project.config.legacy === undefined) return undefined
  const names = await readdir(join(project.root, project.config.legacy.directory)).catch(() => {
    throw new CliError(
      'file_refused',
      `${project.config.legacy?.directory} cannot be read: give the highest number with --after.`,
    )
  })
  const numbers = names.flatMap((n) => {
    const digits = /^([0-9]{1,7})(?![0-9]).*\.sql$/.exec(n)?.[1]
    return digits === undefined ? [] : [Number(digits)]
  })
  return numbers.length === 0 ? undefined : Math.max(...numbers)
}

/** A scratch environment: its slug is `scratch` or has `scratch` as a whole word (`scratch-eu`, `import-scratch`). */
const SCRATCH_ENVIRONMENT = /(^|-)scratch(-|$)/

/** The local bundle a selector names: its directory, a path to it or its migration id (TC-041). */
function bundleNamed(directories: readonly string[], selector: string): string {
  const base = basename(selector.replace(/\/+$/, ''))
  const found = directories.find((d) => d === base || d.split('_')[0] === selector)
  if (found === undefined) throw new UsageError(`No local bundle matches ${selector}.`)
  return found
}

function findingRow(f: LintFinding): string[] {
  const where = [f.file, f.line === null ? null : `line ${f.line}`]
    .filter((x) => x !== null)
    .join(' ')
  return [f.level, f.blocking ? 'yes' : '-', f.rule, dash(f.migrationId), where || '-', f.message]
}

const local = (spec: Omit<CommandSpec, 'locality' | 'effect' | 'group'>): CommandSpec => ({
  ...spec,
  group: 'migration',
  locality: 'local',
  effect: 'local',
})

const localCommands: readonly CommandSpec[] = [
  local({
    path: ['migration', 'new'],
    summary:
      'Create a new bundle directory (<ULID>_<name>) with migration.yaml, up.sql and verify.sql.',
    description:
      'Depends on the current heads of the stream unless --depends-on names others. Nothing existing is changed; the ULID is the identity, never the order.',
    args: [
      {
        name: 'name',
        description: 'Lowercase words joined by dashes, e.g. add-leads-index.',
        required: true,
      },
    ],
    flags: [
      {
        name: 'depends-on',
        type: 'list',
        placeholder: 'ids',
        description: 'Migration ids (or baseline refs) it depends on.',
      },
      {
        name: 'nontransactional',
        type: 'boolean',
        description: 'For statements that cannot run in a transaction (CREATE INDEX CONCURRENTLY).',
      },
      {
        name: 'root',
        type: 'string',
        placeholder: 'dir',
        description: 'Which bundle root (default the first).',
      },
      {
        name: 'id',
        type: 'string',
        placeholder: 'ulid',
        description: 'The migration id that came with a reserved number (default a new one).',
      },
    ],
    output: 'NewBundle',
    examples: [
      'exponetdb migration new add-leads-index',
      'exponetdb migration new leads-idx --nontransactional',
    ],
    async run(ctx, input) {
      const name = arg(input, 'name')
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) {
        throw new UsageError(
          'The name is lowercase letters and digits joined by dashes (at most 64).',
        )
      }
      const project = await currentProject(workdir(ctx))
      const roots = bundleRoots(project)
      const wanted = flag(input, 'root')
      const root =
        wanted === undefined ? roots[0] : roots.find((r) => relative(project.root, r) === wanted)
      if (root === undefined) throw new UsageError(`${wanted} is not a bundle root of the project.`)
      let dependsOn = input.flags['depends-on'] as string[] | undefined
      if (dependsOn === undefined) {
        const valid = validateAll(await readBundles(project)).flatMap((v) =>
          v.validated === undefined ? [] : [v.validated],
        )
        const graph = graphOf(valid, baselinesOf(project))
        dependsOn = graph.ok ? [...graph.value.heads()] : []
      }
      const id = flag(input, 'id') ?? newUlid(ctx.io.now())
      if (!isCanonicalUlid(id)) throw new UsageError(`${id} is not a migration id.`)
      if ((await readBundles(project)).some((b) => b.directory.startsWith(`${id}_`))) {
        throw new UsageError(`A local bundle has the id ${id} already.`)
      }
      const directory = `${id}_${name}`
      const path = join(root, directory)
      await mkdir(path, { recursive: false, mode: 0o755 }).catch(() => {
        throw new CliError('file_refused', `${path} cannot be created (it may exist).`)
      })
      const transactional = input.flags['nontransactional'] !== true
      const manifest = [
        'schema: exponetdb.migration/v1',
        `id: ${id}`,
        `name: ${name}`,
        'description: |',
        '  What this migration changes and why.',
        ...(dependsOn.length === 0
          ? ['dependsOn: []']
          : ['dependsOn:', ...dependsOn.map((d) => `  - ${d}`)]),
        'execution:',
        `  transactional: ${transactional}`,
        'compatibility:',
        '  declared: additive',
        'verification:',
        '  expectations: auto',
        '  runtimeChecks: verify.sql',
        '',
      ].join('\n')
      await writeFile(join(path, 'migration.yaml'), manifest, { flag: 'wx' })
      await writeFile(
        join(path, 'up.sql'),
        '-- The change. One statement per line ends with a semicolon.\n',
        { flag: 'wx' },
      )
      await writeFile(
        join(path, 'verify.sql'),
        '-- check: describe what must hold after the change\nSELECT true AS ok;\n',
        { flag: 'wx' },
      )
      return result({
        command: 'migration new',
        data: { migrationId: id, directory, path, dependsOn, transactional },
        blocks: [
          {
            kind: 'fields',
            rows: [
              ['Migration', id],
              ['Directory', path],
              ['Depends on', dependsOn.join(', ') || '-'],
              ['Mode', transactional ? 'transactional' : 'nontransactional'],
            ],
          },
        ],
        next: ['exponetdb migration lint'],
      })
    },
  }),
  local({
    path: ['migration', 'lint'],
    summary:
      'Lint the local bundles with the PostgreSQL parser (offline facts; exit 1 on a blocking finding).',
    description:
      'Without arguments every bundle is linted. Name bundles (directory, path or migration id) or use --since to count findings and the exit code for those only; the others are listed as skipped and still take part in the dependency graph. An applied bundle cannot change, so lint the new ones.',
    args: [
      {
        name: 'bundle',
        description: 'Bundles to lint: directory name, path or migration id (default all).',
        variadic: true,
      },
    ],
    flags: [
      {
        name: 'since',
        type: 'string',
        placeholder: 'id',
        description: 'Lint this bundle and every bundle that depends on it.',
      },
      {
        name: 'postgres',
        type: 'enum',
        values: ['16', '17', '18'],
        description: 'The grammar (default 17).',
        default: '17',
      },
      {
        name: 'tier',
        type: 'enum',
        values: ['prod', 'nonprod'],
        description: 'Lint as for this tier (default prod, the strictest).',
        default: 'prod',
      },
    ],
    output: 'LintReport',
    examples: [
      'exponetdb migration lint',
      'exponetdb migration lint 01JB2Z6G8M4Q7R9T1V3W5X0002_add-index',
      'exponetdb migration lint --since 01JB2Z6G8M4Q7R9T1V3W5X0002',
    ],
    async run(ctx, input) {
      const project = await currentProject(workdir(ctx))
      const bundles = await readBundles(project)
      const major = Number(input.flags['postgres'] ?? 17) as 16 | 17 | 18
      await loadGrammar(major)
      const report = lintBundles(
        bundles.map((b) => b.input),
        {
          major,
          project: project.config,
          tier: String(input.flags['tier'] ?? 'prod') as Tier,
          baselines: baselinesOf(project),
        },
      )
      const directories = bundles.map((b) => b.directory)
      const named = (input.args['bundle'] as readonly string[] | undefined) ?? []
      const since = flag(input, 'since')
      const selected = new Set(named.map((n) => bundleNamed(directories, n)))
      if (since !== undefined) {
        // The bundle and, through dependsOn, everything built on it.
        const root = bundleNamed(directories, since)
        const ids = new Set(
          report.bundles.filter((b) => b.directory === root).flatMap((b) => b.migrationId ?? []),
        )
        selected.add(root)
        for (let grew = true; grew; ) {
          grew = false
          for (const b of report.bundles) {
            if (selected.has(b.directory) || !b.dependsOn.some((d) => ids.has(d))) continue
            selected.add(b.directory)
            if (b.migrationId !== null) ids.add(b.migrationId)
            grew = true
          }
        }
      }
      const scoped = selected.size > 0
      const inScope = report.bundles.filter((b) => !scoped || selected.has(b.directory))
      const scopeIds = new Set(inScope.flatMap((b) => b.migrationId ?? []))
      const skipped = report.bundles.filter((b) => !inScope.includes(b)).map((b) => b.directory)
      const graphFindings = report.findings.filter(
        (f) => !scoped || f.migrationId === null || scopeIds.has(f.migrationId),
      )
      const findings = [...graphFindings, ...inScope.flatMap((b) => b.findings)]
      const blocking = findings.filter((f) => f.blocking)
      return result({
        command: 'migration lint',
        status: blocking.length === 0 ? 'ok' : 'failed',
        exitCode: blocking.length === 0 ? EXIT.ok : EXIT.failure,
        data: {
          major: report.major,
          tier: report.tier,
          facts: report.facts,
          bundles: report.bundles.map((b) => ({
            directory: b.directory,
            migrationId: b.migrationId,
            valid: b.valid,
            checksum: b.checksum,
            findings: b.findings,
          })),
          skipped,
          graph: report.graph,
          findings: graphFindings,
        },
        ...(blocking.length === 0
          ? {}
          : {
              error: {
                code: 'MIGRATION_LINT_BLOCKED',
                message: `${blocking.length} blocking finding${blocking.length === 1 ? '' : 's'}.`,
              },
            }),
        blocks: [
          {
            kind: 'text',
            tone: 'muted',
            lines: [
              `${inScope.length} bundles · PostgreSQL ${report.major} grammar · ${report.tier} rules · offline facts`,
              ...(skipped.length === 0
                ? []
                : [`${skipped.length} not selected, skipped: ${skipped.join(', ')}`]),
            ],
          },
          {
            kind: 'table',
            columns: [
              { title: 'LEVEL' },
              { title: 'BLOCKS' },
              { title: 'RULE' },
              { title: 'MIGRATION' },
              { title: 'WHERE' },
              { title: 'MESSAGE', flexible: true },
            ],
            rows: findings.map(findingRow),
            empty: 'No findings.',
          },
          {
            kind: 'status',
            word: blocking.length === 0 ? 'OK' : 'BLOCKED',
            tone: blocking.length === 0 ? 'ok' : 'error',
            text: `${findings.length} findings, ${blocking.length} blocking`,
          },
        ],
      })
    },
  }),
  local({
    path: ['migration', 'checksum'],
    summary:
      'The apply checksum and digests of each local bundle (sha256:c1:…), as the server computes them.',
    output: 'ChecksumList',
    async run(ctx) {
      const project = await currentProject(workdir(ctx))
      const all = validateAll(await readBundles(project))
      const items = all.map((v) =>
        v.validated === undefined
          ? { directory: v.bundle.directory, valid: false, error: v.error }
          : {
              directory: v.bundle.directory,
              valid: true,
              migrationId: v.validated.manifest.id,
              checksum: v.validated.digests.checksum,
              verifyDigest: v.validated.digests.verifyDigest,
              rollbackDigest: v.validated.digests.rollbackDigest,
              bundleDigest: v.validated.digests.bundleDigest,
            },
      )
      const invalid = items.filter((i) => !i.valid).length
      return result({
        command: 'migration checksum',
        status: invalid === 0 ? 'ok' : 'failed',
        exitCode: invalid === 0 ? EXIT.ok : EXIT.failure,
        items,
        ...(invalid === 0
          ? {}
          : {
              error: {
                code: 'MIGRATION_BUNDLE_INVALID',
                message: `${invalid} bundle${invalid === 1 ? ' is' : 's are'} not valid.`,
              },
            }),
        blocks: [
          {
            kind: 'table',
            columns: [{ title: 'BUNDLE', flexible: true }, { title: 'APPLY CHECKSUM' }],
            rows: items.map((i) => [
              i.directory,
              'checksum' in i ? String(i.checksum) : `invalid: ${i.error}`,
            ]),
            empty: 'No bundles.',
          },
        ],
      })
    },
  }),
  local({
    path: ['migration', 'graph'],
    summary: 'The dependency graph of the local stream: order, heads and errors (no server).',
    output: 'MigrationGraph',
    async run(ctx) {
      const project = await currentProject(workdir(ctx))
      const all = validateAll(await readBundles(project))
      const valid = all.flatMap((v) => (v.validated === undefined ? [] : [v.validated]))
      const graph = graphOf(valid, baselinesOf(project))
      const names = new Map<string, string>(valid.map((v) => [v.manifest.id, v.manifest.name]))
      if (!graph.ok) {
        return result({
          command: 'migration graph',
          status: 'failed',
          exitCode: EXIT.failure,
          data: { valid: false, error: graph.error },
          error: {
            code: 'MIGRATION_DEPENDENCY_CYCLE',
            message: `The graph is not valid: ${JSON.stringify(graph.error)}`,
          },
        })
      }
      const order = [...graph.value.order()]
      const heads = [...graph.value.heads()]
      return result({
        command: 'migration graph',
        data: {
          valid: true,
          order,
          heads,
          invalidBundles: all.filter((v) => v.error !== undefined).map((v) => v.bundle.directory),
        },
        blocks: [
          {
            kind: 'table',
            columns: [
              { title: '#', align: 'right' },
              { title: 'MIGRATION' },
              { title: 'NAME', flexible: true },
              { title: 'HEAD' },
            ],
            rows: order.map((id, i) => [
              String(i + 1),
              id,
              names.get(id) ?? '(baseline)',
              heads.includes(id) ? 'yes' : '',
            ]),
            empty: 'No migrations.',
          },
        ],
      })
    },
  }),
]

// ----- remote -----

function statusBlocks(s: MigrationStatus, now: number): Block[] {
  return [
    {
      kind: 'fields',
      rows: [
        ['Target', s.targetId],
        [
          'Ledger',
          `${s.applied.length} applied · ${s.pending.length} pending (${s.source}, ${ago(s.observedAt, now)})`,
        ],
        ['Baseline', s.baselineId],
        [
          'Mirror',
          s.mirror.inSync ? 'in sync' : `out of sync (checked ${ago(s.mirror.checkedAt, now)})`,
        ],
        ...((s.incompleteNontransactional ?? []).length > 0
          ? [['Incomplete', (s.incompleteNontransactional ?? []).join(', ')] as [string, string]]
          : []),
      ],
    },
    {
      kind: 'table',
      columns: [
        { title: 'MIGRATION' },
        { title: 'NAME', flexible: true },
        { title: 'STATE' },
        { title: 'VERIFIED' },
        { title: 'ORIGIN' },
        { title: 'APPLIED' },
      ],
      rows: [
        ...s.applied.map((e) => [
          e.migrationId,
          e.name,
          e.reverted ? 'reverted' : 'applied',
          verificationCell(e.verification),
          e.origin,
          ago(e.appliedAt, now),
        ]),
        ...s.pending.map((p) => [
          p.migrationId,
          p.name,
          p.givenUp === undefined ? 'pending' : `given up ${ago(p.givenUp.at, now)}`,
          '-',
          '-',
          '-',
        ]),
      ],
      empty: 'No migrations recorded or pending.',
    },
  ]
}

/** The local bundles to submit: the named ids, or every local bundle (the server plans the pending ones). */
async function submissions(ctx: RunContext, ids: readonly string[]) {
  const project = await currentProject(workdir(ctx))
  const bundles = await readBundles(project)
  const chosen =
    ids.length === 0
      ? bundles
      : bundles.filter((b) => ids.some((id) => b.directory.startsWith(`${id}_`)))
  if (ids.length > 0 && chosen.length !== ids.length) {
    throw new UsageError(`Not every named migration is a local bundle: ${ids.join(', ')}.`)
  }
  const missing = chosen.filter((b) => b.submission === undefined)
  if (missing.length > 0) {
    throw new CliError(
      'MIGRATION_BUNDLE_INVALID',
      `Not valid UTF-8 or missing files: ${missing.map((b) => b.directory).join(', ')}.`,
    )
  }
  return {
    project,
    bundles: chosen.flatMap((b) => (b.submission === undefined ? [] : [b.submission])),
  }
}

async function planMigrations(
  ctx: RunContext,
  input: CommandInput,
): Promise<{ plan: PlanView; command: string }> {
  const remote = await ctx.remote()
  const body = await planBody(ctx, input)
  return { plan: await sendPlan(remote, String(input.flags['target']), body), command: '' }
}

async function sendPlan(remote: Remote, target: string, body: unknown): Promise<PlanView> {
  return must(await remote.sdk.call('planMigrations', { params: { target }, body: body as never }))
}

/** The checked request of a migration plan: the named or all local bundles, or stored ones. */
async function planBody(ctx: RunContext, input: CommandInput): Promise<unknown> {
  const ids = (input.args['migration'] as readonly string[] | undefined) ?? []
  const fromServer = input.flags['stored'] === true
  let body: Record<string, unknown>
  if (fromServer) {
    if (ids.length === 0) throw new UsageError('--stored needs the migration ids to plan.')
    body = { migrationIds: ids }
  } else {
    const { project, bundles } = await submissions(ctx, ids)
    body = {
      bundles,
      // Every local bundle is the project's source: the server reports an applied one it lacks (E18).
      ...(ids.length === 0 ? { sourceComplete: true } : {}),
      ...(project.config.defaults === undefined ? {} : { defaults: project.config.defaults }),
      ...(project.config.lint === undefined ? {} : { lint: project.config.lint }),
      ...(project.config.invariants === undefined ? {} : { invariants: project.config.invariants }),
      lintProfile: project.config.lintProfile,
    }
  }
  const grant = flag(input, 'break-glass')
  if (grant !== undefined) body['breakGlassGrantId'] = grant
  const fixes = flag(input, 'forward-fix-for')
  if (fixes !== undefined) {
    body['forwardFixFor'] = fixes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  }
  return checkedBody('planMigrations', body)
}

/**
 * `migration apply --then`: once this run applied AND verified the migrations on the first target,
 * or it already has them (verified or not, which the evidence rule of production judges), the same
 * request is planned on a second one, and that plan is shown. It saves the steps between the
 * two, never a check, and applies nothing there, also with `--yes`: that is `plan apply`, by
 * someone who has the plan in front of them.
 */
async function applyThen(
  ctx: RunContext,
  input: CommandInput,
  then: string,
): Promise<CommandResult> {
  const command = 'migration apply'
  const first = String(input.flags['target'])
  // Refused before anything is applied, not once the first target has changed.
  if (!/^(tgt_[0-9A-Z]{26}|[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*){2})$/.test(then)) {
    throw new UsageError('--then names a target: <product>/<project>/<environment> or its tgt_ id.')
  }
  if (then === first) throw new UsageError('--then names the same target as --target.')
  if (!waits(input.flags)) {
    throw new UsageError('--then needs the outcome on the first target; leave out --no-wait.')
  }
  for (const name of ['break-glass', 'forward-fix-for', 'step-up']) {
    if (input.flags[name] !== undefined) {
      throw new UsageError(`--${name} belongs to one plan; apply the two targets one by one.`)
    }
  }
  const remote = await ctx.remote()
  // One request for both: a file changed meanwhile changes neither plan.
  const body = await planBody(ctx, input)
  const plan = await unlessApplied(sendPlan(remote, first, body))
  let before: string | undefined
  if (plan !== undefined) {
    if (plan.decision === 'deny') return planResult(command, remote, plan)
    if (ctx.io.signal.aborted) return stopped(command)
    const done = await applyPlan(ctx, remote, command, plan, input.flags)
    if (done.status !== 'ok') return done
    before = done.operationId
    ctx.hint(`Applied and verified on ${first} (${before}). Planning ${then} next.`)
  } else {
    ctx.hint(
      `${first} already has these migrations (whether they were verified is not checked here). Planning ${then} next.`,
    )
  }
  if (ctx.io.signal.aborted) return stopped(command, before)
  const earlier = before === undefined ? {} : { operationId: before }
  try {
    const next = await unlessApplied(sendPlan(remote, then, body))
    if (next !== undefined) return { ...planResult(command, remote, next), ...earlier }
    const done = `${then} already has these migrations.`
    return result({ command, ...earlier, blocks: [{ kind: 'text', lines: [done] }] })
  } catch (error) {
    // The first target's outcome stays in the answer.
    if (!(error instanceof RemoteFailure) || before === undefined) throw error
    return { ...apiFailure(command, error.error, remote.server), ...earlier }
  }
}

/** The plan, or undefined when the target already has every migration of the request. */
async function unlessApplied(plan: Promise<PlanView>): Promise<PlanView | undefined> {
  try {
    return await plan
  } catch (error) {
    if (error instanceof RemoteFailure && error.error.code === 'MIGRATION_ALREADY_APPLIED') {
      return undefined
    }
    throw error
  }
}

/** Ctrl-C between two requests. */
const stopped = (command: string, operationId?: string): CommandResult =>
  result({
    command,
    status: 'error',
    exitCode: EXIT.interrupted,
    ...(operationId === undefined ? {} : { operationId }),
    error: {
      code: 'interrupted',
      message:
        operationId === undefined
          ? 'Stopped; nothing was applied.'
          : 'Applied and verified on the first target; stopped before the second was planned.',
    },
  })

const PLAN_FLAGS: readonly FlagSpec[] = [
  TARGET_REQUIRED,
  {
    name: 'stored',
    type: 'boolean',
    description: 'Plan bundles already ingested on the server (by id) instead of the local ones.',
  },
  {
    name: 'break-glass',
    type: 'string',
    placeholder: 'bgl_…',
    description: 'Plan under an active break-glass grant of yours.',
  },
  {
    name: 'forward-fix-for',
    type: 'string',
    placeholder: '<migration…>',
    description:
      'The plan repairs these applied migrations whose verification failed (comma separated; a planned migration must name each in dependsOn).',
  },
]

/** The import hints a `--hints` file may carry (the request contract checks their shapes). */
const HINT_FIELDS = ['aliases', 'notApplicable', 'role', 'searchPath', 'ledgers'] as const

/**
 * `--baseline` and the project file's `legacy.baseline` name the baseline as
 * `baseline:<slug>` (the dependency ref of the migration format) or as the
 * bare slug; the REST request takes the slug. Anything else is left for the
 * contract check to refuse.
 */
export function baselineSlug(value: string): string {
  return value.startsWith('baseline:') ? value.slice('baseline:'.length) : value
}

/**
 * The hints of a legacy import from a JSON or YAML file (data only, at most
 * 256 KiB): an object with only the fields of {@link HINT_FIELDS}. A field
 * given both in the file and as a flag is refused, never silently merged.
 */
export async function importHints(
  ctx: RunContext,
  path: string,
  flags: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const value = await bodyFromFile(ctx, path)
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new UsageError(`The hints file ${path} must hold one object.`)
  const hints = value as Record<string, unknown>
  const unknown = Object.keys(hints).filter((k) => !(HINT_FIELDS as readonly string[]).includes(k))
  if (unknown.length > 0)
    throw new UsageError(
      `The hints file ${path} has fields the import does not know: ${unknown.slice(0, 5).join(', ')} (allowed: ${HINT_FIELDS.join(', ')}).`,
    )
  const twice = (
    [
      ['ledgers', 'ledger'],
      ['notApplicable', 'not-applicable'],
    ] as const
  ).filter(([field, name]) => field in hints && flags[name] !== undefined)
  if (twice.length > 0)
    throw new UsageError(
      `Give ${twice.map(([field, name]) => `${field} (--${name})`).join(' and ')} either in the hints file or as a flag, not both.`,
    )
  return hints
}

function reportBlocks(r: ImportReport): Block[] {
  return [
    {
      kind: 'fields',
      rows: [
        ['Report', r.id],
        ['Target', r.targetId],
        ['State', r.state],
        ['Baseline', r.baselineId],
        ['Unresolved', String(r.unresolved)],
        ['Fingerprint', r.fingerprint],
        ['Replay', r.replayFingerprint ?? null],
        ...(r.incompleteReason === undefined || r.incompleteReason === null
          ? []
          : [['Incomplete', r.incompleteReason] as [string, string]]),
      ],
    },
    {
      kind: 'table',
      columns: [
        { title: 'ITEM' },
        { title: 'LEGACY' },
        { title: 'NAME', flexible: true },
        { title: 'STATE' },
        { title: 'FAILING', align: 'right' },
        { title: 'DECISION' },
      ],
      rows: r.items.map((i) => [
        i.itemId,
        i.legacyId,
        i.name,
        i.state,
        i.failing === undefined || i.failing === null ? '-' : String(i.failing.total),
        i.decision?.state ?? '-',
      ]),
      empty: 'No items.',
    },
  ]
}

/** Decisions that accept a file as applied (it becomes a ledger row of the baseline). */
const ACCEPTING = new Set(['recorded_present', 'unrecorded_present'])

/**
 * What a decision on one item means for the baseline's verification
 * (Part A follow-up 3, F1): accepting a file whose expectations did not
 * hold excuses exactly those, and says so before anyone is surprised.
 */
/**
 * A ledger row's verification as one cell: an imported row's comes from its
 * baseline's run ("passed via baseline:<slug>"), a superseded file's says it
 * is not checked (follow-up 4 addendum).
 */
function verificationCell(v: MigrationStatus['applied'][number]['verification']): string {
  if (v.superseded === true) return `superseded, not checked (${v.via ?? 'baseline'})`
  if (v.via === undefined) return v.status
  return `${v.status} via ${v.via}${v.excused === undefined ? '' : `, ${v.excused} excused`}`
}

function decisionBlocks(r: ImportReport, itemId: string): Block[] {
  const item = r.items.find((i) => i.itemId === itemId)
  const state = item?.decision?.state
  if (item === undefined || state === undefined) return []
  if (state === 'superseded') {
    return [
      {
        kind: 'text',
        lines: [
          `Item ${itemId} is recorded as superseded: the baseline's verification does not check its expectations.`,
        ],
        tone: 'muted',
      },
    ]
  }
  const failing = item.failing
  if (!ACCEPTING.has(state) || failing === undefined || failing === null) return []
  if (failing.total === 0) {
    return [
      {
        kind: 'text',
        lines: [
          `Accepting item ${itemId} as applied excuses nothing: every expectation it states must hold at the baseline's verification.`,
        ],
        tone: 'muted',
      },
    ]
  }
  return [
    {
      kind: 'text',
      lines: [
        `Accepting item ${itemId} as applied excuses its ${failing.total} failing expectation${failing.total === 1 ? '' : 's'} at the baseline's verification, as they fail now; any other failure still fails it.`,
      ],
      tone: 'warn',
    },
    {
      kind: 'table',
      columns: [
        { title: 'STATEMENT', align: 'right' },
        { title: 'EXPECTED', flexible: true },
        { title: 'DIFFERS' },
      ],
      rows: failing.items.map((f) => [
        f.statement === null ? '-' : String(f.statement),
        f.object,
        f.failed.join(', '),
      ]),
    },
    ...(failing.items.some((f) => f.failed.includes('unreadable'))
      ? [
          {
            kind: 'text' as const,
            lines: [
              'Some of these checks could not be read on the imported target, so nobody saw what they would find; the acceptance excuses that too. To check them, give the observer the reads it lacks and analyze again.',
            ],
            tone: 'warn' as const,
          },
        ]
      : []),
  ]
}

const remoteCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['migration', 'status'],
    summary: 'The target’s ledger, read live: applied (with verification) and pending migrations.',
    aliases: [['migration', 'list']],
    group: 'migration',
    flags: [TARGET_REQUIRED],
    action: 'migration.status.get',
    scopes: READ,
    output: 'MigrationStatus',
    title: 'migrations',
    operation: 'getTargetMigrations',
    params: (i) => ({ target: String(i.flags['target']) }),
    view: statusBlocks,
    next: (s) => (s.pending.length > 0 ? [`exponetdb migration plan --target ${s.targetId}`] : []),
  }),
  showCommand({
    path: ['migration', 'show'],
    summary: 'One migration on a target: state, events, verification runs.',
    group: 'migration',
    args: [
      {
        name: 'migration',
        description: 'The migration id (ULID), or a legacy import baseline (baseline:<slug>).',
        required: true,
      },
    ],
    flags: [TARGET_REQUIRED],
    action: 'migration.get',
    scopes: READ,
    output: 'MigrationDetail',
    title: 'migration',
    operation: 'getTargetMigration',
    params: (i) => ({ target: String(i.flags['target']), migrationId: arg(i, 'migration') }),
    view: (d, now) => [
      {
        kind: 'fields',
        rows: [
          ['Migration', d.migrationId],
          ['State', d.state],
          ['Checksum', d.checksum],
          ['Applied', d.appliedAt],
          ['Operation', d.operationId],
          ['Plan', d.planId],
          ['Read', `${d.source}, ${ago(d.observedAt, now)}`],
        ],
      },
      {
        kind: 'table',
        columns: [
          { title: 'EVENT' },
          { title: 'AT' },
          { title: 'STATEMENT', align: 'right' },
          { title: 'SQLSTATE' },
        ],
        rows: d.events.map((e) => [
          e.event,
          e.at,
          e.statementIndex === null ? '-' : String(e.statementIndex),
          dash(e.sqlstate),
        ]),
        empty: 'No events.',
      },
      {
        kind: 'table',
        columns: [
          { title: 'VERIFICATION' },
          { title: 'STATUS' },
          { title: 'STRUCTURAL' },
          { title: 'RUNTIME' },
          { title: 'FINISHED' },
        ],
        rows: d.verifications.map((v) => [
          v.verificationId,
          v.status,
          v.structural.status,
          v.runtime.status,
          v.finishedAt,
        ]),
        empty: 'Not verified.',
      },
      // What the newest run found failing (follow-up 3, F2).
      ...verificationFailureBlocks(d.verifications.slice(-1)),
    ],
  }),
  showCommand({
    path: ['migration', 'evidence'],
    summary:
      'The verification evidence of a migration on a target (what production promotion binds).',
    group: 'migration',
    args: [{ name: 'migration', description: 'The migration id.', required: true }],
    flags: [TARGET_REQUIRED],
    action: 'migration.get',
    scopes: READ,
    output: 'MigrationDetail',
    title: 'evidence',
    operation: 'getTargetMigration',
    params: (i) => ({ target: String(i.flags['target']), migrationId: arg(i, 'migration') }),
    view: (d) => [
      {
        kind: 'table',
        columns: [
          { title: 'RUN' },
          { title: 'STATUS' },
          { title: 'VERIFY DIGEST', flexible: true },
          { title: 'FINGERPRINT', flexible: true },
          { title: 'FIRST FAILURE', flexible: true },
        ],
        rows: d.verifications.map((v) => [
          v.verificationId,
          v.status,
          dash(v.verifyDigest),
          v.fingerprint,
          v.structural.firstFailure?.name ?? v.runtime.firstFailure?.name ?? '-',
        ]),
        empty:
          'No verification run: production promotion needs one that passed with the same checksum.',
      },
    ],
  }),
  {
    path: ['migration', 'plan'],
    summary:
      'Plan migrations for a target from the local bundles (or stored ones): analysis, policy, evidence.',
    description:
      'Submits the exact bytes of the local bundles; the server ingests them, analyzes them against the live target and decides. Nothing runs until plan apply. Without migration ids every local bundle is the project source: a migration applied on the target that the source lacks opens the finding applied_not_in_source there (cleared when it is back).',
    group: 'migration',
    args: [
      {
        name: 'migration',
        description: 'Migration ids to plan (default: what is pending).',
        variadic: true,
      },
    ],
    flags: PLAN_FLAGS,
    locality: 'remote',
    effect: 'plan',
    action: 'migration.plan',
    scopes: PLAN,
    output: 'PlanView',
    examples: [
      'exponetdb migration plan --target demo/platform/staging',
      'exponetdb migration plan 01HV… --target demo/platform/production',
    ],
    async run(ctx, input) {
      const { plan } = await planMigrations(ctx, input)
      return planResult('migration plan', await ctx.remote(), plan)
    },
  },
  {
    path: ['migration', 'ingest'],
    summary:
      'Store the local bundles on the server without planning (a corrected verify.sql becomes a new revision).',
    description:
      'Submits the exact bytes of the named local bundles (default: every local bundle) and stores them as bundle revisions, without a target, a plan or an apply; nothing runs on any database. The usual use is a verify.sql corrected after the migration was applied: its apply checksum is unchanged, so the server stores it as a new revision (verify_revision), and `migration verify <id> --revision <n> --target <target>` then runs it. `migration plan` cannot do this for a migration that is already applied on its target: it refuses with MIGRATION_ALREADY_APPLIED and stores nothing. Executable changes to up.sql or the manifest of an applied migration are refused with MIGRATION_CHECKSUM_MISMATCH, as in a plan. A stored revision is permanent and audited; submitting the same bytes again changes nothing (unchanged). Per identity a daily byte quota applies, so name the ids you mean.',
    group: 'migration',
    args: [
      {
        name: 'migration',
        description: 'Migration ids to store (default: every local bundle).',
        variadic: true,
      },
    ],
    flags: [],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.bundle.ingest',
    scopes: PLAN,
    output: 'MigrationBundleIngestResult',
    examples: [
      'exponetdb migration ingest 01HV…',
      'exponetdb migration verify 01HV… --revision 2 --target demo/platform/staging',
    ],
    async run(ctx, input) {
      const ids = (input.args['migration'] as readonly string[] | undefined) ?? []
      const { project, bundles } = await submissions(ctx, ids)
      if (bundles.length === 0) {
        throw new UsageError('There is no local bundle to store.')
      }
      const remote = await ctx.remote()
      const projectId = await projectRef(remote, project.config.project)
      const checked = checkedBody('ingestBundles', {
        bundles,
        ...(project.config.defaults === undefined ? {} : { defaults: project.config.defaults }),
      })
      const stored = must(
        await remote.sdk.call('ingestBundles', {
          params: { projectId },
          body: checked as never,
        }),
      )
      return result({
        command: 'migration ingest',
        data: stored,
        blocks: [
          {
            kind: 'table',
            columns: [
              { title: 'MIGRATION' },
              { title: 'NAME', flexible: true },
              { title: 'REVISION', align: 'right' },
              { title: 'STATUS' },
              { title: 'APPLY CHECKSUM', flexible: true },
            ],
            rows: stored.items.map((i) => [
              i.migrationId,
              i.name,
              String(i.revision),
              i.status,
              i.checksum,
            ]),
            empty: 'Nothing stored.',
          },
        ],
        next: stored.items
          .filter((i) => i.status === 'verify_revision')
          .map(
            (i) =>
              `exponetdb migration verify ${i.migrationId} --revision ${i.revision} --target <target>`,
          ),
      })
    },
  },
  {
    path: ['migration', 'number', 'reserve'],
    summary: "Reserve the next number of the project's migrations and the migration id for it.",
    description:
      'For a project that counts its migrations (0641_name.sql): ExponetDB gives each number out once, also when several people and agents ask at the same time. Creates nothing on disk and changes no database; `migration new <name> --id <id>` then makes the bundle. In a project with legacy files, --after defaults to the highest number at the start of their names. After a lost answer, `migration number list --open` shows the number under its name.',
    group: 'migration',
    args: [
      {
        name: 'name',
        description: 'The name of the migration, e.g. add-leads-index.',
        required: true,
      },
    ],
    flags: [
      {
        name: 'after',
        type: 'number',
        placeholder: 'n',
        description: 'The highest number in use outside ExponetDB (0 when there is none).',
      },
      {
        name: 'note',
        type: 'string',
        placeholder: 'text',
        description: 'A note others see, e.g. the branch (at most 200 characters).',
      },
      {
        name: 'id',
        type: 'string',
        placeholder: 'ulid',
        description: 'The id of a bundle that exists already; the same id gets the same number.',
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.number.reserve',
    scopes: PLAN,
    output: 'MigrationNumberReserveResult',
    examples: [
      'exponetdb migration number reserve add-leads-index --note feat/leads',
      'exponetdb migration number reserve add-leads-index --after 640',
    ],
    async run(ctx, input) {
      const project = await currentProject(workdir(ctx))
      const after = input.flags['after'] ?? (await highestLegacyNumber(project))
      const note = flag(input, 'note')
      const body = checkedBody('reserveMigrationNumber', {
        name: arg(input, 'name'),
        // Always sent: a repeated request then gets the same number.
        migrationId: flag(input, 'id') ?? newUlid(ctx.io.now()),
        ...(after === undefined ? {} : { after }),
        ...(note === undefined ? {} : { note }),
      })
      const remote = await ctx.remote()
      const projectId = await projectRef(remote, project.config.project)
      const reserved = must(
        await remote.sdk.call('reserveMigrationNumber', {
          params: { projectId },
          body: body as never,
        }),
      )
      const { number, migrationId, name, state } = reserved.reservation
      return result({
        command: 'migration number reserve',
        data: reserved,
        blocks: [
          header('migration number', remote.context),
          {
            kind: 'fields',
            rows: [
              ['Number', String(number)],
              ['Migration', migrationId],
              ['Directory', reserved.directory],
              ['Status', reserved.status],
            ],
          },
          {
            kind: 'table',
            columns: [
              { title: 'OTHER OPEN' },
              { title: 'NAME', flexible: true },
              { title: 'SINCE' },
              { title: 'NOTE', flexible: true },
            ],
            rows: reserved.open.map((r) => [
              String(r.number),
              r.name,
              ago(r.reservedAt, ctx.io.now()),
              dash(r.note),
            ]),
            empty: 'No other number is open.',
          },
        ],
        next:
          state === 'reserved' && flag(input, 'id') === undefined
            ? [`exponetdb migration new ${name} --id ${migrationId}`]
            : [],
      })
    },
  },
  listCommand({
    path: ['migration', 'number', 'list'],
    summary: "The numbers of the project's migrations, highest first, with their gaps.",
    description:
      'reserved: no bundle yet (a gap once a later number has one that is not discarded); stored: ExponetDB has the bundle; discarded: its bundle will never be applied; released: given back. "n before" counts numbers below it that nobody reserved here.',
    group: 'migration',
    flags: [
      PROJECT_FLAG,
      { name: 'open', type: 'boolean', description: 'Only the numbers without a bundle.' },
    ],
    action: 'migration.bundle.get',
    scopes: READ,
    output: 'MigrationNumber',
    title: 'migration numbers',
    noun: 'number',
    operation: 'listMigrationNumbers',
    params: async (i, r) => ({ projectId: await projectRef(r, String(i.flags['project'])) }),
    query: (i) => (i.flags['open'] === true ? { open: 'true' } : {}),
    columns: [
      { title: 'NUMBER', align: 'right' },
      { title: 'NAME', flexible: true },
      { title: 'STATE' },
      { title: 'GAP' },
      { title: 'RESERVED' },
      { title: 'MIGRATION' },
      { title: 'NOTE', flexible: true },
    ],
    row: (n, now) => [
      String(n.number),
      n.name,
      n.state,
      [n.overtaken ? 'overtaken' : null, n.skippedBefore > 0 ? `${n.skippedBefore} before` : null]
        .filter((x) => x !== null)
        .join(', ') || '-',
      ago(n.reservedAt, now),
      n.migrationId,
      dash(n.note),
    ],
    empty: 'No number was reserved.',
  }),
  {
    path: ['migration', 'number', 'release'],
    summary: 'Give back a reserved number nobody needs; it is not given out again.',
    group: 'migration',
    args: [{ name: 'number', description: 'The number, e.g. 641.', required: true }],
    flags: [PROJECT_FLAG],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.number.reserve',
    scopes: PLAN,
    output: 'MigrationNumberReleaseResult',
    examples: ['exponetdb migration number release 641 --project demo/platform'],
    async run(ctx, input) {
      const text = arg(input, 'number')
      if (!/^0*[1-9][0-9]{0,6}$/.test(text)) throw new UsageError(`${text} is not a number.`)
      const remote = await ctx.remote()
      const projectId = await projectRef(remote, String(input.flags['project']))
      const released = must(
        await remote.sdk.call('releaseMigrationNumber', {
          params: { projectId, number: Number(text) },
        }),
      )
      return result({
        command: 'migration number release',
        data: released,
        blocks: [
          {
            kind: 'fields',
            rows: [
              ['Number', String(released.reservation.number)],
              ['Name', released.reservation.name],
              ['Status', released.status],
            ],
          },
        ],
      })
    },
  },
  {
    path: ['migration', 'apply'],
    summary: 'Plan and apply migrations, then wait until applied and verified (exit 0 only then).',
    group: 'migration',
    args: [
      {
        name: 'migration',
        description: 'Migration ids (default: what is pending).',
        variadic: true,
      },
    ],
    flags: [
      ...PLAN_FLAGS,
      ...WAIT_FLAGS,
      {
        name: 'step-up',
        type: 'string',
        placeholder: 'stu_…',
        description: 'A step-up confirmed for the plan.',
      },
      {
        name: 'then',
        type: 'string',
        placeholder: 'target',
        description:
          'Once applied and verified on --target, or if it already has them, plan the same migrations here and show that plan. Nothing is applied here, also with --yes: that is plan apply.',
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.apply',
    scopes: ['migrations.plan', 'migrations.apply:nonprod'],
    output: 'Operation',
    examples: [
      'exponetdb migration apply --target demo/platform/staging',
      'exponetdb migration apply --target demo/platform/staging --then demo/platform/production',
    ],
    async run(ctx, input) {
      const then = flag(input, 'then')
      if (then !== undefined) return applyThen(ctx, input, then)
      const { plan } = await planMigrations(ctx, input)
      const remote = await ctx.remote()
      if (plan.decision === 'deny') return planResult('migration apply', remote, plan)
      return applyPlan(ctx, remote, 'migration apply', plan, input.flags)
    },
  },
  {
    path: ['migration', 'verify'],
    summary: 'Run a migration’s verification again on a target and wait for its result.',
    description:
      'With a baseline (baseline:<slug>), the verification of the legacy import it recorded runs again, with the review decisions that excused failing expectations; when it passes, its schema becomes the drift reference. The baseline operation keeps its outcome; the new run is in the target’s history (migration show baseline:<slug>).',
    group: 'migration',
    args: [
      {
        name: 'migration',
        description: 'The migration id, or a legacy import baseline (baseline:<slug>).',
        required: true,
      },
    ],
    flags: [
      TARGET_REQUIRED,
      {
        name: 'revision',
        type: 'number',
        description: 'The bundle revision whose verify.sql runs.',
      },
      ...WAIT_FLAGS,
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.verify',
    scopes: READ,
    output: 'Operation',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const op = must(
        await remote.sdk.call('verifyMigration', {
          params: { target: String(input.flags['target']), migrationId: arg(input, 'migration') },
          body:
            typeof input.flags['revision'] === 'number'
              ? { revision: input.flags['revision'] }
              : {},
        }),
      )
      if (!waits(input.flags)) return watchOperation(ctx, remote, 'migration verify', op, 0)
      return watchOperation(
        ctx,
        remote,
        'migration verify',
        op,
        Number(input.flags['timeout-wait'] ?? 900_000),
      )
    },
  },
  ...(['resume', 'rollback'] as const).map(
    (verb): CommandSpec => ({
      path: ['migration', verb],
      summary:
        verb === 'resume'
          ? 'Plan resuming a non-transactional migration that stopped part-way, or giving it up (an explicit new plan).'
          : 'Plan rolling back the latest migration with its down.sql (an explicit new plan; never automatic).',
      group: 'migration',
      args: [{ name: 'migration', description: 'The migration id.', required: true }],
      flags: [
        TARGET_REQUIRED,
        ...(verb === 'resume'
          ? [
              {
                name: 'cleanup',
                type: 'boolean',
                description: 'Drop the INVALID index the stopped statement left (by its OID).',
              } as FlagSpec,
              {
                name: 'give-up',
                type: 'boolean',
                description:
                  'Plan giving it up instead: it stays not applied, an INVALID index is dropped, what finished stays (not with --cleanup or --break-glass).',
              } as FlagSpec,
              {
                name: 'keep-index',
                type: 'boolean',
                description:
                  'With --give-up: leave the INVALID index; drop it with your next migration, until then verifications fail.',
              } as FlagSpec,
            ]
          : []),
        {
          name: 'break-glass',
          type: 'string',
          placeholder: 'bgl_…',
          description: 'Plan under an active break-glass grant of yours.',
        },
        { name: 'apply', type: 'boolean', description: 'Apply the plan at once and wait.' },
        ...PLAN_WAIT_FLAGS,
      ],
      locality: 'remote',
      effect: 'plan',
      action: verb === 'resume' ? 'migration.resume.plan' : 'migration.rollback.plan',
      scopes: PLAN,
      output: 'PlanView',
      async run(ctx, input) {
        const remote = await ctx.remote()
        const params = {
          target: String(input.flags['target']),
          migrationId: arg(input, 'migration'),
        }
        if (input.flags['keep-index'] === true && input.flags['give-up'] !== true)
          throw new UsageError('--keep-index needs --give-up.')
        const grant = flag(input, 'break-glass')
        const underGrant = grant === undefined ? {} : { breakGlassGrantId: grant }
        const plan =
          verb === 'resume'
            ? must(
                await remote.sdk.call('planMigrationResume', {
                  params,
                  body: checkedBody('planMigrationResume', {
                    ...(input.flags['cleanup'] === true ? { cleanup: true } : {}),
                    ...(input.flags['give-up'] === true ? { giveUp: true } : {}),
                    ...(input.flags['keep-index'] === true ? { cleanup: false } : {}),
                    ...underGrant,
                  }) as never,
                }),
              )
            : must(
                await remote.sdk.call('planMigrationRollback', {
                  params,
                  body: checkedBody('planMigrationRollback', underGrant) as never,
                }),
              )
        const name = `migration ${verb}`
        if (input.flags['apply'] !== true || plan.decision === 'deny')
          return planResult(name, remote, plan)
        return applyPlan(ctx, remote, name, plan, input.flags)
      },
    }),
  ),
  {
    path: ['migration', 'import', 'analyze'],
    summary:
      'Plan a legacy import analysis: replay the legacy files on a scratch target and classify them.',
    group: 'migration',
    flags: [
      TARGET_REQUIRED,
      {
        name: 'scratch',
        type: 'string',
        placeholder: 'target',
        description: 'An empty disposable target to replay on.',
        required: true,
      },
      {
        name: 'baseline',
        type: 'string',
        placeholder: 'slug',
        description: 'The baseline, as baseline:<slug> or <slug> (default the project’s).',
      },
      {
        name: 'hints',
        type: 'string',
        placeholder: 'path',
        description:
          'Import hints as a JSON or YAML file: aliases, notApplicable, role, searchPath, ledgers (checked against the contract).',
      },
      {
        name: 'ledger',
        type: 'list',
        placeholder: 'supabase,drizzle,applied_migrations',
        description: 'Legacy ledgers to read.',
      },
      {
        name: 'not-applicable',
        type: 'list',
        placeholder: 'files',
        description: 'Legacy files that never apply to this target.',
      },
      { name: 'apply', type: 'boolean', description: 'Apply the analysis plan at once and wait.' },
      ...PLAN_WAIT_FLAGS,
    ],
    locality: 'remote',
    effect: 'plan',
    action: 'migration.import.analyze',
    scopes: ['migrations.import'],
    output: 'PlanView',
    async run(ctx, input) {
      const project = await currentProject(workdir(ctx))
      const legacy = project.config.legacy
      if (legacy === undefined)
        throw new UsageError('The project has no legacy directory (layout legacy+bundles).')
      const files = await legacyFiles(project)
      const hintsPath = flag(input, 'hints')
      const hints = hintsPath === undefined ? {} : await importHints(ctx, hintsPath, input.flags)
      const body = checkedBody('planImportAnalysis', {
        ...hints,
        scratchTarget: flag(input, 'scratch'),
        baseline: baselineSlug(flag(input, 'baseline') ?? legacy.baseline),
        files,
        ...(input.flags['ledger'] === undefined ? {} : { ledgers: input.flags['ledger'] }),
        ...(input.flags['not-applicable'] === undefined
          ? {}
          : { notApplicable: input.flags['not-applicable'] }),
      })
      const remote = await ctx.remote()
      const plan = must(
        await remote.sdk.call('planImportAnalysis', {
          params: { target: String(input.flags['target']) },
          body: body as never,
        }),
      )
      if (input.flags['apply'] !== true || plan.decision === 'deny')
        return planResult('migration import analyze', remote, plan)
      return applyPlan(ctx, remote, 'migration import analyze', plan, input.flags)
    },
  },
  {
    path: ['migration', 'import', 'scratch-reset-sql'],
    summary:
      'Print the SQL that resets a used scratch target in place (run it with psql -v ON_ERROR_STOP=1 as a superuser on that database): it keeps the database and its identity marker and recreates the managed schemas with their grants and extensions.',
    group: 'migration',
    flags: [
      {
        name: 'scratch',
        type: 'string',
        placeholder: 'target',
        description:
          'The scratch target (path or tgt_ id); an environment named scratch, nonprod only.',
        required: true,
      },
    ],
    locality: 'remote',
    effect: 'read',
    action: 'target.get',
    scopes: ['targets.read'],
    output: 'ScratchResetSql',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const scratch = must(
        await remote.sdk.call('getTarget', { params: { target: String(input.flags['scratch']) } }),
      )
      if (scratch.tier !== 'nonprod') {
        throw new UsageError('A scratch target is nonprod; this one is not.')
      }
      // The script empties a database in place: only an environment named for scratch is offered it
      // (TC-065; nonprod alone also covers staging, which holds the real ledger).
      if (!SCRATCH_ENVIRONMENT.test(scratch.environment.slug)) {
        throw new UsageError(
          `${scratch.path} is in the environment ${scratch.environment.slug}, not a scratch environment: the reset script is offered only for an environment named scratch (or scratch-…, …-scratch).`,
        )
      }
      const project = must(
        await remote.sdk.call('getProject', { params: { projectId: scratch.projectId } }),
      )
      const installation = must(await remote.sdk.call('getInstallation', {} as never))
      if (installation.installationId === undefined) {
        throw new CliError('INTERNAL', 'The server does not name its installation.')
      }
      // A scope without a list of schemas is null in the project view: all but the excluded.
      const scope = project.managedScope as {
        readonly includeSchemas?: readonly string[] | null
        readonly excludeSchemas?: readonly string[] | null
      }
      const text = scratchResetSql({
        installationId: installation.installationId,
        targetId: scratch.id,
        targetPath: scratch.path,
        generation: scratch.generation,
        includeSchemas: scope.includeSchemas ?? null,
        excludeSchemas: scope.excludeSchemas ?? null,
      })
      return result({
        command: 'migration import scratch-reset-sql',
        data: { targetId: scratch.id, sql: text },
        blocks: [{ kind: 'text', lines: text.trimEnd().split('\n') }],
        next: [
          `exponetdb migration import scratch-check --target <imported target> --scratch ${scratch.id}`,
        ],
      })
    },
  },
  {
    path: ['migration', 'import', 'scratch-check'],
    summary:
      'Check, read only, whether a scratch target can take this target’s legacy replay: usable, its identity, empty, the same extensions, the objects outside the managed scope, the execution role; in a project with a legacy directory also what its files reference outside the scope.',
    group: 'migration',
    flags: SCRATCH_CHECK_FLAGS,
    locality: 'remote',
    effect: 'read',
    action: 'migration.import.scratch_check',
    scopes: ['migrations.import'],
    output: 'ScratchCheck',
    async run(ctx, input) {
      const { remote, check: r } = await runScratchCheck(ctx, input)
      return result({
        command: 'migration import scratch-check',
        // A scratch that cannot take the replay yet is not a success (a script reads the exit code).
        ...(r.ready
          ? {}
          : {
              status: 'error' as const,
              exitCode: EXIT.failure,
              error: {
                code: 'SCRATCH_NOT_READY',
                message: 'The scratch target cannot take this target’s legacy replay yet.',
                remediation:
                  'Read the failed checks; the objects it lacks can be copied with migration import scratch-copy-commands.',
              },
            }),
        data: r,
        blocks: [header('scratch check', remote.context), ...scratchCheckView(r)],
        next: r.ready
          ? [
              `exponetdb migration import analyze --target ${r.targetId} --scratch ${r.scratchTargetId ?? ''}`,
            ]
          : (r.copySchemas ?? []).length > 0
            ? [
                `exponetdb migration import scratch-copy-commands --target ${r.targetId} --scratch ${r.scratchTargetId ?? ''}`,
              ]
            : [],
      })
    },
  },
  {
    path: ['migration', 'import', 'scratch-copy-commands'],
    summary:
      'Print the shell commands that copy, schema-only and without triggers, the schemas outside the managed scope the scratch target lacks objects of from the imported target (pg_dump and pg_restore; set IMPORTED_URL and SCRATCH_URL).',
    group: 'migration',
    flags: SCRATCH_CHECK_FLAGS,
    locality: 'remote',
    effect: 'read',
    action: 'migration.import.scratch_check',
    scopes: ['migrations.import'],
    output: 'ScratchCopyCommands',
    async run(ctx, input) {
      const { remote, check: r } = await runScratchCheck(ctx, input)
      const schemas = r.copySchemas ?? []
      const target = must(
        await remote.sdk.call('getTarget', { params: { target: String(input.flags['target']) } }),
      )
      const text =
        schemas.length === 0
          ? null
          : scratchCopyCommands({
              schemas,
              targetPath: target.path,
              scratchPath: String(input.flags['scratch']),
            })
      return result({
        command: 'migration import scratch-copy-commands',
        data: { targetId: r.targetId, scratchTargetId: r.scratchTargetId, schemas, commands: text },
        blocks:
          text === null
            ? [
                {
                  kind: 'status',
                  word: 'nothing to copy',
                  tone: 'ok',
                  text: 'The scratch target holds every object outside the managed scope the checks name.',
                },
              ]
            : [{ kind: 'text', lines: text.trimEnd().split('\n') }],
        next: [
          `exponetdb migration import scratch-check --target ${r.targetId} --scratch ${r.scratchTargetId ?? ''}`,
        ],
      })
    },
  },
  showCommand({
    path: ['migration', 'import', 'report'],
    summary: 'An import report: every legacy file’s classification and the decisions so far.',
    group: 'migration',
    args: [{ name: 'report', description: 'The import report id.', required: true }],
    flags: [TARGET_REQUIRED],
    action: 'migration.import.report.get',
    scopes: ['migrations.import'],
    output: 'ImportReport',
    title: 'import report',
    operation: 'getImportReport',
    params: (i) => ({ target: String(i.flags['target']), importReportId: arg(i, 'report') }),
    view: (r) => reportBlocks(r),
    next: (r) =>
      r.state === 'resolved'
        ? [`exponetdb migration import baseline ${r.id} --target ${r.targetId}`]
        : r.unresolved > 0
          ? [
              `exponetdb migration import resolve ${r.id} <item> --target ${r.targetId} --state … --note …`,
            ]
          : [],
  }),
  {
    path: ['migration', 'import', 'resolve'],
    summary: 'Record your decision for one item of an import report (with a note).',
    group: 'migration',
    args: [
      { name: 'report', description: 'The import report id.', required: true },
      { name: 'item', description: 'The item id.', required: true },
    ],
    flags: [
      TARGET_REQUIRED,
      {
        name: 'state',
        type: 'enum',
        values: [
          'recorded_present',
          'unrecorded_present',
          'recorded_missing',
          'unrecorded_missing',
          'superseded',
          'not_applicable',
        ],
        description: 'What the item is.',
        required: true,
      },
      {
        name: 'note',
        type: 'string',
        placeholder: 'text',
        description: 'Why (kept with the decision).',
        required: true,
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.import.decide',
    scopes: ['migrations.import'],
    output: 'ImportReport',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const r = must(
        await remote.sdk.call('decideImportItem', {
          params: {
            target: String(input.flags['target']),
            importReportId: arg(input, 'report'),
            itemId: arg(input, 'item'),
          },
          body: { state: String(input.flags['state']) as never, note: String(input.flags['note']) },
        }),
      )
      return result({
        command: 'migration import resolve',
        data: r,
        blocks: [
          header('import report', remote.context),
          ...decisionBlocks(r, arg(input, 'item')),
          ...reportBlocks(r),
        ],
      })
    },
  },
  {
    path: ['migration', 'import', 'baseline'],
    summary:
      'Plan the baseline of a resolved import report (records the legacy ledger; changes no schema).',
    group: 'migration',
    args: [{ name: 'report', description: 'The import report id.', required: true }],
    flags: [
      TARGET_REQUIRED,
      {
        name: 'covers',
        type: 'list',
        placeholder: 'ids',
        description:
          'Stream bundle ids whose effect the imported history already holds (ADR-0040).',
      },
      { name: 'apply', type: 'boolean', description: 'Apply at once and wait.' },
      ...PLAN_WAIT_FLAGS,
    ],
    locality: 'remote',
    effect: 'plan',
    action: 'migration.baseline.plan',
    scopes: ['migrations.import'],
    output: 'PlanView',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const plan = must(
        await remote.sdk.call('planBaseline', {
          params: { target: String(input.flags['target']) },
          body: {
            importReportId: arg(input, 'report'),
            ...(input.flags['covers'] === undefined
              ? {}
              : { covers: input.flags['covers'] as string[] }),
          },
        }),
      )
      if (input.flags['apply'] !== true || plan.decision === 'deny')
        return planResult('migration import baseline', remote, plan)
      return applyPlan(ctx, remote, 'migration import baseline', plan, input.flags)
    },
  },
  {
    path: ['migration', 'ledger', 'reconcile'],
    summary:
      'Plan adopting the target’s ledger as the truth after a restore or a hand change; the mirror rows that differ move to a history, no row is deleted.',
    group: 'migration',
    args: [],
    flags: [
      TARGET_REQUIRED,
      {
        name: 'note',
        type: 'string',
        placeholder: 'text',
        description: 'Why: what happened to the target (kept with the plan, 1 to 1000 characters).',
        required: true,
      },
      { name: 'apply', type: 'boolean', description: 'Apply at once and wait.' },
      ...PLAN_WAIT_FLAGS,
    ],
    locality: 'remote',
    effect: 'plan',
    action: 'ledger.reconcile.plan',
    scopes: ['migrations.import'],
    output: 'PlanView',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const plan = must(
        await remote.sdk.call('planLedgerReconcile', {
          params: { target: String(input.flags['target']) },
          body: { decision: 'adopt_target', note: String(input.flags['note']) },
        }),
      )
      if (input.flags['apply'] !== true || plan.decision === 'deny')
        return planResult('migration ledger reconcile', remote, plan)
      return applyPlan(ctx, remote, 'migration ledger reconcile', plan, input.flags)
    },
  },
]

export const migrationCommands: readonly CommandSpec[] = [...localCommands, ...remoteCommands]
export type { CommandResult }

/** A project's legacy files in name order, with their exact text. */
async function legacyFiles(
  project: LocalProject,
): Promise<{ readonly name: string; readonly text: string }[]> {
  const legacy = project.config.legacy
  if (legacy === undefined) return []
  const { readdir, readFile } = await import('node:fs/promises')
  const dir = join(project.root, legacy.directory)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'ENOENT') throw error
    throw new UsageError(
      `The project's legacy directory ${legacy.directory} does not exist (exponetdb.project.yaml, legacy.directory).`,
    )
  }
  const names = entries.filter((n) => n.endsWith('.sql')).sort()
  const files = []
  for (const name of names) files.push({ name, text: await readFile(join(dir, name), 'utf8') })
  return files
}

/**
 * The scratch preflight; in a project with a legacy directory it sends the
 * files, so the check also covers what they reference outside the scope.
 */
async function runScratchCheck(
  ctx: RunContext,
  input: CommandInput,
): Promise<{
  readonly remote: Awaited<ReturnType<RunContext['remote']>>
  readonly check: ScratchCheck
}> {
  let project: LocalProject | undefined
  try {
    project = await currentProject(workdir(ctx))
  } catch (error) {
    // Outside a project the check runs without the files.
    if (!(error instanceof UsageError)) throw error
  }
  // A project whose legacy directory is missing says so (it is not read silently as none).
  const files = project === undefined ? [] : await legacyFiles(project)
  const hintsPath = flag(input, 'hints')
  const hints = hintsPath === undefined ? {} : await importHints(ctx, hintsPath, input.flags)
  const notApplicable = (input.flags['not-applicable'] ?? hints['notApplicable']) as
    | readonly string[]
    | undefined
  const remote = await ctx.remote()
  const params = { target: String(input.flags['target']) }
  const scratchTarget = String(input.flags['scratch'])
  // The scratch is resolved first: the server answers a scratch that does not exist with a check
  // result (`scratch_usable` failed), which read as "nothing to copy" or "not ready" and exit 0
  // (TC-032). A scratch that does not exist is TARGET_NOT_FOUND.
  must(await remote.sdk.call('getTarget', { params: { target: scratchTarget } }))
  const alias = flag(input, 'role') ?? hints['role']
  const role = typeof alias === 'string' ? { role: alias } : {}
  const check =
    files.length === 0
      ? must(
          await remote.sdk.call('checkScratchTarget', {
            params,
            query: { scratchTarget, ...role },
          } as never),
        )
      : must(
          await remote.sdk.call('checkScratchTargetForFiles', {
            params,
            body: checkedBody('checkScratchTargetForFiles', {
              scratchTarget,
              ...role,
              files,
              ...(notApplicable === undefined ? {} : { notApplicable }),
            }) as never,
          }),
        )
  return { remote, check: check as ScratchCheck }
}

function scratchCheckView(r: ScratchCheck): Block[] {
  return [
    {
      kind: 'status',
      word: r.ready ? 'ready' : 'not ready',
      tone: r.ready ? 'ok' : 'warn',
      text: r.ready
        ? 'An analysis can replay on this scratch target.'
        : 'Prepare the scratch target first; the analysis would not complete.',
    },
    {
      kind: 'table',
      columns: [{ title: 'CHECK' }, { title: 'STATUS' }, { title: 'DETAIL', flexible: true }],
      rows: r.checks.map((c) => [
        c.check,
        c.status,
        [c.detail ?? '', ...c.items.slice(0, 5)].filter((x) => x !== '').join('; ') +
          (c.items.length > 5 || c.truncated ? ' …' : ''),
      ]),
    },
  ]
}
