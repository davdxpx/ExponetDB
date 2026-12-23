import type {
  AuditChain,
  Fleet,
  InstallationHealth,
  NodeCertificates,
  RetirementPreflight,
} from '@exponetdb/sdk'
import { arg, listCommand, showCommand } from '../cli/reads.ts'
import type { CommandSpec } from '../cli/types.ts'
import { ago, dash, plural, toneOf, until } from '../output/format.ts'
import type { Block, Tone } from '../output/model.ts'
import { revealCell } from '../output/text.ts'

/**
 * Reads of the installation as a whole, as the Web App's Overview, Certificates, Audit and removal
 * sections show them. What the server could not read or count in full says so: a part without an
 * answer is never a zero, and a component nobody observed is never healthy.
 */
const NODES = ['nodes.read']

const words = (code: string): string => code.replaceAll('_', ' ')
const count = (n: number, noun: string): string => `${n} ${n === 1 ? noun : plural(noun)}`
const text = (tone: Tone, ...lines: string[]): Block => ({ kind: 'text', tone, lines })

type Counted = { readonly lowerBound: boolean; readonly observedAt: string }

/** A count as the server vouches for it: "at least" when something was capped or not read. */
const exactly = (n: number, part: Counted): string => `${part.lowerBound ? 'at least ' : ''}${n}`

type Row = readonly [string, string]

/** One row for each part that is not zero, so that a narrow terminal cuts none of them away. */
function parts(counts: Readonly<Record<string, number>>, part: Counted): Row[] {
  const some = Object.entries(counts).filter(([, n]) => n > 0)
  if (some.length > 0) return some.map(([name, n]) => [`  ${words(name)}`, exactly(n, part)])
  return [['  none', part.lowerBound ? 'as far as counted; the count is not complete' : '-']]
}

function overview(f: Fleet, now: number): Block[] {
  const { targets, findings, operations } = f
  const section = (title: string, rows: readonly Row[]): Block => ({
    kind: 'fields',
    rows: [[title, ''], ...rows],
  })
  const unread = (reason: string): Row[] => [['  not shown', words(reason)]]
  const read = (part: { readonly source: string; readonly observedAt: string }): Row => [
    '  read',
    `${part.source}, ${ago(part.observedAt, now)}`,
  ]
  return [
    section('Databases', [
      ['  all', exactly(targets.total, targets)],
      ['  production', exactly(targets.byTier.prod, targets)],
      ...(targets.total === 0 ? [] : parts(targets.byHealth, targets)),
      [
        '  oldest health sample',
        targets.oldestSampleAt === null ? 'never sampled' : ago(targets.oldestSampleAt, now),
      ],
      ...(targets.decommissioned === 0
        ? []
        : [['  decommissioned, not counted above', String(targets.decommissioned)] as const]),
      read(targets),
    ]),
    section(
      'Open findings',
      findings.available
        ? [
            ...parts(
              {
                critical: findings.bySeverity.critical,
                warning: findings.bySeverity.warning,
                info: findings.bySeverity.info,
              },
              findings,
            ),
            read(findings),
          ]
        : unread(findings.reason),
    ),
    section(
      'Operations',
      operations.available
        ? [
            ...parts(
              {
                needs_attention: operations.needs_attention,
                needs_reconciliation: operations.needs_reconciliation,
                awaiting_approval: operations.awaiting_approval,
                running: operations.running,
                'queued or verifying for over 30 minutes': operations.slow,
                'failed in the last two days': operations.failed_recently,
                'did not pass the check in the last two days':
                  operations.verification_failed_recently,
              },
              operations,
            ),
            read(operations),
          ]
        : unread(operations.reason),
    ),
    text('muted', 'Counts hold only what you may read.'),
  ]
}

