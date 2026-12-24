import {
  type LockGraph,
  MCP_TOOLS,
  type McpLockGraph,
  RECOVERY_NOT_ACTIVATED,
  recoveryNotActivated,
  type Scope,
} from '@exponetdb/contracts'
import { drillLines, missingLine, restoredCopyLine, windowLines } from './restore-lines.ts'

/**
 * The first lines of a tool result (tool-catalog.md §10a): what the call found
 * and what comes next, before the JSON. Long answers are read from the top, so
 * the facts that decide the next step stand here.
 *
 * Only server facts: ids, states, codes, rule ids, counts, enum values, the
 * registered target path and fixed text of the server. Never a name, a
 * message or a value a database, a bundle or a client supplied: every value
 * taken from the result passes `token`, `ident` or `count` first, so a value
 * of another shape is left out instead of shown.
 */

type Json = Record<string, unknown>

/** The part of a tool contract the lines depend on. */
interface LineTool {
  readonly name: string
  readonly title: string
  readonly output: unknown
}

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const record = (v: unknown): Json => (isRecord(v) ? v : {})
const records = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : [])
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) ? v : undefined
const token = (v: unknown, shape: RegExp): string | undefined =>
  typeof v === 'string' && shape.test(v) ? v : undefined

const WORD = /^[a-z][a-z0-9_]{0,63}$/
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const IDENT = /^[a-z]{2,5}_[0-9A-HJKMNP-TV-Z]{26}$/
const MIGRATION = /^[0-9A-HJKMNP-TV-Z]{26}$/
const RULE = /^[a-z][a-z0-9_]*(\.[a-z0-9-]+)+$/
const PATH = /^[a-z][a-z0-9-]{0,38}(\/[a-z][a-z0-9-]{0,38}){2}$/
const TIME = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/
const LOCK = /^[A-Za-z][A-Za-z ]{1,39}$/

const ident = (v: unknown): string | undefined => token(v, IDENT)
const unique = (values: readonly (string | undefined)[]): string[] => [
  ...new Set(values.filter((v): v is string => v !== undefined)),
]
/** At most `max` values, and how many were left out. */
const some = (values: readonly string[], max = 8): string =>
  values.length <= max
    ? values.join(', ')
    : `${values.slice(0, max).join(', ')} and ${values.length - max} more`

/** The output schemas of the tools that return one operation (operation_get adds its verification results). */
const OPERATION_OUTPUTS: ReadonlySet<unknown> = new Set(
  MCP_TOOLS.filter((t) => t.name === 'operation_get' || t.name === 'plan_apply').map(
    (t) => t.output,
  ),
)

/**
 * The plan schemas of the MCP tools (round 2: `plan_get` carries the approval round, the
 * other plan tools the plan without it); a result of either reads as a plan.
 */
const PLAN_OUTPUTS: ReadonlySet<unknown> = new Set(
  MCP_TOOLS.filter((t) => t.name === 'plan_get' || t.name === 'migration_plan').map(
    (t) => t.output,
  ),
)

/**
 * A statement by its place in `up.sql`, counted from 1 as in the Web App. The data counts some
 * from 0 (`statementIndex`), so the number to look for there stands beside it.
 */
const nth = (index: number): string => `${index + 1} (statementIndex ${index})`

const ENDED: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'verification_failed',
  'canceled',
])

/** The kinds whose `applied` means that a migration was applied (not reverted, not only checked). */
const COUNTED: ReadonlySet<string> = new Set(['migration.apply', 'migration.resume'])

