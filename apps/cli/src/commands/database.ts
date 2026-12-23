import type { Operations } from '@exponetdb/sdk'
import { planCommand } from '../cli/planning.ts'
import { arg, fieldListCommand, flag, listCommand, showCommand } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandSpec, FlagSpec } from '../cli/types.ts'
import { ago, dash, header, seconds } from '../output/format.ts'
import { type Block, result } from '../output/model.ts'

/**
 * What the pages of one database in the Web App show: locks, health over time, past drift
 * checks and their acceptance, schema objects, and the settings and roles of its cluster
 * ([`15-cli/README.md` §11](../../../../exponetdb-docs/15-cli/README.md#11-the-cli-and-the-web-app)).
 * Every read carries its source and time and says when the server cut it.
 */
const DIAG = ['diagnostics.read']
const TARGET_ARG = { name: 'target', description: 'A target id or path.', required: true }

interface Read {
  readonly source: string
  readonly observedAt: string
}
const read = (r: Read, now: number): readonly [string, string] => [
  'Read',
  `${r.source}, ${ago(r.observedAt, now)}`,
]
/** The row that says a list is not whole; nothing when it is. */
const cut = (truncated: boolean, what: string): readonly (readonly [string, string])[] =>
  truncated ? [['Note', `not complete: the server listed only the first ${what}`]] : []

type Setting = Operations['listTargetSettings']['response']['settings'][number]
const settingValue = (s: Setting): string =>
  s.withheld ? '(withheld)' : `${dash(s.value)}${s.unit === null ? '' : ` ${s.unit}`}`

const role = (r: Operations['listTargetRoles']['response']['roles'][number]): readonly string[] => [
  r.name,
  r.login ? 'yes' : 'no',
  [
    r.superuser ? 'superuser' : '',
    r.createRole ? 'create role' : '',
    r.createDb ? 'create database' : '',
    r.replication ? 'replication' : '',
    r.bypassRls ? 'bypass row security' : '',
    r.inherit ? '' : 'no inherit',
    r.predefined ? 'predefined' : '',
  ]
    .filter((x) => x !== '')
    .join(', ') || '-',
  r.connectionLimit === -1 ? 'none' : String(r.connectionLimit),
  r.validUntil ?? 'no expiry',
  r.memberOf.map((m) => (m.admin ? `${m.role} (admin)` : m.role)).join(', ') || '-',
]

type History = Operations['getTargetHealthHistory']['response']

/**
 * The buckets as stretches of one worst state. A missing bucket ends a stretch: nobody looked
 * then, so the state before it is not carried over.
 */
export function healthStretches(h: Pick<History, 'buckets' | 'bucketSeconds'>) {
  const out: { from: string; to: string; worst: string; samples: number }[] = []
  for (const b of h.buckets) {
    const end = new Date(Date.parse(b.start) + h.bucketSeconds * 1000).toISOString()
    const last = out.at(-1)
    if (
      last !== undefined &&
      last.worst === b.worst &&
      Date.parse(last.to) === Date.parse(b.start)
    ) {
      last.to = end
      last.samples += b.samples
    } else {
      out.push({ from: b.start, to: end, worst: b.worst, samples: b.samples })
    }
  }
  return out
}

const time = (name: string, description: string): FlagSpec => ({
  name,
  type: 'string',
  placeholder: 'time',
  description,
})