/** The names the Web App gives the parts of ExponetDB. */
const COMPONENTS: Readonly<Record<string, string>> = {
  control_store: 'ExponetDB’s own database',
  workers: 'Workers that carry out changes',
  maintenance: 'Regular tasks',
  samplers: 'Health measurements',
  data_reads: 'Reading data',
  gateway: 'Connection to the agents',
  keyring: 'Encryption keys',
  audit_chain: 'Audit log',
  control_store_volume: 'Disk of ExponetDB’s own database',
}
const componentName = (code: string): string =>
  Object.hasOwn(COMPONENTS, code) ? (COMPONENTS[code] ?? code) : words(code)

function installationHealth(h: InstallationHealth, now: number): Block[] {
  const unobserved = h.unobserved ?? []
  const because = h.components.filter(
    (c) => c.state !== 'operational' || (c.reasons ?? []).length > 0,
  )
  const why = (c: (typeof because)[number]): string =>
    (c.reasons ?? []).map(words).join(', ') || 'the server names no reason'
  return [
    {
      kind: 'status',
      word: h.state,
      tone: h.state === 'operational' ? 'ok' : toneOf(h.state),
      text:
        unobserved.length === 0
          ? 'the worst state of all parts'
          : 'the worst state of the parts that were observed',
    },
    {
      kind: 'table',
      columns: [{ title: 'PART' }, { title: 'STATE' }, { title: 'OBSERVED' }],
      rows: h.components.map((c) => [
        componentName(c.component),
        c.state,
        `${c.source}, ${ago(c.observedAt, now)}`,
      ]),
      empty: 'The server listed no component.',
    },
    ...(because.length === 0
      ? []
      : [text('info', ...because.map((c) => `${componentName(c.component)}: ${why(c)}`))]),
    ...(unobserved.length === 0
      ? []
      : [
          text(
            'warn',
            'Not observed, so nothing is known about:',
            ...unobserved.map((u) => `  ${componentName(u.component)} (${words(u.reason)})`),
          ),
        ]),
  ]
}

const AUTHORITIES: Readonly<Record<string, string>> = {
  root_ca: 'Agent root CA',
  issuing_ca: 'Agent issuing CA',
  gateway_server_ca: 'Gateway server CA',
  postgres_ca: 'PostgreSQL CA',
}
const authority = (role: string): string =>
  Object.hasOwn(AUTHORITIES, role) ? (AUTHORITIES[role] ?? role) : words(role)

const CERTIFICATES_NOT_KNOWN: Readonly<Record<string, string>> = {
  gateway_leaf:
    'The gateway’s TLS certificate: minted in memory for 72 hours and recorded nowhere.',
  external_server_certificates:
    'Server certificates of external clusters: ExponetDB does not connect to them to read them.',
}

/** A node renews its certificate at 48 of its 72 hours: under a day left, a renewal was missed. */
function renewalMissed(at: string, now: number): boolean {
  const left = Date.parse(at) - now
  return left > 0 && left < 86_400_000
}

const late = (v: NodeCertificates, now: number) =>
  v.nodes.filter((n) => renewalMissed(n.certificateExpiresAt, now))

/** The codes with which a check found that the chain does not hold. */
const CHAIN_BROKEN: ReadonlySet<string> = new Set([
  'anchor_missing',
  'checkpoint_mismatch',
  'sequence_gap',
  'prev_hash_mismatch',
  'not_canonical',
  'invalid_event',
  'columns_mismatch',
  'hash_mismatch',
])

type Run = AuditChain['workerVerification']['full']
type Verdict = 'broken' | 'copies_missing' | 'worker_failed' | AuditChain['verification']['status']

/**
 * This read starts at the latest checkpoint, so it says nothing about what lies before it: what the
 * last checks of the worker found comes first, and one that failed for another reason proved
 * nothing.
 */
function chainVerdict(c: AuditChain): Verdict {
  if (c.verification.status === 'broken') return 'broken'
  const failed = [c.workerVerification.full, c.workerVerification.incremental]
    .filter((run) => run?.outcome === 'failed')
    .map((run) => run?.reason ?? '')
  if (failed.some((reason) => CHAIN_BROKEN.has(reason))) return 'broken'
  if (failed.includes('checkpoint_copy_missing')) return 'copies_missing'
  return failed.length > 0 ? 'worker_failed' : c.verification.status
}