function operationLines(value: Json, id: string): string[] {
  const state = String(value['state'])
  // The outcome of the whole is known at its end only; each migration has its own before that.
  const parts = COUNTED.has(String(value['kind'])) ? records(value['migrations']) : []
  const done = parts.filter((m) => m['applyOutcome'] === 'applied').length
  const apply =
    state === 'running' && value['applyOutcome'] === 'not_started'
      ? `under way${parts.length === 0 ? '' : ` (${done} of ${parts.length} migrations applied)`}`
      : String(value['applyOutcome'])
  const path = token(record(value['subject'])['targetPath'], PATH)
  const lines = [
    `Operation ${id}: state ${state}, apply ${apply}, verification ${String(value['verificationOutcome'])}.${path === undefined ? '' : ` Target ${path}.`}${ENDED.has(state) ? '' : ' Applied is not verified; observe it with operation_get.'}`,
  ]
  const approval = value['approvalUrl']
  if (state === 'awaiting_approval' && typeof approval === 'string') {
    lines.push(
      `It waits for a human approval. Give this link to your human; you cannot approve it yourself: ${approval}`,
    )
    return lines
  }
  const failed = records(value['migrations']).flatMap((m) => {
    const code = token(m['errorCode'], CODE)
    const migration = token(m['migrationId'], MIGRATION)
    return code === undefined || migration === undefined ? [] : [{ m, code, migration }]
  })
  // Only a migration that stopped part-way is resumed; one that was rolled back is planned again.
  const halfDone = failed.filter(
    ({ m }) => Array.isArray(m['nextSteps']) && m['nextSteps'].includes('resume'),
  )
  if (value['errorCode'] === 'VERIFICATION_FAILED' && halfDone.length > 0) {
    lines.push(
      'A statement failed and the change is not complete: that is what VERIFICATION_FAILED means here. verify.sql is not the cause.',
    )
  }
  for (const { m, code, migration } of failed.slice(0, 4)) {
    const statement = count(m['statementIndex'])
    const condition = token(m['condition'], WORD)
    const ways = Array.isArray(m['nextSteps'])
      ? unique(m['nextSteps'].map((step) => token(step, WORD)))
      : []
    lines.push(
      `Migration ${migration}: ${code}${statement === undefined ? '' : ` at statement ${nth(statement)}`}${condition === undefined ? '' : `, ${condition}`}.${ways.length === 0 ? '' : ` Ways forward: ${some(ways)}.`}`,
    )
  }
  const planId = ident(value['planId'])
  if (planId !== undefined && halfDone.some((f) => f.m['condition'] === 'unique_violation')) {
    // Names come from the bundle, so the lines say where they stand. A resume plan has no table.
    lines.push(
      value['kind'] === 'migration.resume'
        ? `Which rows: if it rebuilt an index, plan_get ${planId} names it (resume.cleanup), schema_search finds its table (parent), schema_inspect of that table shows the columns. Else see the statement in up.sql.`
        : `Which rows: plan_get ${planId} names the table; schema_inspect of that table shows its unique indexes with their columns.`,
    )
  }
  if (halfDone.some((f) => f.code === 'MIGRATION_LOCK_TIMEOUT')) {
    lines.push(`Before a resume: ${OPEN_TRANSACTIONS}`)
  }
  const resolution = record(value['resolution'])
  const remediation = record(value['failure'])['remediation']
  // Both are the server's own text. The failure's names the cause, so it goes first; the general
  // text of a failed statement asks for a new revision, which the ways forward may not offer.
  const statementFailed = failed.some((f) => f.code === value['errorCode'] && ofStatement(f))
  const next =
    typeof remediation === 'string' && !statementFailed ? remediation : resolution['reason']
  if (state !== 'succeeded' && resolution['kind'] !== 'none' && typeof next === 'string') {
    lines.push(`Next step: ${next}`)
  }
  // "apply applied" is about giving up: the migration itself is not applied.
  if (state === 'succeeded' && value['kind'] === GIVE_UP && typeof next === 'string') {
    lines.push(next)
  }
  return lines
}

/** Only a failed statement carries ways forward (`statementFailure` of the application). */
const ofStatement = ({ m }: { readonly m: Json }): boolean => Array.isArray(m['nextSteps'])

const GIVE_UP = 'migration.give_up'

/** Why a statement that locks nobody out can still wait, and where to see for whom. */
const OPEN_TRANSACTIONS =
  'sessions_list shows which transactions are open for long; locks_list only who waits at that moment, so ask it while the statement runs. Building an index CONCURRENTLY waits for older transactions, also of sessions that work on other tables; dropping one waits for those that use its table.'

/** What giving a stopped migration up leaves and drops, from the plan's binding (ids and counts). */
function giveUpLines(value: Json): string[] {
  const content = record(record(value['change'])['content'])
  const giveUp = record(content['giveUp'])
  const [migration] = records(content['migrations']).map((m) => token(m['migrationId'], MIGRATION))
  const finished = count(giveUp['finishedCount'])
  if (migration === undefined || finished === undefined) return []
  const stopped = record(giveUp['stopped'])
  const statement = count(stopped['statementIndex'])
  const unproven = giveUp['stopped'] !== null && stopped['nothingElseLeft'] !== true
  const all = count(giveUp['statements'])
  const never = all === undefined ? 0 : all - finished - (giveUp['stopped'] === null ? 0 : 1)
  const kept = isRecord(stopped['invalidIndex'])
  return [
    `It ends migration ${migration} without completing it: it stays not applied, ${finished} finished statement(s) stay, ${never > 0 ? `${never} later statement(s) never ran, ` : ''}${isRecord(giveUp['cleanup']) ? 'the INVALID index it left is dropped' : kept ? 'an INVALID index stays and is named in the plan' : 'nothing is dropped'}.${unproven ? ` Whether statement ${statement === undefined ? 'unknown' : nth(statement)} left something cannot be proven: have your human look at the target first.` : ''}`,
  ]
}

