import type { Operation, PlanView } from '@exponetdb/sdk'
import { dash, toneOf } from './format.ts'
import type { Block } from './model.ts'
import { nodeChangeBlocks } from './node-plans.ts'
import { planWords } from './plan-words.ts'
import { storedPreviewBlocks } from './restore-preview.ts'

/**
 * The plan and operation views every command shares
 * ([`15-cli/README.md` §6](../../../../exponetdb-docs/15-cli/README.md#6-watching-operations)).
 * Nothing here decides: the decision, requirements, outcomes and next
 * action are the server's; the view only arranges them. A failed
 * verification is never shown as a success.
 */
type Json = unknown

function obj(v: Json): Record<string, Json> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, Json>)
    : undefined
}

const str = (v: Json): string | undefined => (typeof v === 'string' ? v : undefined)

function requirementLine(r: PlanView['requirements'][number]): string {
  switch (r.kind) {
    case 'approval':
      return `${r.count} human approval${r.count === 1 ? '' : 's'} for the exact plan hash (plans.approve)`
    case 'reauth':
      return `a fresh re-authentication (within ${r.withinSeconds}s) of the person who applies`
    case 'backup':
      return `a verified backup newer than ${r.newerThan}`
    case 'maintenance_window':
      return `the maintenance window ${r.windowId}`
    case 'break_glass':
      return `break-glass for ${r.rules.join(', ')}`
  }
}

function decisionText(p: PlanView): string {
  if (p.decision === 'allow') return 'allowed'
  if (p.decision === 'deny') return 'denied'
  return p.requirements.some((r) => r.kind === 'approval')
    ? 'approval required'
    : 'requirements apply'
}

const KIND_TITLES: Record<string, string> = {
  'migration.apply': 'Migration plan',
  'migration.resume': 'Migration resume plan',
  'migration.give_up': 'Plan giving a migration up',
  'migration.rollback': 'Migration rollback plan',
  'migration.import.replay': 'Legacy import analysis plan',
  'migration.baseline': 'Baseline plan',
}

export function planTitle(p: Pick<PlanView, 'kind' | 'id'>): string {
  return `${KIND_TITLES[p.kind] ?? `Plan ${p.kind}`} · ${p.id}`
}

/** The migration rows of a migration plan's content, when it has them. */
function migrationRows(p: PlanView): Block[] {
  const content = obj(p.change?.content)
  const analysis = obj(p.change?.analysis)
  const list = content?.['migrations']
  const migrations: Json[] = Array.isArray(list) ? list : []
  if (migrations.length === 0 || p.kind === GIVE_UP) return []
  const perList = analysis?.['perMigration']
  const per: Json[] = Array.isArray(perList) ? perList : []
  const rows = migrations.map((m, i) => {
    const mo = obj(m) ?? {}
    const a = obj(per[i]) ?? {}
    const lock = str(a['lockSeverity']) ?? str(obj(a['locks'])?.['strongest']) ?? '-'
    return [
      `${dash(str(mo['migrationId']))}_${dash(str(mo['name']))}`,
      dash(str(mo['checksum'])),
      typeof mo['verifyChecks'] === 'number' ? `${mo['verifyChecks']} checks` : '-',
      mo['transactional'] === false ? 'nontransactional' : 'transactional',
      lock,
    ]
  })
  return [
    {
      kind: 'table',
      columns: [
        { title: 'MIGRATION', flexible: true },
        { title: 'APPLY CHECKSUM', flexible: true },
        { title: 'VERIFY' },
        { title: 'MODE' },
        { title: 'LOCK' },
      ],
      rows,
    },
  ]
}

const GIVE_UP = 'migration.give_up'