export const databaseCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['health', 'history'],
    summary: 'A target’s health over time: stretches of one state, and when nobody looked.',
    description:
      'Without --from and --to, the range the server chooses. A stretch shows the worst state of its samples. A gap is a time without samples, not a healthy one.',
    group: 'diagnose',
    args: [TARGET_ARG],
    flags: [time('from', 'Range start (RFC 3339).'), time('to', 'Range end (RFC 3339).')],
    action: 'target.health.history.get',
    scopes: DIAG,
    output: 'TargetHealthHistory',
    title: 'health history',
    operation: 'getTargetHealthHistory',
    params: (i) => ({ target: arg(i, 'target') }),
    query: (i) => ({
      ...(flag(i, 'from') === undefined ? {} : { from: flag(i, 'from') }),
      ...(flag(i, 'to') === undefined ? {} : { to: flag(i, 'to') }),
    }),
    view: (h, now) => [
      {
        kind: 'fields',
        rows: [
          ['Range', `${h.from} to ${h.to}`],
          ['First sample', dash(h.firstSampleAt)],
          ['Sampled', `every ${seconds(h.samplePeriodSeconds)}`],
          read(h, now),
        ],
      },
      {
        kind: 'table',
        columns: [
          { title: 'FROM' },
          { title: 'TO' },
          { title: 'WORST STATE' },
          { title: 'SAMPLES', align: 'right' },
        ],
        rows: healthStretches(h).map((s) => [s.from, s.to, s.worst, String(s.samples)]),
        empty: 'No samples in this range.',
      },
      ...(h.gaps.length === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [
                { title: 'GAP FROM' },
                { title: 'TO' },
                { title: 'LENGTH' },
                { title: 'CAUSE', flexible: true },
              ],
              rows: h.gaps.map((g) => [
                g.from,
                g.to,
                seconds(g.durationSeconds),
                `${g.cause.replaceAll('_', ' ')}${g.reason === null ? '' : ` (${g.reason})`}`,
              ]),
            },
          ]),
      ...(h.gapsTruncated
        ? [{ kind: 'fields' as const, rows: cut(true, `${h.gaps.length} gaps`) }]
        : []),
    ],
  }),
  showCommand({
    path: ['lock', 'list'],
    summary: 'Sessions of a target that wait for a lock, and the sessions that block them.',
    group: 'diagnose',
    args: [TARGET_ARG],
    action: 'lock.list',
    scopes: DIAG,
    output: 'LockGraph',
    title: 'locks',
    operation: 'getLockGraph',
    params: (i) => ({ target: arg(i, 'target') }),
    view: (l, now) => [
      { kind: 'fields', rows: [read(l, now), ...cut(l.truncated, `${l.waits.length} waits`)] },
      {
        kind: 'table',
        columns: [
          { title: 'BLOCKED PID', align: 'right' },
          { title: 'BLOCKING PIDS' },
          { title: 'LOCK MODE' },
          { title: 'RELATION', flexible: true },
          { title: 'WAITING' },
          { title: 'EXPONETDB OPERATION' },
        ],
        rows: l.waits.map((w) => [
          String(w.waitingPid),
          w.blockingPids.join(', '),
          w.lockMode,
          dash(w.relation),
          w.waitingSince === null
            ? 'unknown'
            : seconds(
                Math.max(
                  0,
                  Math.round((Date.parse(l.observedAt) - Date.parse(w.waitingSince)) / 1000),
                ),
              ),
          dash(w.exponetdbOperationId),
        ]),
        empty: 'No session waits for a lock.',
      },
    ],
    next: (l) => (l.waits.length === 0 ? [] : [`exponetdb session list ${l.targetId}`]),
  }),
  {
    path: ['target', 'settings'],
    summary: 'The PostgreSQL settings of a target’s cluster, read live.',
    description:
      'A setting that can carry a secret is listed without its values. --search and --changed narrow the answer after it was read; the JSON output then holds only those settings.',
    group: 'diagnose',
    args: [TARGET_ARG],
    flags: [
      {
        name: 'search',
        type: 'string',
        placeholder: 'text',
        description: 'Only settings whose name or category contains this text.',
      },
      {
        name: 'changed',
        type: 'boolean',
        description: 'Only settings whose value does not come from PostgreSQL’s defaults.',
      },
    ],
    locality: 'remote',
    effect: 'read',
    action: 'pg_setting.list',
    scopes: DIAG,
    output: 'PgSettingList',
    async run(ctx, input) {
      const remote = await ctx.remote()
      const all = must(
        await remote.sdk.call('listTargetSettings', { params: { target: arg(input, 'target') } }),
      )
      const text = flag(input, 'search')?.toLowerCase()
      const settings = all.settings.filter(
        (s) =>
          (text === undefined || `${s.name}\n${s.category}`.toLowerCase().includes(text)) &&
          (input.flags['changed'] !== true || s.source !== 'default'),
      )
      const pending = settings.filter((s) => s.pendingRestart).length
      const blocks: Block[] = [
        header('settings', remote.context),
        {
          kind: 'fields',
          rows: [
            ['Shown', `${settings.length} of ${all.settings.length}`],
            ...(pending === 0
              ? []
              : [['Waiting for a restart', String(pending)] as [string, string]]),
            read(all, ctx.io.now()),
            ...cut(all.truncated, `${all.cap} settings`),
          ],
        },
        {
          kind: 'table',
          columns: [
            { title: 'SETTING' },
            { title: 'VALUE', flexible: true },
            { title: 'SOURCE' },
            { title: 'TAKES EFFECT' },
            { title: 'RESTART' },
          ],
          rows: settings.map((s) => [
            s.name,
            settingValue(s),
            s.source,
            s.context,
            s.pendingRestart ? 'pending' : '-',
          ]),
          empty: 'No setting matches.',
        },
      ]
      return result({ command: 'target settings', data: { ...all, settings }, blocks })
    },
  },
  showCommand({
    path: ['target', 'roles'],
    summary: 'The PostgreSQL roles of a target’s cluster: attributes and memberships, no password.',
    group: 'diagnose',
    args: [TARGET_ARG],
    action: 'pg_role.list',
    scopes: DIAG,
    output: 'PgRoleList',
    title: 'roles',
    operation: 'listTargetRoles',
    params: (i) => ({ target: arg(i, 'target') }),
    view: (r, now) => [
      { kind: 'fields', rows: [read(r, now), ...cut(r.truncated, `${r.cap} roles`)] },
      {
        kind: 'table',
        columns: [
          { title: 'ROLE' },
          { title: 'LOGIN' },
          { title: 'ATTRIBUTES' },
          { title: 'LIMIT', align: 'right' },
          { title: 'VALID UNTIL' },
          { title: 'MEMBER OF', flexible: true },
        ],
        rows: r.roles.map(role),
        empty: 'No roles.',
      },
    ],
  }),
  fieldListCommand({
    path: ['schema', 'list'],
    summary: 'The objects of a target’s schema, by schema, kind and name.',
    group: 'diagnose',
    args: [TARGET_ARG],
    flags: [
      {
        name: 'kinds',
        type: 'list',
        placeholder: 'table,view',
        description: 'Only these object kinds.',
      },
      { name: 'schema', type: 'string', placeholder: 'name', description: 'Only this schema.' },
      {
        name: 'parent',
        type: 'string',
        placeholder: 'name',
        description: 'Only what belongs to this table, view or type.',
      },
      {
        name: 'name',
        type: 'string',
        placeholder: 'text',
        description: 'Only names that contain this text.',
      },
    ],
    action: 'schema.search',
    scopes: ['schema.read'],
    output: 'SchemaObjectList',
    title: 'schema objects',
    operation: 'listSchemaObjects',
    field: 'items',
    noun: 'object',
    params: (i) => ({ target: arg(i, 'target') }),
    query: (i) => ({
      ...(i.flags['kinds'] === undefined ? {} : { kinds: i.flags['kinds'] }),
      ...(flag(i, 'schema') === undefined ? {} : { schema: flag(i, 'schema') }),
      ...(flag(i, 'parent') === undefined ? {} : { parent: flag(i, 'parent') }),
      ...(flag(i, 'name') === undefined ? {} : { q: flag(i, 'name') }),
    }),
    facts: (s, now) => [
      {
        kind: 'fields',
        rows: [
          ['Objects', String(s.total)],
          ['Complete', s.complete ? 'yes' : 'no (some objects are not visible)'],
          read(s, now),
        ],
      },
    ],
    columns: [
      { title: 'KIND' },
      { title: 'SCHEMA' },
      { title: 'NAME', flexible: true },
      { title: 'PARENT' },
    ],
    row: (o) => [
      o.kind,
      o.schema,
      o.signature === null ? o.name : `${o.name}${o.signature}`,
      dash(o.parent),
    ],
    empty: 'Nothing matches.',
  }),
  listCommand({
    path: ['drift', 'list'],
    summary: 'Past drift checks of a target, newest first.',
    group: 'diagnose',
    args: [TARGET_ARG],
    action: 'target.finding.list',
    scopes: DIAG,
    output: 'DriftCheckSummaryList',
    title: 'drift checks',
    operation: 'listDriftChecks',
    noun: 'check',
    params: (i) => ({ target: arg(i, 'target') }),
    columns: [
      { title: 'CHECKED' },
      { title: 'RUN BY' },
      { title: 'STATUS' },
      { title: 'DRIFTED', align: 'right' },
      { title: 'OPENED', align: 'right' },
      { title: 'RESOLVED', align: 'right' },
      { title: 'ERROR', flexible: true },
    ],
    row: (c, now) => [
      ago(c.finishedAt, now),
      c.requestedBy.kind === 'schedule' ? 'schedule' : c.requestedBy.identityId,
      c.status.replaceAll('_', ' '),
      // Only a check that compared something counted anything.
      ...(c.status === 'clean' || c.status === 'drifted'
        ? [String(c.counts.drifted), String(c.counts.opened), String(c.counts.resolved)]
        : ['-', '-', '-']),
      dash(c.errorCode),
    ],
    empty: 'No drift check ran on this target yet.',
  }),
  planCommand({
    path: ['drift', 'accept'],
    summary:
      'Plan accepting the drift of a target: its current schema becomes the expected one, nothing in the database changes.',
    description:
      'Takes one open drift finding; the plan covers every open drift finding of that target. A reason is required when one of them is critical or security-relevant, and it is kept for good.',
    group: 'diagnose',
    args: [
      {
        name: 'finding',
        description: 'An open drift finding (`finding list --kind drift`).',
        required: true,
      },
    ],
    flags: [
      {
        name: 'reason',
        type: 'string',
        placeholder: 'text',
        description: 'Why the schema is right as it is (10 to 1000 characters).',
      },
    ],
    action: 'drift.accept.plan',
    scopes: ['schema.manage'],
    operation: 'planDriftAcceptance',
    params: (i) => ({ finding: arg(i, 'finding') }),
    body: (i) => (flag(i, 'reason') === undefined ? {} : { reason: flag(i, 'reason') }),
    file: false,
    examples: ['exponetdb drift accept fnd_01… --reason "Index added by hand during the incident"'],
  }),
]