/** What a migration plan does, from its stored analysis (enum values, counts and rule ids). */
function analysisLines(value: Json): string[] {
  const analysis = record(record(value['change'])['analysis'])
  const summary = record(analysis['summary'])
  const compatibility = token(summary['compatibility'], WORD)
  if (compatibility === undefined) return []
  const migrations = records(analysis['perMigration'])
  const strongest = record(summary['strongestLock'])
  const mode = token(strongest['mode'], LOCK)
  const severity = token(summary['lockSeverity'], WORD)
  const statement = count(strongest['statement'])
  const lock =
    mode === undefined
      ? `lock severity ${severity}`
      : `strongest lock ${mode}${statement === undefined ? '' : ` (statement ${statement})`}${strongest['onNewTable'] === true ? ' on a table it creates' : ''}, lock severity ${severity}`
  const lint = unique(
    migrations.flatMap((m) => records(m['lint']).map((f) => token(f['rule'], WORD))),
  )
  return [
    `It holds ${migrations.length} migration(s): compatibility ${compatibility}, ${lock}${summary['destructive'] === true ? ', destructive' : ''}${summary['nontransactional'] === true ? ', outside a transaction (a failure can leave a part behind)' : ''}.${lint.length === 0 ? '' : ` Lint findings: ${some(lint)}.`}`,
    ...migrations.flatMap(rowWorkLines),
  ]
}

const WORK: ReadonlyMap<unknown, string> = new Map([
  ['read', 'reads every row'],
  ['index', 'builds an index'],
  ['rewrite', 'writes the table again'],
  ['possible_rewrite', 'may write the table again'],
  ['change', 'changes rows'],
])
const WAITS: ReadonlyMap<unknown, string> = new Map([
  ['everything', 'reads and writes wait'],
  ['writes', 'writes wait'],
  ['changed_rows', 'writes to the same rows wait'],
  ['unknown', 'who waits is unknown'],
  ['nothing', 'nobody waits'],
])

const UNITS = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'] as const

function formatBytes(bytes: number): string {
  let [value, unit] = [bytes, 0]
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${UNITS[unit]}`
}

/** The statements with the most rows to go through, and what the evidence target measured. */
function rowWorkLines(migration: Json): string[] {
  const work = record(migration['rowWork'])
  const all = records(work['items'])
  const total = all.length + (count(work['more']) ?? 0)
  if (total === 0) return []
  const known = (w: Json) => count(w['bytes'])
  // A size nobody knows comes first: it can be the largest.
  const rank = (w: Json) => known(w) ?? Number.MAX_SAFE_INTEGER
  const items = [...all].sort((a, b) => rank(b) - rank(a)).slice(0, 3)
  const id = token(migration['migrationId'], MIGRATION)
  const run = record(migration['evidenceRun'])
  const took = count(run['durationMs'])
  const there = count(run['bytes'])
  const lines = items.flatMap((w) => {
    const [does, waits, bytes, extra] = [
      WORK.get(w['work']),
      WAITS.get(w['blocks']),
      known(w),
      count(w['extraBytes']),
    ]
    if (does === undefined || waits === undefined) return []
    const size = bytes === undefined ? 'table size unknown' : `table ${formatBytes(bytes)}`
    const space =
      extra === undefined
        ? w['work'] === 'change'
          ? ''
          : ', extra space unknown'
        : extra === 0
          ? ''
          : `, about ${formatBytes(extra)} more space until COMMIT`
    return [`statement ${count(w['statement'])} ${does} (${size}${space}; ${waits})`]
  })
  return [
    `Work on existing rows${id === undefined ? '' : ` of ${id}`}: ${lines.join('; ')}${total > items.length ? `; and ${total - items.length} more` : ''}.${took === undefined ? '' : ` Measured on the evidence target: ${took} ms${there === undefined ? '' : `, its tables are ${formatBytes(there)} today`}.`}`,
  ]
}

function planLines(value: Json, id: string): string[] {
  const state = String(value['state'])
  const decision = value['decision']
  const path = token(record(value['subject'])['targetPath'], PATH)
  const expires = token(value['expiresAt'], TIME)
  const operation = state === 'consumed' ? ident(value['operationId']) : undefined
  // The class an agent never applies (HUMAN_APPLY_REQUIRED).
  const critical = value['class'] === 'critical'
  const lines = [
    `Plan ${id} (${String(value['kind'])}): decision ${String(decision)}, state ${state}, plan hash ${String(value['planHash'])}.${path === undefined ? '' : ` Target ${path}.`}${decision === 'deny' ? ' The policy denies it; it cannot be applied.' : state === 'active' && critical ? ' It is critical: a person applies it in the Web App, you cannot.' : state === 'active' ? ` Apply it with plan_apply${expires === undefined ? '' : ` before ${expires}`}.` : operation === undefined ? ` It is ${state} and can no longer be applied.` : ` It was accepted as operation ${operation}: read that with operation_get before you plan again; it says whether the change ran and what comes next.`}`,
  ]
  // Maturation AGT (UXT-5 F2): a denied plan is a result, not a refusal; its blockers go on top.
  // Rule ids and requirement kinds are catalog values, never database or caller text.
  const ids = (severity: string) =>
    unique(
      records(value['policyRules'])
        .filter((r) => r['severity'] === severity)
        .map((r) => token(r['id'], RULE)),
    ).slice(0, 16)
  if (decision === 'deny') {
    const blocking = ids('deny')
    const resume = value['kind'] === 'migration.resume'
    const inactive = recoveryNotActivated(value['kind'], record(value['change'])['analysis'])
    lines.push(
      `Blocked by: ${blocking.length === 0 ? 'a rule that could not be evaluated, or a requirement nobody can meet' : blocking.join(', ')}. ${resume ? findingsText(value) : String(value['kind']).startsWith('restore.') ? `Only a person can plan this restore again${inactive ? `. ${RECOVERY_NOT_ACTIVATED} ` : ' and apply it; '}` : 'Resolution fix_input: change the bundle or the order of work and plan again; '}plan_explain ${id} gives each rule's remediation.`,
    )
  } else if (decision === 'require') {
    const requirements = unique(records(value['requirements']).map((r) => token(r['kind'], WORD)))
    const person =
      state !== 'active' || critical || !requirements.includes('approval')
        ? ''
        : ' After plan_apply it waits for a person: you get a link for your human.'
    lines.push(
      `It requires: ${requirements.join(', ') || 'nothing that can be met'}${ids('require').length === 0 ? '' : ` (rules ${ids('require').join(', ')})`}; plan_explain ${id} says who can satisfy each.${person}`,
    )
  }
  return [
    ...lines,
    ...(value['kind'] === GIVE_UP
      ? giveUpLines(value)
      : value['kind'] === 'migration.resume' && decision !== 'deny'
        ? [...resumeLines(value), ...analysisLines(value)]
        : analysisLines(value)),
  ]
}

