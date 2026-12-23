import type { Operations } from '@exponetdb/sdk'
import { planCommand } from '../cli/planning.ts'
import { arg, fieldListCommand, flag, listCommand, showCommand } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandSpec, FlagSpec } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { ago, dash, header, seconds } from '../output/format.ts'
import { type Block, result } from '../output/model.ts'
import { revealCell } from '../output/text.ts'

/**
 * What the pages of one database in the Web App show: locks, health over time, past drift
 * checks and their acceptance, schema objects, and the settings and roles of its cluster
 * ([`15-cli/README.md` §11](../../../../exponetdb-docs/15-cli/README.md#11-the-cli-and-the-web-app)).
 * What the server reads carries its source and time; an answer it cut says so.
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
const cut = (truncated: boolean): readonly (readonly [string, string])[] =>
  truncated ? [['Note', 'not complete: there are more than the server lists']] : []

type Setting = Operations['listTargetSettings']['response']['settings'][number]
/** ExponetDB's read session sets some settings itself; the cluster's value is then not visible. */
const settingValue = (s: Setting): string => {
  if (s.source === 'read_session') return '(not visible)'
  if (s.withheld) return '(withheld)'
  // A negative value is a switch ("off", "as another setting"), not an amount.
  if (s.value === null || s.unit === null || s.value.startsWith('-')) return dash(s.value)
  const memory = /^(\d*)(kB|MB)$/.exec(s.unit)
  if (memory === null || !/^\d+$/.test(s.value)) return `${s.value} ${s.unit}`
  const raw = memory[1] === '' ? `${s.value} ${s.unit}` : `${s.value} x ${s.unit}`
  let amount = Number(s.value) * Number(memory[1] || 1)
  let unit = MEMORY.indexOf(memory[2] ?? '')
  // Only a larger unit that says exactly the same.
  while (amount > 0 && amount % 1024 === 0 && unit < MEMORY.length - 1) {
    amount /= 1024
    unit++
  }
  const readable = `${amount} ${MEMORY[unit]}`
  return readable === raw ? raw : `${readable} (${raw})`
}
const MEMORY = ['kB', 'MB', 'GB', 'TB']
/** PostgreSQL computes a value of source `override` itself: nobody changed it. */
const UNCHANGED = new Set(['default', 'override'])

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

/** Until when the gaps of the range are known: the server lists the oldest ones when it cuts them. */
const gapsKnownUntil = (h: Pick<History, 'from' | 'to' | 'gaps' | 'gapsTruncated'>): string =>
  h.gapsTruncated ? (h.gaps.at(-1)?.to ?? h.from) : h.to

interface Stretch {
  readonly from: string
  readonly to: string
  readonly worst: string
  /** Only samples too far apart to say anything about the time between them. */
  readonly single: boolean
}

/**
 * The buckets as stretches of one worst state, inside the range the server served and not before
 * the first sample. A missing bucket and a gap end a stretch, also a gap inside a bucket: nobody
 * looked then, so the state before it is not carried over. A bucket whose samples all lie between
 * gaps stands alone and says so. The stretches end where the gaps are no longer known.
 */
export function healthStretches(
  h: Pick<
    History,
    'from' | 'to' | 'firstSampleAt' | 'buckets' | 'bucketSeconds' | 'gaps' | 'gapsTruncated'
  >,
): Stretch[] {
  const first = Math.max(Date.parse(h.from), Date.parse(h.firstSampleAt ?? h.from))
  const end = Math.min(Date.parse(h.to), Date.parse(gapsKnownUntil(h)))
  const out: { from: number; to: number; worst: string; single: boolean }[] = []
  for (const b of h.buckets) {
    const start = Math.max(Date.parse(b.start), first)
    const stop = Math.min(Date.parse(b.start) + h.bucketSeconds * 1000, end)
    if (start >= stop) continue
    let covered = false
    const add = (from: number, to: number) => {
      if (from >= to) return
      covered = true
      const last = out.at(-1)
      if (last !== undefined && !last.single && last.worst === b.worst && last.to === from) {
        last.to = to
      } else out.push({ from, to, worst: b.worst, single: false })
    }
    let at = start
    for (const g of h.gaps) {
      const [from, to] = [Date.parse(g.from), Date.parse(g.to)]
      if (to <= at || from >= stop) continue
      add(at, from)
      at = to
    }
    add(at, stop)
    // Cut inside this bucket: its samples may lie after the cut.
    const cutHere = h.gapsTruncated && stop === end
    if (!covered && !cutHere) {
      out.push({ from: start, to: stop, worst: b.worst, single: true })
    }
  }
  const iso = (t: number) => new Date(t).toISOString()
  return out.map((x) => ({ ...x, from: iso(x.from), to: iso(x.to) }))
}