const chainFailed = (c: AuditChain): boolean =>
  ['broken', 'copies_missing', 'worker_failed'].includes(chainVerdict(c))

function runText(run: Run, now: number): string {
  if (run === null) return 'not run yet'
  const outcome =
    run.outcome === null
      ? 'no outcome yet'
      : `${run.outcome}${run.reason === null ? '' : ` (${words(run.reason)})`}`
  const failures = run.consecutiveFailures > 1 ? `, ${run.consecutiveFailures} times in a row` : ''
  return `${outcome}${failures}${run.finishedAt === null ? '' : `, ${ago(run.finishedAt, now)}`}, next ${until(run.nextRunAt, now, 'due')}`
}

function checkedText(v: AuditChain['verification']): string {
  switch (v.status) {
    case 'broken':
      return `the chain does not hold at sequence ${v.failingSeq}: ${words(v.reason)}`
    case 'verified':
      return v.scope === 'full'
        ? `the whole chain, ${count(v.verifiedEvents, 'event')} through sequence ${v.throughSeq}`
        : `from the latest checkpoint, ${count(v.verifiedEvents, 'event')}, sequence ${v.fromSeq} through ${v.throughSeq}`
    case 'not_verified':
      if (v.reason === 'too_many_events') {
        return `${v.eventsSinceAnchor} events ${v.anchorCheckpointSeq === null ? 'and no checkpoint yet' : 'since the latest checkpoint'}, this read checks at most ${v.limit}; the worker checks hourly and daily`
      }
      return v.reason === 'empty_chain' ? 'the audit log has no events yet' : words(v.reason)
  }
}

function chainHeadline(c: AuditChain): Block {
  const verdict = chainVerdict(c)
  const line = (word: string, tone: Tone, what: string): Block => ({
    kind: 'status',
    word,
    tone,
    text: what,
  })
  switch (verdict) {
    case 'broken':
      return line(
        'broken',
        'error',
        c.verification.status === 'broken'
          ? checkedText(c.verification)
          : 'the last check of the worker found that the chain does not hold',
      )
    case 'copies_missing':
      return line(
        'copies missing',
        'error',
        'the last check of the worker missed off-host copies of checkpoints',
      )
    case 'worker_failed':
      return line('not proven', 'warn', 'the last check of the worker failed')
    case 'verified':
      return line('verified', 'ok', checkedText(c.verification))
    case 'not_verified':
      return line('not verified', 'warn', checkedText(c.verification))
  }
}

function auditChain(c: AuditChain, now: number): Block[] {
  const checkpoint = c.checkpoints[0]
  return [
    chainHeadline(c),
    text('info', `Checked now: ${words(c.verification.status)}, ${checkedText(c.verification)}`),
    {
      kind: 'fields',
      rows: [
        ...(c.verification.status === 'not_verified'
          ? []
          : [['Checked', ago(c.verification.verifiedAt, now)] as const]),
        [
          'Newest event',
          c.head === null ? 'none yet' : `sequence ${c.head.seq}, ${ago(c.head.occurredAt, now)}`,
        ],
        [
          'Latest checkpoint',
          checkpoint === undefined
            ? 'none yet'
            : `sequence ${checkpoint.seq}, ${ago(checkpoint.createdAt, now)}`,
        ],
        ['Read', `${c.source}, ${ago(c.observedAt, now)}`],
      ],
    },
    // As text: a line with a reason and its times must not be cut on a narrow terminal.
    text(
      'info',
      'The worker:',
      `  Full check (daily): ${runText(c.workerVerification.full, now)}`,
      `  Incremental check (hourly): ${runText(c.workerVerification.incremental, now)}`,
      `  Export: ${runText(c.exports.task, now)}`,
    ),
    {
      kind: 'table',
      columns: [
        { title: 'OFF-HOST EXPORT' },
        { title: 'STATE' },
        { title: 'THROUGH', align: 'right' },
        { title: 'LAST EXPORT' },
        { title: 'PENDING CHECKPOINTS', align: 'right' },
      ],
      rows: c.exports.sinks.map((s) => [
        s.kind,
        words(s.state),
        s.lastExportedSeq === null ? '-' : String(s.lastExportedSeq),
        s.lastExportedAt === null ? 'never' : ago(s.lastExportedAt, now),
        String(s.pendingCheckpoints),
      ]),
      empty: 'No exporter ever recorded an export.',
    },
  ]
}