/** What a resume does, and that nobody looked at the rows. */
function resumeLines(value: Json): string[] {
  const content = record(record(value['change'])['content'])
  const resume = record(content['resume'])
  const migration = token(records(content['migrations'])[0]?.['migrationId'], MIGRATION)
  const from = count(resume['fromStatement'])
  const all = count(resume['statements'])
  if (migration === undefined || from === undefined || all === undefined) return []
  if (from >= all) {
    return [
      `Every statement of migration ${migration} has finished: it runs none again, records the migration and verifies it.`,
    ]
  }
  const cleanup = !isRecord(resume['cleanup'])
    ? ''
    : resume['cleanup']['unproven'] === true
      ? ' First it drops an INVALID index and then builds it anew. Nothing proves that the stopped statement made that index: have your human look at it first.'
      : ' First it drops the INVALID index the stopped statement left, and then builds it anew.'
  return [
    `It finishes migration ${migration} from statement ${nth(from)} of ${all}.${cleanup} The plan did not check the rows: if they stopped the statement, they stop it again until they are corrected.${cleanup === '' ? '' : ` Nor did it look for open transactions: ${OPEN_TRANSACTIONS}`}`,
  ]
}

/** The rules of the findings that block a plan: of its bundles, or of a resume. */
export function blockingFindingRules(value: Json): string[] {
  const analysis = record(record(value['change'])['analysis'])
  return unique(
    [
      ...records(analysis['findings']),
      ...records(analysis['perMigration']).flatMap((m) =>
        records(m['lint']).filter((f) => f['blocking'] === true),
      ),
    ].map((f) => token(f['rule'], WORD)),
  )
}

function findingsText(value: Json): string {
  const findings = blockingFindingRules(value)
  return findings.length === 0 ? '' : `Findings: ${some(findings)}. `
}

/** A plan a tool just created and the policy denies: the blockers, and the findings behind them. */
export function deniedPlanLines(value: Json, id: string, rules: readonly string[]): string[] {
  return [
    `Plan ${id} is stored and denied. Blocked by: ${rules.length === 0 ? 'a rule that could not be evaluated, or a requirement nobody can meet' : rules.join(', ')}. ${findingsText(value)}plan_explain ${id} gives each rule's remediation.`,
  ]
}

/** What an empty list means, where "0 item(s)" alone misleads. */
const EMPTY: Readonly<Record<string, string>> = {
  operation_list: 'No operation this grant can see matches the filters.',
  plan_list: 'No plan this grant can see matches the filters.',
  bundles_list:
    'No bundle is stored for this target’s project, or none matches. Store one with bundle_ingest.',
  nodes_list:
    'No server with a node agent is registered or visible to this grant. Databases whose server is not managed work without one.',
  findings_list:
    'No finding matches. That says nothing about changes made since the last check: run drift_check or advisors_run for the state now.',
  drift_checks_list: 'No drift check is recorded. Run drift_check.',
  audit_search:
    'No event matches. Audit holds changes, data reads and high-risk refusals made through ExponetDB; a change made directly in the database is not in it (drift_check finds those of the schema).',
  schema_search:
    'No object matches. q is a part of the name of an object, not of a value in a row; without q every object of the given kinds is listed.',
}