/** What a give-up plan leaves, drops and cannot prove (statements counted from 1, as in the Web App). */
function giveUpBlocks(p: PlanView): Block[] {
  if (p.kind !== GIVE_UP) return []
  const content = obj(p.change?.content)
  const giveUp = obj(content?.['giveUp'])
  const count = giveUp?.['finishedCount']
  const list = giveUp?.['finished']
  const migration = Array.isArray(content?.['migrations'])
    ? obj(content['migrations'][0])
    : undefined
  if (giveUp === undefined || typeof count !== 'number' || !Array.isArray(list)) {
    return [
      {
        kind: 'text',
        lines: [
          'What stays and what is dropped cannot be read from this plan. Do not apply it before you have looked at it (--json).',
        ],
      },
    ]
  }
  const statement = (value: Json | undefined): string => {
    const s = obj(value)
    const index = s?.['statementIndex']
    return `${typeof index === 'number' ? index + 1 : '?'} (${dash(str(s?.['kind']))})`
  }
  const index = (value: Json | undefined): string | undefined => {
    const i = obj(value)
    return i === undefined ? undefined : `${dash(str(i['schema']))}.${dash(str(i['name']))}`
  }
  const stopped = obj(giveUp['stopped'])
  const kept = index(stopped?.['invalidIndex'])
  const shown = list.slice(0, 10).map(statement)
  const more = count - shown.length
  const all = giveUp['statements']
  const never = typeof all === 'number' ? all - count - (stopped === undefined ? 0 : 1) : 0
  return [
    {
      kind: 'fields',
      rows: [
        ['Migration', `${dash(str(migration?.['migrationId']))}_${dash(str(migration?.['name']))}`],
        [
          'Stays',
          count === 0
            ? 'no statement had finished'
            : `${count === 1 ? 'statement' : 'statements'} ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
        ],
        ...(kept === undefined
          ? []
          : [
              ['Stays invalid', `index ${kept} (drop it with your next migration)`] as [
                string,
                string,
              ],
            ]),
        ['Is dropped', index(giveUp['cleanup']) ?? 'nothing'],
        ...(stopped === undefined
          ? []
          : [['Stopped at', `statement ${statement(stopped)}`] as [string, string]]),
        ...(never > 0
          ? [['Never ran', `${never} later statement${never === 1 ? '' : 's'}`] as [string, string]]
          : []),
      ],
    },
    ...(stopped !== undefined && stopped['nothingElseLeft'] !== true
      ? [
          {
            kind: 'text',
            lines: [
              'Whether the stopped statement left something behind cannot be proven. Look at the target before you apply this plan; what you find there stays.',
            ],
          } as Block,
        ]
      : []),
  ]
}

function migrationFacts(p: PlanView): [string, string][] {
  const content = obj(p.change?.content)
  const facts = obj(content?.['facts'])
  if (facts === undefined) return []
  const list = content?.['migrations']
  const migrations = Array.isArray(list) ? list.length : 0
  const execution = obj(content?.['execution'])
  return [
    [
      'Content',
      `${migrations} bundle${migrations === 1 ? '' : 's'} · ${dash(str(execution?.['mode']))}`,
    ],
    ['Compatibility', dash(str(facts['compatibility']))],
    ['Evidence', dash(str(facts['evidence']))],
    ['Lineage', dash(str(facts['lineage']))],
  ]
}

export function planBlocks(p: PlanView): Block[] {
  const blocks: Block[] = []
  const words = planWords(p)
  if (words.length > 0) blocks.push({ kind: 'text', lines: words })
  blocks.push({
    kind: 'fields',
    rows: [
      [
        'Target',
        p.subject.targetPath ??
          p.subject.targetId ??
          p.subject.clusterId ??
          p.subject.nodeId ??
          'installation',
      ],
      ['Tier', p.subject.tier],
      ['Kind', `${p.kind} (${p.class})`],
      ['State', p.state],
      ['Decision', decisionText(p)],
      ['Expires', p.expiresAt],
      ['Plan hash', p.planHash],
      ...migrationFacts(p),
      ...(p.approvals.required > 0
        ? [['Approvals', `${p.approvals.given} of ${p.approvals.required}`] as [string, string]]
        : []),
      ...(p.overriddenRules.length > 0
        ? [['Overridden', p.overriddenRules.join(', ')] as [string, string]]
        : []),
    ],
  })
  blocks.push(...migrationRows(p))
  blocks.push(...giveUpBlocks(p))
  // The change of a node plan (TC-001): what a person judges before applying it.
  blocks.push(...nodeChangeBlocks(p))
  // What a recovery would leave out, measured when it was planned.
  blocks.push(...storedPreviewBlocks(p))
  const failing = (p.policyRules ?? []).filter(
    (r) => r.result !== 'pass' && r.result !== 'not_applicable',
  )
  if (failing.length > 0) {
    blocks.push({
      kind: 'table',
      columns: [
        { title: 'RULE' },
        { title: 'RESULT' },
        { title: 'SEVERITY' },
        { title: 'MESSAGE', flexible: true },
      ],
      rows: failing.map((r) => [r.id, r.result, r.severity, r.message]),
    })
  }
  if (p.requirements.length > 0) {
    blocks.push({
      kind: 'text',
      lines: p.requirements.map((r) => `Required: ${requirementLine(r)}`),
    })
  }
  return blocks
}

/** What to run next for a plan in its current state. */
export function planNext(p: PlanView): string[] {
  if (p.state !== 'active') return []
  if (p.decision === 'deny') {
    const remediations = (p.policyRules ?? []).flatMap((r) =>
      r.remediation === undefined ? [] : [r.remediation],
    )
    return remediations.length > 0 ? remediations : ['Fix the denying rule, then plan again.']
  }
  return [`exponetdb plan apply ${p.id} --wait`]
}

const OUTCOME_WORDS: Record<Operation['state'], string> = {
  awaiting_approval: 'Awaiting approval',
  queued: 'Queued',
  running: 'Running',
  verifying: 'Verifying',
  needs_reconciliation: 'Reconciling the outcome',
  needs_attention: 'Needs attention',
  succeeded: 'Succeeded (applied and verified)',
  failed: 'Failed',
  verification_failed: 'Verification failed',
  canceled: 'Canceled',
}

export function operationBlocks(o: Operation): Block[] {
  const blocks: Block[] = [
    {
      kind: 'status',
      word:
        o.kind === GIVE_UP && o.state === 'succeeded'
          ? 'Succeeded (given up and verified)'
          : OUTCOME_WORDS[o.state],
      tone: toneOf(o.state),
    },
    {
      kind: 'fields',
      rows: [
        // Between two pieces the stored outcome is still `not_started`, although rows are changed.
        [
          'Apply',
          o.run === undefined ? o.applyOutcome : o.run.state === 'paused' ? 'paused' : 'running',
        ],
        ['Verification', o.verificationOutcome],
        [
          'Target',
          o.subject.targetPath ??
            o.subject.targetId ??
            o.subject.clusterId ??
            o.subject.nodeId ??
            'installation',
        ],
        ['Tier', o.subject.tier],
        ['Plan', o.planId],
        ...(o.errorCode === null ? [] : [['Error', o.errorCode] as [string, string]]),
        ...(o.waitingFor === null
          ? []
          : [['Waiting for', o.waitingFor.operationId] as [string, string]]),
        ...(o.approvalUrl === null ? [] : [['Approve at', o.approvalUrl] as [string, string]]),
        ['Updated', o.updatedAt],
        ...(o.observedAt === undefined ? [] : [['Observed', o.observedAt] as [string, string]]),
      ],
    },
  ]
  blocks.push(...runBlocks(o))
  if (o.steps.length > 0) {
    blocks.push({
      kind: 'table',
      columns: [{ title: 'STEP' }, { title: 'STATE' }, { title: 'STARTED' }, { title: 'FINISHED' }],
      rows: o.steps.map((s) => [s.name, s.state, dash(s.startedAt), dash(s.finishedAt)]),
    })
  }
  if (o.migrations !== undefined && o.migrations.length > 0) {
    blocks.push({
      kind: 'table',
      columns: [
        { title: 'MIGRATION', flexible: true },
        { title: 'APPLY' },
        { title: 'VERIFY' },
        { title: 'STATEMENT', align: 'right' },
        { title: 'ERROR' },
      ],
      rows: o.migrations.map((m) => [
        `${m.migrationId}_${m.name}`,
        m.applyOutcome,
        m.verificationOutcome,
        m.statementIndex === null ? '-' : String(m.statementIndex),
        m.errorCode ?? m.sqlstate ?? '-',
      ]),
    })
    const gates = o.migrations.flatMap((m) =>
      m.gate === undefined
        ? []
        : [
            `${m.migrationId}: the ${m.gate.layer} gate failed ${m.gate.failed} of ${m.gate.checks} assertions; first: ${m.gate.first}`,
          ],
    )
    if (gates.length > 0) blocks.push({ kind: 'text', lines: gates, tone: 'warn' })
  }
  blocks.push(...verificationFailureBlocks(o.verifications ?? []))
  blocks.push(...approvalBlocks(o))
  const notes = operationNotes(o)
  if (notes.length > 0)
    blocks.push({ kind: 'text', lines: notes, tone: o.state === 'succeeded' ? 'muted' : 'warn' })
  return blocks
}

type VerificationRun = NonNullable<Operation['verifications']>[number]
type RunFailure = NonNullable<VerificationRun['structural']['failures']>[number]

/** How many failing expectations the human output lists per run (the JSON has up to 200). */
const FAILURES_LISTED = 20

/**
 * What a verification run found failing (Part A follow-up 3, F2): one line
 * per run that did not pass or excused something, then its failing
 * expectations, the open ones first, excused ones marked.
 */
export function verificationFailureBlocks(
  runs: readonly Pick<
    VerificationRun,
    'verificationId' | 'migrationId' | 'status' | 'structural' | 'runtime' | 'engine'
  >[],
): Block[] {
  const blocks: Block[] = []
  for (const v of runs) {
    const layers = [v.structural, v.runtime, v.engine]
    const failures: RunFailure[] = layers.flatMap((l) => l.failures ?? [])
    const total = layers.reduce((n, l) => n + (l.failuresTotal ?? l.failures?.length ?? 0), 0)
    const excused = v.structural.excused ?? 0
    const through = v.engine.acceptedThrough
    if (v.status === 'passed' && excused === 0 && through === undefined) continue
    const engineFailure = v.engine.firstFailure
    const counts = [
      `structural ${v.structural.failed} of ${v.structural.checks} failed`,
      ...(excused > 0 ? [`${excused} excused by review decisions`] : []),
      ...(v.engine.status === 'failed'
        ? [
            `engine: ${engineFailure?.name ?? 'failed'}${engineFailure?.detail == null ? '' : ` (${engineFailure.detail})`}`,
          ]
        : []),
      ...(through === undefined
        ? []
        : [
            `schema accepted as the verified state of ${through.last} (${through.migrations} migration${through.migrations === 1 ? '' : 's'} after the baseline)`,
          ]),
      ...(v.runtime.failed > 0 ? [`runtime ${v.runtime.failed} failed`] : []),
    ]
    blocks.push({
      kind: 'text',
      lines: [
        `Verification ${v.verificationId} of ${v.migrationId}: ${v.status} (${counts.join(', ')})`,
      ],
      tone: v.status === 'passed' ? 'muted' : 'warn',
    })
    if (failures.length === 0) {
      const first = layers.find((l) => l.firstFailure !== null)?.firstFailure
      if (v.status !== 'passed' && first !== undefined && first !== null) {
        blocks.push({
          kind: 'text',
          lines: [
            `First failure: ${first.name}${first.detail === null ? '' : ` (${first.detail})`}`,
          ],
          tone: 'warn',
        })
      }
      continue
    }
    blocks.push({
      kind: 'table',
      columns: [
        { title: 'FILE', flexible: true },
        { title: 'STATEMENT', align: 'right' },
        { title: 'EXPECTED', flexible: true },
        { title: 'DIFFERS' },
        { title: 'EXCUSED' },
      ],
      rows: failures
        .slice(0, FAILURES_LISTED)
        .map((f) => [
          dash(f.file),
          f.statement === null ? '-' : String(f.statement),
          f.object,
          f.failed.join(', '),
          f.excused ? 'yes' : 'no',
        ]),
    })
    if (total > FAILURES_LISTED) {
      blocks.push({
        kind: 'text',
        lines: [
          `${total - FAILURES_LISTED} more failing expectations; --json lists the first ${Math.min(total, 200)}.`,
        ],
        tone: 'muted',
      })
    }
  }
  return blocks
}

type Run = NonNullable<Operation['run']>

const RUN_WAITS: Readonly<Record<Run['waitsFor'][number], string>> = {
  locks_refused: 'it did not get its lock in time',
  sessions_waiting: 'other sessions wait for its locks',
  standby_behind: 'a standby is behind',
  archiving_behind: 'the archiving of the change log is behind',
  connections_used: 'most connections of the server are in use',
  slower_than_before: 'the pieces have become slower',
  waiting_unknown: 'it is not known whether others wait for its locks',
  target_unavailable: 'the database does not answer',
  target_suspended: 'the database is suspended in ExponetDB',
  schema_locked: 'another change of this database has its lock',
}

const RUN_BLIND: Readonly<Record<Run['notMeasured'][number], string>> = {
  standbys: 'the standbys',
  archiving: 'the archiving',
  connections: 'the connections',
}

/** How far a run in pieces is, in one line. */
export function runLine(run: Run): string {
  const rows =
    run.rows === null
      ? 'no piece finished yet'
      : `${run.rows.toLocaleString('en-US')} rows changed${
          run.estimatedRows === null
            ? ''
            : `, the table has about ${run.estimatedRows.toLocaleString('en-US')}`
        }`
  return `${RUN_WORDS[run.state]}: ${rows}`
}

const RUN_WORDS: Readonly<Record<Run['state'], string>> = {
  running: 'Running in pieces',
  waiting: 'Resting, goes on by itself',
  pausing: 'Pausing after the piece at work',
  paused: 'Paused, goes on only when it is continued',
  stopping: 'Stopping after the piece at work',
}

/** How far a run in pieces is, and why it rests. */
function runFacts(run: Run): string[] {
  return [
    `${runLine(run)} (as of ${run.updatedAt}).`,
    ...run.waitsFor.map((w) => `It rests because ${RUN_WAITS[w] ?? w}.`),
    ...(run.notMeasured.length === 0
      ? []
      : [
          `Not readable here: ${run.notMeasured.map((n) => RUN_BLIND[n] ?? n).join(', ')}. It goes on in its smallest pieces.`,
        ]),
    ...(run.pause === null
      ? []
      : [
          run.pause.reason === 'no_progress'
            ? `It paused itself at ${run.pause.since}: no piece finished for 30 minutes.`
            : `Paused by ${run.pause.by ?? 'a person'} at ${run.pause.since}.`,
          `Not continued by ${run.pause.endsAt}, it is stopped. What is finished stays.`,
        ]),
  ]
}

/** A data change in pieces: how far it is, why it rests, and what waits for it (ADR-0049 §7). */
export function runBlocks(o: Operation): Block[] {
  const run = o.run
  if (run === undefined) return []
  const lines = [
    ...runFacts(run),
    ...(run.state === 'paused' && o.subject.tier !== 'nonprod'
      ? ['On production a person continues it in the Web App, on the page of this operation.']
      : []),
    'Finished pieces are committed: until the end, readers see old and new rows side by side.',
  ]
  const blocks: Block[] = [
    { kind: 'text', lines, tone: run.state === 'running' ? 'muted' : 'warn' },
  ]
  if (run.waiting.length > 0)
    blocks.push({
      kind: 'text',
      lines: [
        'These operations start only when this one has ended:',
        ...run.waiting.map((w) => `  ${w.operationId} (waits since ${w.since})`),
      ],
      tone: 'warn',
    })
  return blocks
}

/** For an operation that waits: the run in pieces it waits for, and how to free the database. */
export function waitsForRunBlocks(blocker: Operation): Block[] {
  if (blocker.run === undefined) return []
  const names = (blocker.migrations ?? []).map((m) => `${m.migrationId}_${m.name}`)
  return [
    {
      kind: 'text',
      lines: [
        `It waits for ${blocker.id}${names.length === 0 ? '' : `, which runs ${names.join(', ')}`} (requested at ${blocker.createdAt}).`,
        ...runFacts(blocker.run),
        `To end it early: exponetdb operation stop ${blocker.id}, then resume its migration or give it up.`,
        'Until then no other migration of this database can be planned. A pause does not free it.',
        'A migration that waits has to be planned again afterwards: its plan is bound to the state before.',
      ],
      tone: 'warn',
    },
  ]
}

/**
 * The approval round (maturation round 2, UXT-5 N2 and N10): how many approvals,
 * who decided when, and a rejection's reason. The reason is text a person wrote;
 * the renderer cleans it like every remote string and it is shown as a quote.
 */
export function approvalBlocks(o: Operation): Block[] {
  const a = o.approval
  if (a === undefined) return []
  const blocks: Block[] = [
    {
      kind: 'fields',
      rows: [
        ['Approvals', `${a.given} of ${a.required} given, ${a.outcome}`],
        ...(a.expiresAt === null ? [] : [['Decide by', a.expiresAt] as [string, string]]),
        ...(a.decisions ?? []).map(
          (d) =>
            [
              d.decision === 'approved' ? 'Approved by' : 'Rejected by',
              `${d.approverName ?? d.approverLabel} at ${d.decidedAt}`,
            ] as [string, string],
        ),
      ],
    },
  ]
  if (a.outcome === 'rejected') {
    blocks.push(
      a.reason === undefined || a.reason === null
        ? { kind: 'text', lines: ['The rejection gave no reason.'], tone: 'muted' }
        : {
            kind: 'text',
            lines: [
              'Reason given (written by the person who rejected):',
              ...a.reason.split('\n').map((l) => `  > ${l}`),
            ],
          },
    )
  }
  return blocks
}

/** Whether a resume plan and a forward fix exist for operations of this kind. */
const isMigration = (o: Operation): boolean =>
  o.kind.startsWith('migration.') || o.kind.startsWith('ledger.')

/** A server of an earlier release advises a migration for every kind: its next step is not shown. */
const migrationAdvice = (o: Operation): boolean =>
  !isMigration(o) && (o.nextAction === 'forward_fix' || o.nextAction === 'resume')

/** What became of a stopped migration that was to be given up. */
function giveUpNotes(o: Operation): string[] {
  if (o.state === 'succeeded')
    return ['The migration is given up: it is not applied, and what had finished stays.']
  if (
    o.state === 'failed' &&
    (o.applyOutcome === 'not_applied' || o.applyOutcome === 'not_started')
  )
    return ['The migration was not given up; nothing was changed.']
  return o.state === 'failed' || o.state === 'verification_failed' || o.state === 'needs_attention'
    ? ['It is not confirmed that the migration is given up. Nothing runs again by itself.']
    : []
}

/** Plain statements of what happened (never "completed" for a failed verification). */
function operationNotes(o: Operation): string[] {
  // A backup, a drill or a node change is no migration: nothing was committed or left half-way.
  const migration = isMigration(o)
  const advice =
    o.failure?.remediation === undefined ||
    // A server of an earlier release sends the text for migrations.
    /migration|verify\.sql/.test(o.failure.remediation)
      ? []
      : [o.failure.remediation]
  if (!migration && o.state === 'verification_failed')
    return [
      'It ran, but the check afterwards did not pass. Nothing was rolled back; nothing runs again by itself.',
      ...advice,
    ]
  if (
    !migration &&
    o.state === 'needs_attention' &&
    (o.applyOutcome === 'applied' || o.applyOutcome === 'partially_applied')
  )
    return [
      'It ran, but the check afterwards did not finish. Nothing runs again by itself.',
      ...advice,
    ]
  if (o.kind === GIVE_UP) return giveUpNotes(o)
  if (o.state === 'verification_failed') {
    return o.applyOutcome === 'partially_applied'
      ? ['The migration stopped part-way. Nothing was rolled back; nothing runs again by itself.']
      : ['The change was committed but its verification failed. No rollback was executed.']
  }
  if (o.state === 'failed' && o.applyOutcome === 'not_applied')
    return ['Nothing was applied (rolled back or refused).']
  if (o.state === 'needs_attention')
    return o.applyOutcome === 'applied' || o.applyOutcome === 'partially_applied'
      ? [
          'The change was applied; its verification did not finish. Nothing runs again by itself: verify again once the cause is gone.',
        ]
      : ['The outcome needs a person: nothing runs again by itself.']
  return []
}

/** What to run next for an operation, from the server's next action. */
export function operationNext(o: Operation & { readonly retryable?: boolean }): string[] {
  const inspect = `exponetdb operation show ${o.id}`
  if (migrationAdvice(o)) return [inspect]
  switch (o.nextAction) {
    case 'approve':
      return [`exponetdb approval open ${o.id}`, `exponetdb operation watch ${o.id}`]
    case 'wait':
      if (o.run?.state === 'paused')
        return [
          // On production it goes on in the Web App only.
          ...(o.subject.tier === 'nonprod' ? [`exponetdb operation continue ${o.id}`] : []),
          `exponetdb operation stop ${o.id}`,
        ]
      return [`exponetdb operation watch ${o.id}`]
    case 'inspect':
      // The server decides what can be verified again (VC-049); anything else stuck is released
      // by a person once they know what happened to the change (VC-006).
      if (o.state !== 'needs_attention') return [inspect]
      return o.retryable === true
        ? [inspect, `exponetdb operation retry-verification ${o.id}`]
        : [
            inspect,
            `exponetdb operation force-release ${o.id} --outcome <applied|not_applied|unknown> --reason "<why>"`,
          ]
    case 'resume':
      return [
        o.subject.targetId === null
          ? inspect
          : `exponetdb migration resume ${o.migrations?.find((m) => m.applyOutcome === 'partially_applied')?.migrationId ?? '<migration>'} --target ${o.subject.targetId}`,
        inspect,
      ]
    case 'forward_fix':
      return ['Review the failing check and create a forward-fix migration and plan.', inspect]
    case 'replan':
      return [
        o.kind === 'migration.apply' && o.planId !== null && o.applyOutcome === 'not_started'
          ? `Nothing ran. Plan the same stored migrations again: exponetdb plan again ${o.planId}`
          : 'Fix the cause, then plan again.',
        inspect,
      ]
    default:
      return []
  }
}