/** States of a job that ended without a result anybody could know. */
const ENDED_WITHOUT_RESULT = new Set(['expired', 'canceled', 'outcome_unknown'])

type Kind = RetirementPreflight['blockers'][number]['kind']
/** What is resolved first comes first, and how, as on the Web App's page. */
const BLOCKERS: Readonly<Record<Kind, string>> = {
  operation: 'Let it finish, or cancel it: exponetdb operation cancel <operation>',
  database:
    'Decommission the target on each database (exponetdb target decommission <target>), then retire the record (exponetdb cluster database retire). The database on the cluster is not touched.',
  credential: 'Wait until the worker has verified the submission.',
  node_job:
    'Wait for the job to finish. A job whose outcome is unknown needs a look at the node first.',
  cluster: 'Remove each cluster first: exponetdb cluster remove <cluster>',
  node: 'Revoke the node and then decommission it. A revoked node still blocks.',
  enrollment_token: 'Wait until the token expires (at most 30 minutes).',
  endpoint: 'Active endpoints are retired with the cluster.',
}
const ORDER = Object.keys(BLOCKERS)

const BACKUPS: Readonly<Record<string, string>> = {
  not_installed: 'no backup engine records anything yet',
  none: 'the backup engine holds no binding to it',
  blocking: 'the backup engine still binds backups to it',
  unknown: 'the backup engine could not tell; the removal is refused until it can',
}

function removal(p: RetirementPreflight, now: number): Block[] {
  const backups = p.providers.find((x) => x.provider === 'backups')
  const blockers = [...p.blockers].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
  return [
    {
      kind: 'status',
      word: p.verdict === 'can_plan' ? 'nothing blocks' : p.verdict,
      tone: p.verdict === 'can_plan' ? 'ok' : p.verdict === 'blocked' ? 'warn' : 'info',
      text:
        p.verdict === 'can_plan'
          ? 'the plan and its apply check again'
          : p.verdict === 'retired'
            ? `this ${p.subject.kind} is already removed from ExponetDB`
            : blockers.length > 0
              ? 'resolve this first, from top to bottom'
              : 'see Backups below',
    },
    ...blockers.flatMap((g): Block[] => [
      text('warn', `${count(g.total, words(g.kind))}: ${BLOCKERS[g.kind]}`),
      {
        kind: 'table',
        columns: [
          { title: 'ID' },
          { title: 'STATE' },
          ...(g.kind === 'database' ? [{ title: 'TARGET' }] : []),
          { title: 'NAME', flexible: true },
        ],
        rows: g.items.map((i) => [
          i.id,
          words(i.state),
          ...(g.kind === 'database' ? [i.targetId ?? 'on no target'] : []),
          i.label === null ? '-' : revealCell(i.label),
        ]),
        empty: 'The server lists none of them.',
      },
      ...(g.total > g.items.length
        ? [text('warn', `And ${g.total - g.items.length} more not listed here.`)]
        : []),
    ]),
    ...((backups?.dependencies ?? []).length === 0
      ? []
      : [
          {
            kind: 'table' as const,
            columns: [
              { title: 'BACKUP RECORD' },
              { title: 'ID' },
              { title: 'STATE' },
              { title: 'WHY' },
            ],
            rows: (backups?.dependencies ?? []).map((d) => [
              words(d.kind),
              dash(d.id),
              words(d.state),
              words(d.reason),
            ]),
          },
        ]),
    ...(p.verdict === 'retired'
      ? []
      : [
          text(
            'info',
            `Backups: ${BACKUPS[backups?.state ?? 'unknown'] ?? words(backups?.state ?? 'unknown')}.`,
            `Retired with it: ${p.retiredWith.map((g) => count(g.total, words(g.kind))).join(', ') || 'nothing'}.`,
          ),
        ]),
    {
      kind: 'fields',
      rows: [
        ['Stays as history', count(p.kept.retiredChildren, 'retired record')],
        ['Read', `${p.source}, ${ago(p.observedAt, now)}`],
      ],
    },
  ]
}