/** The listed operations that ended without success: a fact of the page, not that something is still open. */
function unsuccessful(operations: Json[]): string[] {
  const named = operations.flatMap((o) => {
    const id = ident(o['id'])
    const state = token(o['state'], WORD)
    return id === undefined || state === undefined || state === 'succeeded' || !ENDED.has(state)
      ? []
      : [`${id} (${state})`]
  })
  return named.length === 0
    ? []
    : [
        `Ended without success, newest first: ${some(named, 5)}. A later operation may have settled it.`,
      ]
}

function listLines(
  tool: LineTool,
  value: Json,
  items: unknown[],
  scopes: ReadonlySet<Scope>,
): string[] {
  const more = typeof value['nextCursor'] === 'string'
  const lines = [
    `${tool.title}: ${items.length} item(s)${more ? '; more with the cursor in nextCursor' : ''}.`,
  ]
  if (tool.name === 'operation_list') lines.push(...unsuccessful(records(items)))
  if (tool.name === 'schema_search' && value['complete'] === false) {
    lines.push(
      'Part of the schema could not be read, so objects may be missing: schema_inspect without an object says what.',
    )
  }
  if (items.length > 0 || more) return lines
  if (tool.name === 'targets_list') {
    // Says nothing about what exists: the same line for "none registered" and "none visible".
    lines.push(
      `No target is visible to this grant: none is registered, none matches the filters, or neither the person's roles nor this consent cover one. This grant holds the scopes: ${[...scopes].sort().join(' ')}.`,
    )
  }
  const empty = Object.hasOwn(EMPTY, tool.name) ? EMPTY[tool.name] : undefined
  if (empty !== undefined) lines.push(empty)
  return lines
}

/** The lint result's blocking rules, for the two tools that lint bundles. */
function lintLines(title: string, lint: Json): string[] {
  const bundles = records(lint['bundles'])
  const findings = bundles.flatMap((b) => records(b['findings']))
  const blocking = findings.filter((f) => f['blocking'] === true)
  const graph = record(lint['graph'])
  const errors = unique(records(graph['errors']).map((e) => token(e['code'], CODE)))
  const rules = unique(blocking.map((f) => token(f['rule'], WORD)))
  if (blocking.length === 0 && graph['valid'] === true) {
    const others = unique(findings.map((f) => token(f['rule'], WORD)))
    return [
      `${title}: ${bundles.length} bundle(s), nothing blocks them${others.length === 0 ? '' : `; to read: ${some(others)}`}. Next: migration_plan with them.`,
    ]
  }
  return [
    `${title}: ${bundles.length} bundle(s), ${blocking.length} blocking finding(s)${rules.length === 0 ? '' : ` (${some(rules)})`}${errors.length === 0 ? '' : `, order of the bundles: ${some(errors)}`}. Correct them, then call it again; each finding names its file and statement.`,
  ]
}

/** The operation that ran last for a migration, and one that has not ended, by migration id. */
export type LastRuns = ReadonlyMap<
  string,
  { readonly ran?: string; readonly open?: { readonly id: string; readonly state: string } }
>

function migrationStatusLines(value: Json, lastRuns: LastRuns): string[] {
  const pending = records(value['pending'])
  const applied = records(value['applied']).filter((m) => m['reverted'] !== true)
  const unverified = applied.filter((m) => record(m['verification'])['status'] === 'failed')
  const incomplete = Array.isArray(value['incompleteNontransactional'])
    ? unique(value['incompleteNontransactional'].map((m) => token(m, MIGRATION)))
    : []
  const lines = [
    `Migration status: ${applied.length} applied, ${pending.length} pending${unverified.length === 0 ? '' : `, ${unverified.length} with a failed verification`}.`,
  ]
  if (pending.length > 1) {
    lines.push(
      'Pending ones follow dependsOn. One with execution.transactional: false needs a plan of its own, so this can take several plans, each applied before the next is made. bundles_list shows both.',
    )
  }
  const givenUp = pending.flatMap((m) => {
    const migration = token(m['migrationId'], MIGRATION)
    const operation = ident(record(m['givenUp'])['operationId'])
    const at = token(record(m['givenUp'])['at'], TIME)
    return migration === undefined || at === undefined
      ? []
      : [`${migration} (${at}${operation === undefined ? '' : `, operation ${operation}`})`]
  })
  if (givenUp.length > 0) {
    lines.push(
      `Given up after it stopped part-way: ${some(givenUp)}. It counts as pending: not applied, and what had finished stays. ${incomplete.length > 0 ? 'Once the unfinished one below is finished or given up, it' : 'It'} can be planned again under the same id, from its first statement; where it is applied on another target its text is fixed, else it can be revised, or a person discards it.`,
    )
  }
  if (incomplete.length > 0) {
    const said = incomplete.slice(0, 4).flatMap((id) => {
      const runs = lastRuns.get(id)
      const [ran, open] = [ident(runs?.ran), ident(runs?.open?.id)]
      const of = incomplete.length === 1 ? 'It' : id
      return [
        ...(ran === undefined ? [] : [`${of} ran last in operation ${ran}.`]),
        ...(open === undefined
          ? []
          : [
              `Operation ${open} for ${of === 'It' ? 'it' : of} is ${token(runs?.open?.state, WORD)}: read it before you plan another.`,
            ]),
      ]
    })
    const all = incomplete.every((id) => lastRuns.has(id))
    const where = [
      ...said,
      ...(all ? [] : ['operation_list for this target shows its operations.']),
    ].join(' ')
    lines.push(
      `Migration ${some(incomplete)} started outside a transaction and is not finished: no other migration can be planned here until it is finished or given up. ${where} Still running: wait. Ended: operation_get says why; correct that cause, then migration_resume_plan (giveUp: true ends it without completing it).`,
    )
  }
  return lines
}

