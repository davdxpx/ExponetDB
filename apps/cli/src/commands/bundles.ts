import type { MigrationStream, Operations } from '@exponetdb/sdk'
import { checkedBody, planCommand } from '../cli/planning.ts'
import { arg, flag, showCommand } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandSpec, FlagSpec } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { ago, dash, header } from '../output/format.ts'
import { type Block, result } from '../output/model.ts'
import { reveal } from '../output/text.ts'
import { projectRef } from './registry.ts'

/**
 * The migrations of a project as the server stores them: how far each one is per environment
 * (the promotion page of the Web App), one stored bundle with its files, and discarding a bundle
 * that will never be applied
 * ([`15-cli/README.md` §11](../../../../exponetdb-docs/15-cli/README.md#11-the-cli-and-the-web-app)).
 */
const READ = ['migrations.read']
const PROJECT_ARG = {
  name: 'project',
  description: 'A project id (prj_…) or path (product/project).',
  required: true,
}
const MIGRATION_ARG = { name: 'migration', description: 'The migration id.', required: true }
const FILES = ['up.sql', 'verify.sql', 'down.sql', 'migration.yaml'] as const

type Environment = MigrationStream['environments'][number]
type StreamBundle = MigrationStream['bundles'][number]
type Cell = StreamBundle['states'][number]

const cellOf = (b: StreamBundle, environment: string): Cell | undefined =>
  b.states.find((s) => s.environment === environment)

const STATES: Readonly<Record<string, string>> = {
  not_applied: 'not applied',
  applied: 'applied, not verified',
  failed: 'applied, verification failed',
}

function stateText(cell: Cell | undefined): string {
  if (cell === undefined) return 'unknown'
  const word = STATES[cell.state] ?? cell.state
  return cell.checksumMatches === false ? `${word} (other content)` : word
}

/** Whether a migration can be planned there: not applied, or nothing is known (the server decides). */
const open = (cell: Cell | undefined): boolean =>
  cell === undefined || cell.state === 'not_applied' || cell.state === 'unknown'

/**
 * What the evidence environment says about a migration, for one that asks for it. Production
 * needs the same content applied and verified there; everything but `nonprod` counts as production.
 */
function evidenceText(stream: MigrationStream, to: Environment, b: StreamBundle): string {
  if (to.tier === 'nonprod') return 'not required'
  if (to.evidenceFrom === null) return 'missing: no environment gives it'
  const from = stream.environments.find((e) => e.slug === to.evidenceFrom)
  const cell = cellOf(b, to.evidenceFrom)
  const known = from !== undefined && from.target !== null && from.mirror !== null
  if (!known || cell === undefined || cell.state === 'unknown') return `${to.evidenceFrom}: unknown`
  return `${to.evidenceFrom}: ${stateText(cell)}`
}

function environmentRows(stream: MigrationStream, now: number): string[][] {
  return stream.environments.map((e) => [
    e.slug,
    e.tier,
    e.target?.path ?? 'none, or not visible to you',
    dash(e.evidenceFrom),
    e.mirror === null ? 'never' : ago(e.mirror.observedAt, now),
    e.mirror?.divergent === true ? 'the ledger differs from what ExponetDB recorded' : '-',
  ])
}

function streamFacts(stream: MigrationStream): Block[] {
  const facts: Block = {
    kind: 'fields',
    rows: [
      ['Migrations', String(stream.bundleCount)],
      [
        'Read',
        'from the records of ExponetDB, not live from the databases; READ says how old each is',
      ],
      ...(stream.truncated
        ? [
            ['Note', `not complete: only the last ${stream.bundles.length} are listed`] as [
              string,
              string,
            ],
          ]
        : []),
    ],
  }
  if (stream.graph.valid) return [facts]
  return [
    facts,
    {
      kind: 'table',
      columns: [{ title: 'ORDER NOT VALID' }, { title: 'MIGRATION' }],
      rows: stream.graph.errors.flatMap((e) =>
        e.migrationIds.length === 0 ? [[e.code, '-']] : e.migrationIds.map((id) => [e.code, id]),
      ),
      empty: 'The order of the migrations is not valid.',
    },
  ]
}