/** The kinds as given; an empty list is an error, because the server would take it as "all". */
function objectKinds(value: unknown): readonly string[] {
  const given = Array.isArray(value) ? value.map(String) : [String(value)]
  if (given.length === 0) throw new UsageError('--kinds needs at least one object kind.')
  return given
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
      'Without --from and --to, the range the server chooses. The server answers in steps and names the worst state of each: a stretch had that state at some time, not all the time. A gap is a time without samples, not a healthy one.',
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
          [
            'Sampled',
            `every ${seconds(h.samplePeriodSeconds)}, in steps of ${seconds(h.bucketSeconds)}`,
          ],
          ...(h.gapsTruncated
            ? [
                [
                  'Note',
                  `not complete: too many gaps, so nothing is shown after ${gapsKnownUntil(h)}; choose a shorter range`,
                ] as [string, string],
              ]
            : []),
          read(h, now),
        ],
      },
      {
        kind: 'table',
        columns: [{ title: 'FROM' }, { title: 'TO' }, { title: 'WORST STATE' }],
        rows: healthStretches(h).map((s) => [
          s.from,
          s.to,
          s.single ? `${s.worst} (single samples)` : s.worst,
        ]),
        empty:
          h.buckets.length === 0
            ? 'No samples in this range.'
            : 'No samples before the gaps are no longer known.',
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
      { kind: 'fields', rows: [read(l, now), ...cut(l.truncated)] },
      {
        kind: 'table',
        columns: [
          { title: 'BLOCKED PID', align: 'right' },
          { title: 'BLOCKING PIDS' },
          { title: 'LOCK MODE' },
          { title: 'RELATION', flexible: true },
          { title: 'WAITING AT MOST' },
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
      'A setting that can carry a secret is listed without its values. "Not visible": ExponetDB’s own read session sets it, so the value of the cluster cannot be seen. --search and --changed narrow the answer after it was read; `filtered` in the JSON output then says how many settings there are.',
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
        description:
          'Only settings somebody set: neither a default nor a value PostgreSQL computes itself.',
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
      const hidden = (s: Setting) => Number(s.source === 'read_session')
      const settings = all.settings
        .filter(
          (s) =>
            (text === undefined || `${s.name}\n${s.category}`.toLowerCase().includes(text)) &&
            (input.flags['changed'] !== true || !UNCHANGED.has(s.source)),
        )
        .toSorted((a, b) => hidden(a) - hidden(b))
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
            ...cut(all.truncated),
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
            s.source === 'read_session' ? 'read session' : s.source,
            s.context,
            s.pendingRestart ? 'pending' : '-',
          ]),
          empty: 'No setting matches.',
        },
      ]
      const narrowed = text !== undefined || input.flags['changed'] === true
      return result({
        command: 'target settings',
        data: {
          ...all,
          settings,
          ...(narrowed ? { filtered: { shown: settings.length, of: all.settings.length } } : {}),
        },
        blocks,
      })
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
      { kind: 'fields', rows: [read(r, now), ...cut(r.truncated)] },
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
        description:
          'Only these object kinds, as the KIND column names them, e.g. table, view, function, index, policy, trigger, column, constraint.',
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
      ...(i.flags['kinds'] === undefined ? {} : { kinds: objectKinds(i.flags['kinds']) }),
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
      revealCell(o.schema),
      revealCell(o.signature === null ? o.name : `${o.name}${o.signature}`),
      o.parent === null ? '-' : revealCell(o.parent),
    ],
    empty: 'Nothing matches. A kind the server does not know matches nothing either.',
  }),
  listCommand({
    path: ['drift', 'list'],
    summary: 'Past drift checks of a target, newest first.',
    description:
      'Only "clean" and "drifted" compared the schema. "incomplete": a part could not be read. "no baseline": there was nothing to compare with. "not comparable": another PostgreSQL major version or canonical form. GENERATION tells the copies of a database apart: a check of an earlier one says nothing about the present one.',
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
      { title: 'GENERATION', align: 'right' },
      { title: 'STATUS' },
      { title: 'DRIFTED', align: 'right' },
      { title: 'UNMANAGED', align: 'right' },
      { title: 'OPENED', align: 'right' },
      { title: 'RESOLVED', align: 'right' },
      { title: 'ERROR', flexible: true },
    ],
    row: (c, now) => [
      ago(c.finishedAt, now),
      c.requestedBy.kind === 'schedule' ? 'schedule' : c.requestedBy.identityId,
      String(c.generation),
      c.status.replaceAll('_', ' '),
      // Only a check that compared something counted anything.
      ...(c.status === 'clean' || c.status === 'drifted'
        ? [c.counts.drifted, c.counts.unmanaged, c.counts.opened, c.counts.resolved].map(String)
        : ['-', '-', '-', '-']),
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
    // Blanks are no reason.
    body: (i) => (flag(i, 'reason') === undefined ? {} : { reason: flag(i, 'reason')?.trim() }),
    file: false,
    examples: ['exponetdb drift accept fnd_01… --reason "Index added by hand during the incident"'],
  }),
]