const LOCKS_NEXT =
  'This is the moment of the call only: past waits are not kept. If something is slow now, look at sessions_list and call again while it is slow.'

/** The lock graph as `locks_list` answers it: the waits behind a prepared transaction by pid only. */
export function agentLockGraph(graph: LockGraph): McpLockGraph {
  const { preparedTransactionWaits, ...rest } = graph
  return preparedTransactionWaits === undefined
    ? rest
    : { ...rest, preparedTransactionWaiters: preparedTransactionWaits.map((w) => w.waitingPid) }
}

function locksLines(value: Json): string[] {
  const waits = records(value['waits'])
  const pids = (v: unknown) =>
    Array.isArray(v) ? v.map(count).filter((n): n is number => n !== undefined) : []
  const behind = pids(value['preparedTransactionWaiters'])
  const waiting = new Set([...waits.map((w) => count(w['waitingPid'])), ...behind])
  if (waiting.size === 0) {
    return [`No session is seen waiting for the lock of another session right now. ${LOCKS_NEXT}`]
  }
  const cut = value['truncated'] === true
  const seen = `${cut ? 'At least ' : ''}${waiting.size} session(s) wait for a lock.`
  const lines =
    behind.length === 0
      ? []
      : [
          `preparedTransactionWaiters[] names ${behind.length} session(s) that wait for a prepared transaction: it belongs to no session, so sessions_list does not show it and ending a session does not help. Tell your human: pg_prepared_xacts lists it with its database and owner; connected to that database as that owner or a superuser, COMMIT PREPARED or ROLLBACK PREPARED finishes it.`,
        ]
  // The start of a chain: it blocks others and waits for nobody.
  const roots = [...new Set(waits.flatMap((w) => pids(w['blockingPids'])))].filter(
    (p) => !waiting.has(p),
  )
  // Every chain starts at a prepared transaction: there is no session to end.
  if (behind.length > 0 && roots.length === 0) return [seen, ...lines]
  // Of a cut list the start is not known: the session that seems to block may wait itself.
  const start =
    cut || roots.length === 0
      ? 'waits[] names who waits for whom.'
      : `The wait starts at pid ${some(roots.map(String))}: sessions_list shows what it runs and since when, if it is a client of this database.`
  const noTable = waits.some((w) => w['relation'] === null)
    ? ' A wait without a relation is mostly one for the end of another transaction, as when an index is built CONCURRENTLY.'
    : ''
  return [
    `${seen} ${start} No tool here ends a session of the database: tell your human the pid. The owner of that session commits or closes it; otherwise a database administrator ends it (pg_terminate_backend). If sessions_list shows an exponetdbOperationId for it, it is a running operation: leave it and read operation_get.${noTable}`,
    ...lines,
  ]
}

function backupsLines(value: Json): string[] {
  const protection = record(value['protection'])
  const reasons = Array.isArray(protection['reasons'])
    ? unique(protection['reasons'].map((r) => token(r, WORD)))
    : []
  const lines = [
    `Backups: ${records(value['backups']).length} listed, protection ${token(protection['state'], WORD) ?? 'unknown'}${reasons.length === 0 ? '' : ` (${some(reasons)})`}.`,
  ]
  if (records(value['repositories']).length === 0) {
    lines.push(
      'No backup repository is registered for this cluster, so ExponetDB knows of no backup of it. Backups made another way are not visible here. Tell your human: a person registers a repository.',
    )
  }
  return [...lines, ...windowLines(value), ...drillLines(value)]
}

function restoreLines(value: Json, plan: string): string[] {
  const left = record(value['leavesOut'])
  const at = token(left['reachesAt'], TIME)
  const bound = token(left['bound'], WORD)
  const missing = count(left['seconds'])
  const unknown = Array.isArray(left['notKnown'])
    ? unique(left['notKnown'].map((c) => token(c, WORD)))
    : []
  const others = Array.isArray(value['deniedBy'])
    ? unique(value['deniedBy'].map((r) => token(r, RULE))).filter((r) => r !== 'restore.human-only')
    : []
  const lines = [
    `Prepared as plan ${plan}: nothing was restored or changed, and you cannot apply it. Give your human these facts and the id; a person plans the same restore again in the Web App or the CLI, where it needs an approval.`,
    at === undefined || missing === undefined
      ? 'WAL after the backup is missing or could not be listed, so whether the requested time can be reached is not known.'
      : `${bound === 'last_known' ? `The last known WAL copy is of ${at}, and its data can be older` : `The copy reaches ${bound === 'at_least' ? 'at least ' : ''}${at}`}; ${missingLine(bound, missing)}${unknown.length === 0 ? '' : ` Not known: ${some(unknown)}. Say so, do not guess.`}`,
  ]
  if (others.length > 0) lines.push(`It would be refused for a person too: ${some(others)}.`)
  if (value['activated'] === false) {
    lines.push(RECOVERY_NOT_ACTIVATED)
  }
  return at === undefined ? lines : [...lines, restoredCopyLine()]
}