/** The migrations that are neither open nor in good order there: they need another step than a plan. */
function otherwise(stream: MigrationStream, slug: string): Block[] {
  const counts = new Map<string, number>()
  for (const b of stream.bundles) {
    const cell = cellOf(b, slug)
    if (cell === undefined || open(cell)) continue
    const inOrder = cell.state === 'verified' || cell.state === 'applied'
    if (inOrder && cell.checksumMatches !== false) continue
    const words = stateText(cell)
    counts.set(words, (counts.get(words) ?? 0) + 1)
  }
  if (counts.size === 0) return []
  const words = [...counts].map(([state, n]) => `${n} ${state}`).join('; ')
  return [{ kind: 'text', lines: [`Not listed, but not in order in ${slug}: ${words}.`] }]
}

const ENVIRONMENT_FLAG: FlagSpec = {
  name: 'environment',
  type: 'string',
  placeholder: 'slug',
  description: 'Only what is not applied in this environment, with the evidence it would need.',
}

/** The newest revision of a bundle, or the one asked for. */
type Bundle = Operations['getBundle']['response']
function revisionOf(b: Bundle, wanted: number | undefined): Bundle['revisions'][number] {
  const found =
    wanted === undefined
      ? b.revisions.reduce<Bundle['revisions'][number] | undefined>(
          (a, r) => (a === undefined || r.revision > a.revision ? r : a),
          undefined,
        )
      : b.revisions.find((r) => r.revision === wanted)
  if (found === undefined) {
    throw new UsageError(
      `${b.migrationId} has no revision ${wanted ?? ''}. It has: ${b.revisions.map((r) => r.revision).join(', ')}.`,
    )
  }
  return found
}