export const installationCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['overview'],
    summary: 'All databases, open findings and operations of the installation in numbers.',
    description:
      'Counts only what you may read. "At least" marks a count that is not complete; a part you may not read says so and is never zero.',
    group: 'general',
    action: 'fleet.get',
    scopes: ['targets.read'],
    output: 'Fleet',
    title: 'overview',
    operation: 'getFleet',
    params: () => ({}),
    view: overview,
    next: () => ['exponetdb installation health', 'exponetdb backup overview'],
  }),
  showCommand({
    path: ['installation', 'health'],
    summary: 'How ExponetDB itself is doing, part by part (not the health of a database).',
    group: 'general',
    action: 'installation.health.get',
    scopes: NODES,
    output: 'InstallationHealth',
    title: 'installation health',
    operation: 'getInstallationHealth',
    params: () => ({}),
    view: installationHealth,
  }),
  showCommand({
    path: ['certificate', 'list'],
    summary: 'Certificate authorities and when the certificates of nodes and PostgreSQL expire.',
    description:
      'Never a key or a certificate itself. The expiry of a PostgreSQL server certificate is what the agent last reported.',
    group: 'node',
    action: 'node.certificate.list',
    scopes: NODES,
    output: 'NodeCertificates',
    title: 'certificates',
    operation: 'listNodeCertificates',
    params: () => ({}),
    view: (v, now) => [
      {
        kind: 'table',
        columns: [
          { title: 'AUTHORITY' },
          { title: 'EXPIRES' },
          { title: 'SUBJECT', flexible: true },
        ],
        rows: v.authorities.map((a) => [
          authority(a.role),
          Date.parse(a.notBefore) > now
            ? `NOT VALID YET, ${until(a.notBefore, now)}`
            : until(a.notAfter, now),
          revealCell(a.subjectCommonName),
        ]),
        empty: 'ExponetDB holds no certificate authority yet.',
      },
      ...(v.authorities.length === 0
        ? []
        : [
            text(
              'info',
              'SHA-256 fingerprints:',
              ...v.authorities.map((a) => `  ${authority(a.role)}: ${a.fingerprint}`),
            ),
          ]),
      ...(v.notRecorded.length === 0
        ? []
        : [
            text(
              'warn',
              ...v.notRecorded.map((n) => `${authority(n.role)}: ${words(n.reason)} yet.`),
            ),
          ]),
      {
        kind: 'table',
        columns: [
          { title: 'NODE' },
          { title: 'STATE' },
          { title: 'EXPIRES' },
          { title: 'CERTIFICATE' },
        ],
        rows: v.nodes.flatMap((n) => [
          [n.nodeId, words(n.state), until(n.certificateExpiresAt, now), 'of the node'],
          ...n.serverCertificates.map((s) => [
            n.nodeId,
            words(n.state),
            until(s.expiresAt, now),
            `PostgreSQL ${revealCell(s.localName)}`,
          ]),
        ]),
        empty: 'No node can connect, so no node certificate is listed.',
      },
      ...(late(v, now).length === 0
        ? []
        : [
            text(
              'warn',
              'Under a day left, so a renewal was missed:',
              ...late(v, now).map((n) => `  ${n.nodeId}`),
            ),
          ]),
      ...(v.nodesTruncated
        ? [text('warn', `Only the first ${v.nodes.length} nodes are listed.`)]
        : []),
      ...(v.notKnown.length === 0
        ? []
        : [
            text(
              'muted',
              'Not known to ExponetDB:',
              ...v.notKnown.map(
                (n) => `  ${CERTIFICATES_NOT_KNOWN[n.subject] ?? `${words(n.subject)}.`}`,
              ),
            ),
          ]),
      {
        kind: 'fields',
        rows: [['Read', `${v.source}, ${ago(v.observedAt, now)}`]],
      },
    ],
  }),
  listCommand({
    path: ['node', 'jobs'],
    summary: 'Recent jobs of a node, newest first: what it reported, and whether that was proven.',
    description:
      'The reported outcome is the node’s word. It counts only when the signature of the result was verified.',
    group: 'node',
    args: [{ name: 'node', description: 'The node id.', required: true }],
    action: 'node.job.list',
    scopes: NODES,
    output: 'NodeJobList',
    title: 'node jobs',
    operation: 'listNodeJobs',
    noun: 'job',
    params: (i) => ({ nodeId: arg(i, 'node') }),
    columns: [
      { title: 'JOB' },
      { title: 'CAPABILITY' },
      { title: 'STATE' },
      { title: 'REPORTED' },
      { title: 'SIGNATURE' },
      { title: 'CREATED' },
      { title: 'FINISHED' },
      { title: 'OPERATION' },
    ],
    row: (j, now) => [
      j.id,
      `${j.capability}@${j.capabilityMajor}`,
      words(j.state),
      j.outcome ?? (ENDED_WITHOUT_RESULT.has(j.state) ? 'not known' : 'no result yet'),
      j.outcome === null
        ? '-'
        : j.resultVerified === null
          ? 'not judged yet'
          : j.resultVerified
            ? 'verified'
            : 'DID NOT VERIFY',
      ago(j.createdAt, now),
      ago(j.finishedAt, now),
      j.operationId,
    ],
    empty: 'This node has run no job yet.',
  }),
  showCommand({
    path: ['audit', 'chain'],
    summary: 'Whether the audit log is whole: checked now, and by the last checks of the worker.',
    description:
      'Ends with exit code 1 when the chain does not hold, copies of its checkpoints are missing, or the last check of the worker failed. "Not verified" is neither whole nor broken.',
    group: 'access',
    action: 'audit.chain.get',
    scopes: ['audit.read'],
    output: 'AuditChain',
    title: 'audit chain',
    operation: 'getAuditChain',
    params: () => ({}),
    view: auditChain,
    failed: chainFailed,
  }),
  showCommand({
    path: ['server', 'remove-check'],
    summary: 'What blocks removing a server from ExponetDB now; changes nothing.',
    group: 'registry',
    args: [{ name: 'server', description: 'A server id (srv_…).', required: true }],
    action: 'registry.server.retirement.get',
    scopes: ['registry.manage'],
    output: 'RetirementPreflight',
    title: 'remove server',
    operation: 'getServerRetirement',
    params: (i) => ({ serverId: arg(i, 'server') }),
    view: removal,
    next: (p) => (p.verdict === 'can_plan' ? [`exponetdb server remove ${p.subject.id}`] : []),
  }),
  showCommand({
    path: ['cluster', 'remove-check'],
    summary: 'What blocks removing a cluster from ExponetDB now; changes nothing.',
    group: 'registry',
    args: [{ name: 'cluster', description: 'A cluster id (cls_…).', required: true }],
    action: 'registry.cluster.retirement.get',
    scopes: ['registry.manage'],
    output: 'RetirementPreflight',
    title: 'remove cluster',
    operation: 'getClusterRetirement',
    params: (i) => ({ clusterId: arg(i, 'cluster') }),
    view: removal,
    next: (p) => (p.verdict === 'can_plan' ? [`exponetdb cluster remove ${p.subject.id}`] : []),
  }),
]