function healthLines(value: Json): string[] {
  const state = token(value['state'], WORD) ?? 'unknown'
  const because = token(value['unknownBecause'], WORD)
  const conditions = unique(
    records(value['conditions']).map((c) => token(c['condition'], /^[a-z][a-z0-9_.-]{0,63}$/)),
  )
  // `null` can also mean that this read does not report the part, or that the grant may not see it.
  const node = token(record(value['node'])['state'], WORD)
  const backups = token(record(value['backups'])['state'], WORD)
  return [
    `Health ${state}${because === undefined ? '' : ` (${because}: ExponetDB could not observe it, the database may be fine)`}${conditions.length === 0 ? '' : `, conditions: ${some(conditions)}`}. It covers connections, identity, settings and sessions of the last sample, not slow queries (query_stats, sql_explain) or waits right now (locks_list).`,
    `${node === undefined ? 'Node agent: not reported here, which says neither that there is none nor that it is well; nodes_list shows those this grant may see.' : `Node agent: ${node}.`} ${backups === undefined ? 'Backups: not reported here either; ask backups_list with this target.' : `Backup protection: ${backups}; backups_list with this target says why.`}`,
  ]
}

const SAMPLING: ReadonlyMap<unknown, string> = new Map([
  [
    'not_permitted',
    'The observer role may not read the statements of other roles, so newer calls are missing. Tell your human: a database administrator grants it pg_read_all_stats.',
  ],
  ['failing', 'The last samples failed, so newer calls are missing.'],
])

function queryStatsLines(value: Json): string[] {
  const window = record(value['window'])
  const [from, to] = [token(window['from'], TIME), token(window['to'], TIME)]
  const sampling = record(value['sampling'])
  const every = count(sampling['intervalSeconds'])
  const state =
    sampling['state'] === 'not_sampled_yet'
      ? `No sample was taken yet, so an empty list says nothing. ${every === undefined ? 'Call again later' : `One is taken about every ${Math.ceil(every / 60)} minute(s): do not poll before that`}. The first one also shows whether pg_stat_statements is set up here at all.`
      : SAMPLING.get(sampling['state'])
  const last = token(sampling['lastSampleAt'], TIME)
  const found = records(value['statements']).length
  return [
    `Statement statistics: ${found} statement(s)${value['truncated'] === true ? ', cut at the limit' : ''}${from === undefined || to === undefined ? '' : `, window ${from} to ${to}`}.${last === undefined ? '' : ` Last sample ${last}; later calls are not in it.`}`,
    ...(state !== undefined
      ? [state]
      : found === 0
        ? [
            'No call was counted in this window: that takes two samples in it, and sampling.gaps names the times without one. It does not say that nothing is slow now: sessions_list shows what runs.',
          ]
        : []),
  ]
}

/** Rule ids by level, so that a warning does not hide in the data. */
function advisorLines(value: Json): string[] {
  const findings = records(value['findings'])
  const skipped = records(value['skipped']).length
  const of = (level: string) => {
    const found = findings.filter((f) => f['level'] === level)
    const rules = unique(found.map((f) => token(f['rule'], WORD)))
    return found.length === 0 ? [] : [`${found.length} ${level} (${some(rules)})`]
  }
  const levels = ['critical', 'warning', 'info'].flatMap(of)
  return [
    `Advisors: ${levels.length === 0 ? 'nothing found' : levels.join(', ')} in the categories that ran (without categories: security and performance).${skipped === 0 ? '' : ` ${skipped} rule(s) were skipped (skipped[] says why), so this says nothing about them.`}`,
  ]
}

function tableStatsLines(value: Json): string[] {
  const indexes = records(value['indexes'])
  const invalid = indexes.filter((i) => i['valid'] === false).length
  const twice = indexes.filter((i) => typeof i['duplicateOf'] === 'string').length
  return [
    `Table statistics: ${records(value['tables']).length} table(s), ${indexes.length} index(es)${value['truncated'] === true ? ', cut at the limit' : ''}.${invalid === 0 ? '' : ` ${invalid} index(es) are INVALID (valid: false): a build is running, or one stopped part-way (migration_status).`}${twice === 0 ? '' : ` ${twice} repeat another one (duplicateOf).`}`,
  ]
}