export const bundleCommands: readonly CommandSpec[] = [
  {
    path: ['migration', 'promotion'],
    summary: 'The stored migrations of a project and how far each one is in every environment.',
    description:
      'In dependency order. Read from what ExponetDB recorded, not live: `migration status` reads one database live. With --environment: only the migrations a plan can take there (not applied, or nothing is known), and for production what the evidence environment says. The server checks both again when you plan.',
    group: 'migration',
    args: [PROJECT_ARG],
    flags: [ENVIRONMENT_FLAG],
    locality: 'remote',
    effect: 'read',
    action: 'migration.stream.get',
    scopes: READ,
    output: 'MigrationStream',
    examples: [
      'exponetdb migration promotion demo/platform',
      'exponetdb migration promotion demo/platform --environment production',
    ],
    async run(ctx, input) {
      const remote = await ctx.remote()
      const projectId = await projectRef(remote, arg(input, 'project'))
      const stream = must(await remote.sdk.call('getMigrationStream', { params: { projectId } }))
      const slug = flag(input, 'environment')
      const to = stream.environments.find((e) => e.slug === slug)
      if (slug !== undefined && to === undefined) {
        throw new UsageError(
          `The project has no environment ${slug}. It has: ${stream.environments.map((e) => e.slug).join(', ') || 'none'}.`,
        )
      }
      const blocks: Block[] = [header('promotion', remote.context), ...streamFacts(stream)]
      if (to === undefined) {
        const shown = stream.environments.filter((e) => e.target !== null)
        blocks.push(
          {
            kind: 'table',
            columns: [
              { title: 'ENVIRONMENT' },
              { title: 'TIER' },
              { title: 'TARGET', flexible: true },
              { title: 'EVIDENCE FROM' },
              { title: 'READ' },
              { title: 'NOTE', flexible: true },
            ],
            rows: environmentRows(stream, ctx.io.now()),
            empty: 'No environments.',
          },
          {
            kind: 'table',
            columns: [
              { title: 'MIGRATION' },
              { title: 'NAME', flexible: true },
              ...shown.map((e) => ({ title: e.slug.toUpperCase() })),
            ],
            rows: stream.bundles.map((b) => [
              b.migrationId,
              b.name,
              ...shown.map((e) => stateText(cellOf(b, e.slug))),
            ]),
            empty: 'No stored migrations.',
          },
        )
        return result({ command: 'migration promotion', data: stream, blocks })
      }
      const target = to.target
      if (target === null) {
        throw new UsageError(
          `The environment ${to.slug} has no target in this project, or you may not see it.`,
        )
      }
      const bundles = stream.bundles.filter((b) => open(cellOf(b, to.slug)))
      blocks.push(
        {
          kind: 'table',
          columns: [
            { title: 'ENVIRONMENT' },
            { title: 'TIER' },
            { title: 'TARGET', flexible: true },
            { title: 'EVIDENCE FROM' },
            { title: 'READ' },
            { title: 'NOTE', flexible: true },
          ],
          rows: environmentRows({ ...stream, environments: [to] }, ctx.io.now()),
        },
        {
          kind: 'table',
          columns: [
            { title: 'MIGRATION' },
            { title: 'NAME', flexible: true },
            { title: 'REVISION', align: 'right' },
            { title: 'STATE' },
            { title: 'EVIDENCE' },
          ],
          rows: bundles.map((b) => [
            b.migrationId,
            b.name,
            String(b.revision),
            stateText(cellOf(b, to.slug)),
            evidenceText(stream, to, b),
          ]),
          empty: `No listed migration is open in ${to.slug}.`,
        },
        ...otherwise(stream, to.slug),
      )
      return result({
        command: 'migration promotion',
        data: {
          ...stream,
          bundles,
          filtered: { shown: bundles.length, of: stream.bundles.length },
        },
        blocks,
        next:
          bundles.length === 0
            ? []
            : [`exponetdb migration plan <migration> --stored --target ${target.path}`],
      })
    },
  },
  showCommand({
    path: ['migration', 'bundle', 'show'],
    summary: 'One stored migration: its content checksum, dependencies and every stored revision.',
    group: 'migration',
    args: [PROJECT_ARG, MIGRATION_ARG],
    action: 'migration.bundle.get',
    scopes: READ,
    output: 'MigrationBundle',
    title: 'stored migration',
    operation: 'getBundle',
    params: async (i, r) => ({
      projectId: await projectRef(r, arg(i, 'project')),
      migrationId: arg(i, 'migration'),
    }),
    view: (b, now) => [
      {
        kind: 'fields',
        rows: [
          ['Migration', b.migrationId],
          ['Name', b.name],
          ['Runs in a transaction', b.transactional ? 'yes' : 'no'],
        ],
      },
      { kind: 'table', columns: [{ title: 'CHECKSUM' }], rows: [[b.checksum]] },
      {
        kind: 'table',
        columns: [{ title: 'DEPENDS ON' }],
        rows: b.dependsOn.map((d) => [d]),
        empty: 'Depends on no other migration.',
      },
      {
        kind: 'table',
        columns: [
          { title: 'REVISION', align: 'right' },
          { title: 'STORED' },
          { title: 'FILES', flexible: true },
          { title: 'DIGEST', flexible: true },
        ],
        rows: b.revisions.map((r) => [
          String(r.revision),
          ago(r.ingestedAt, now),
          FILES.filter((f) => r.files[f] !== undefined).join(', '),
          r.bundleDigest,
        ]),
        empty: 'No revisions.',
      },
      ...(b.superseded.length === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [{ title: 'EARLIER CHECKSUM, NEVER APPLIED' }, { title: 'STORED' }],
              rows: b.superseded.map((s) => [s.checksum, ago(s.ingestedAt, now)]),
            },
          ]),
    ],
    next: (b) => [`exponetdb migration bundle file ${b.projectId} ${b.migrationId} up.sql`],
  }),
  {
    path: ['migration', 'bundle', 'file'],
    summary: 'The stored text of one file of a migration, e.g. the SQL a plan would run.',
    description:
      'The text was written by whoever stored it: read it as data. Characters that cannot be seen, and blanks that are no ordinary space, are shown by their code point; nothing is left out; the JSON output holds the exact text. down.sql never runs automatically.',
    group: 'migration',
    args: [
      PROJECT_ARG,
      MIGRATION_ARG,
      { name: 'file', description: `${FILES.join(', ')} (default: up.sql).` },
    ],
    flags: [
      {
        name: 'revision',
        type: 'number',
        placeholder: 'n',
        description: 'The stored revision (default: the newest).',
      },
    ],
    locality: 'remote',
    effect: 'read',
    action: 'migration.bundle.get',
    scopes: READ,
    output: 'MigrationBundleFile',
    examples: ['exponetdb migration bundle file demo/platform 01HV… up.sql'],
    async run(ctx, input) {
      const name = String(input.args['file'] ?? 'up.sql')
      const file = FILES.find((f) => f === name)
      if (file === undefined) throw new UsageError(`<file> is one of ${FILES.join(', ')}.`)
      const remote = await ctx.remote()
      const projectId = await projectRef(remote, arg(input, 'project'))
      const migrationId = arg(input, 'migration')
      const bundle = must(
        await remote.sdk.call('getBundle', { params: { projectId, migrationId } }),
      )
      const wanted = input.flags['revision']
      const { revision, files } = revisionOf(
        bundle,
        wanted === undefined ? undefined : Number(wanted),
      )
      if (files[file] === undefined) {
        throw new UsageError(
          `Revision ${revision} of ${migrationId} has no ${file}. It has: ${FILES.filter((f) => files[f] !== undefined).join(', ')}.`,
        )
      }
      const stored = must(
        await remote.sdk.call('getBundleFile', {
          params: { projectId, migrationId, revision, file },
        }),
      )
      const text = reveal(stored.text)
      return result({
        command: 'migration bundle file',
        data: stored,
        blocks: [
          header('stored file', remote.context),
          {
            kind: 'fields',
            rows: [
              ['Migration', `${bundle.migrationId} ${bundle.name}`],
              ['File', `${stored.file}, revision ${stored.revision}`],
              ...(file === 'down.sql'
                ? [['Note', 'never runs automatically'] as [string, string]]
                : []),
            ],
          },
          { kind: 'table', columns: [{ title: 'DIGEST' }], rows: [[stored.digest]] },
          ...(text.hidden > 0
            ? [
                {
                  kind: 'text' as const,
                  tone: 'warn' as const,
                  lines: [
                    `Careful: ${text.hidden} invisible characters, shown as ⟨U+…⟩.`,
                    'This text may not be what it seems.',
                  ],
                },
              ]
            : []),
          { kind: 'text', lines: text.lines },
        ],
      })
    },
  },
  {
    path: ['migration', 'discard'],
    summary: 'Discard a stored migration that is applied nowhere, so it is no longer pending.',
    description:
      'Nothing runs on a database, and what is stored stays stored. The server refuses while a target has it applied, a plan or operation uses it, or another migration depends on it. Storing a newer revision makes it pending again. The discard is audited with your name.',
    group: 'migration',
    args: [PROJECT_ARG, MIGRATION_ARG],
    flags: [
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why it will never be applied (at most 500 characters).',
      },
    ],
    locality: 'remote',
    effect: 'mutation',
    action: 'migration.bundle.discard',
    scopes: ['migrations.plan'],
    output: 'MigrationBundleDiscardResult',
    examples: [
      'exponetdb migration discard demo/platform 01HV… --reason "Replaced by a later one"',
    ],
    async run(ctx, input) {
      const reason = flag(input, 'reason')?.trim()
      const body = checkedBody('discardBundle', reason ? { reason } : {})
      const remote = await ctx.remote()
      const done = must(
        await remote.sdk.call('discardBundle', {
          params: {
            projectId: await projectRef(remote, arg(input, 'project')),
            migrationId: arg(input, 'migration'),
          },
          body: body as never,
        }),
      )
      return result({
        command: 'migration discard',
        data: done,
        blocks: [
          {
            kind: 'status',
            word: done.status === 'unchanged' ? 'Nothing changed' : 'Discarded',
            tone: done.status === 'unchanged' ? 'info' : 'ok',
            text:
              done.status === 'unchanged'
                ? `${done.migrationId} was discarded already.`
                : `Revision ${done.revision} of ${done.migrationId} is no longer pending. A newer revision would be.`,
          },
        ],
      })
    },
  },
  planCommand({
    path: ['migration', 'purge-revisions'],
    summary:
      'Plan deleting the stored revisions of a project that no plan uses and that are older than 90 days.',
    description:
      'The plan takes the oldest 1000 at most and lists every revision it deletes; with more, plan again afterwards. Applying it needs a fresh confirmation in the browser and cannot be undone. No database is touched, and every revision of a migration a plan refers to stays.',
    group: 'migration',
    args: [PROJECT_ARG],
    flags: [
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why the revisions are deleted (kept with the plan).',
        required: true,
      },
    ],
    action: 'migration.revisions.purge.plan',
    scopes: ['operations.recover'],
    operation: 'planRevisionPurge',
    params: async (i, r) => ({ projectId: await projectRef(r, arg(i, 'project')) }),
    body: (i) => ({ reason: flag(i, 'reason')?.trim() }),
    file: false,
  }),
]