function explainLines(value: Json): string[] {
  const summary = record(value['summary'])
  const scans = Array.isArray(summary['sequentialScans']) ? summary['sequentialScans'].length : 0
  const measured = summary['actualRows'] !== null
  return [
    `${measured ? 'Measured: the statement ran.' : 'Estimate only: the statement did not run. Costs are units of the planner, not milliseconds, and durationMs is the time of the EXPLAIN.'}${scans === 0 ? '' : ` ${scans} table(s) are scanned without an index (summary.sequentialScans), in full unless a LIMIT or the like ends it early; on a small table that is normal.`}`,
  ]
}

function driftLines(value: Json): string[] {
  const status = token(value['status'], WORD) ?? 'unknown'
  const code = token(value['errorCode'], CODE)
  const counts = record(value['counts'])
  // Without a comparison (no baseline, a failure) the stored count is 0 and says nothing.
  const compared = status === 'clean' || status === 'drifted'
  const drifted = compared ? count(counts['drifted']) : undefined
  return [
    `Drift check: ${status}${code === undefined ? '' : ` (${code})`}${drifted === undefined ? '' : `, ${drifted} object(s) differ from the expected schema`}.${status === 'drifted' ? ' Nothing was changed. Ask your human about each finding. To take a change back, write a migration. To keep it, write it into a migration that also runs where it is there already (IF NOT EXISTS); the finding then stays open until a person accepts it in the Web App.' : ''}`,
  ]
}

function explanationLines(value: Json, id: string): string[] {
  const denials = unique(records(value['denials']).map((d) => token(d['rule'], RULE)))
  const findings = unique(records(value['findings']).map((f) => token(f['rule'], WORD)))
  const requirements = records(value['requirements'])
  const who = unique(
    requirements.map((r) => {
      const kind = token(r['kind'], WORD)
      const by = token(r['satisfiedBy'], WORD)
      return kind === undefined || by === undefined ? undefined : `${kind} (by ${by})`
    }),
  )
  const reason = record(value['resolution'])['reason']
  return [
    `Plan ${id}: decision ${String(value['decision'])}, state ${String(value['state'])}.${denials.length === 0 ? '' : ` Denied by ${some(denials)}.`}${findings.length === 0 ? '' : ` Findings: ${some(findings)}.`}${who.length === 0 ? '' : ` Requires ${some(who)}.`}`,
    ...(typeof reason === 'string' ? [`Next step: ${reason}`] : []),
  ]
}

function rowsLine(value: Json): string[] {
  const rows = count(value['rowCount']) ?? 0
  return [
    `Read-only query: ${rows} row(s)${value['truncated'] === true ? ', cut at a limit: there are more. Narrow the query, or ask for a count' : ''}.`,
  ]
}

/** Lines of the text block written from server facts only (ids, states, codes, links, the grant's scopes). */
export function serverLines(
  tool: LineTool,
  value: Json,
  scopes: ReadonlySet<Scope>,
  lastRuns: LastRuns = new Map(),
): readonly string[] {
  const id = typeof value['id'] === 'string' ? value['id'] : undefined
  if (OPERATION_OUTPUTS.has(tool.output) && id !== undefined) return operationLines(value, id)
  if (PLAN_OUTPUTS.has(tool.output) && id !== undefined) return planLines(value, id)
  if (Array.isArray(value['items'])) return listLines(tool, value, value['items'], scopes)
  switch (tool.name) {
    case 'migration_lint':
      return lintLines(tool.title, value)
    case 'migration_validate':
      return isRecord(value['lint'])
        ? lintLines(tool.title, value['lint'])
        : [
            `${tool.title}: no bundles were sent, so nothing was checked; executionRoleAliases names the roles a bundle may use here.`,
          ]
    case 'migration_status':
      return migrationStatusLines(value, lastRuns)
    case 'locks_list':
      return locksLines(value)
    case 'sessions_list':
      return [
        `Sessions: ${records(value['sessions']).length} match at the moment of the call${value['truncated'] === true ? ' (cut at the cap)' : ''}. ExponetDB keeps no history of sessions; locks_list shows who blocks whom.`,
      ]
    case 'backups_list':
      return backupsLines(value)
    case 'restore_plan': {
      const plan = ident(value['planId'])
      return plan === undefined ? [`${tool.title}: done.`] : restoreLines(value, plan)
    }
    case 'target_health':
      return healthLines(value)
    case 'drift_check':
      return driftLines(value)
    case 'plan_explain': {
      const plan = ident(value['planId'])
      return plan === undefined ? [`${tool.title}: done.`] : explanationLines(value, plan)
    }
    case 'sql_query':
      return rowsLine(value)
    case 'sql_explain':
      return explainLines(value)
    case 'advisors_run':
      return advisorLines(value)
    case 'table_stats':
      return tableStatsLines(value)
    case 'query_stats':
      return queryStatsLines(value)
    default:
      return [`${tool.title}: done.`]
  }
}
