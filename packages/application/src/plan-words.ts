import { type ConfirmationRequirements, isBuiltInRoleId } from '@exponetdb/contracts'
import { isJsonArray, isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'

/**
 * What a person needs to know before they approve a plan, per kind of change: what happens, what
 * can go wrong and how it is undone (design-system.md §4, "Approval words"). One table, so every
 * interface says the same and a new kind cannot be added without its words (a test walks every
 * registered kind). Everything here is ExponetDB's own text or is derived from the stored plan;
 * nothing is guessed: what the plan does not say is said to be unknown, and a change that cannot
 * be undone says so. A value from the plan is a fact behind a `{name}` placeholder, never part of
 * a sentence, and stays marked as data.
 */
type Summary = ConfirmationRequirements['summary']
export type Fact = Summary['facts'][number]
export type Risk = NonNullable<Summary['risks']>[number]
export type WayBack = NonNullable<Summary['wayBack']>

export const MAX_FACTS = 12
const MAX_VALUE = 200
/** At most this many risks are shown; the most severe come first. */
export const MAX_RISKS = 12

export function cut(value: string): string {
  return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE - 1)}…` : value
}

/** One value from the plan (`data`: a name or text ExponetDB did not write). */
export function fact(name: string, label: string, value: string, data = true): Fact {
  return { name, label, value: cut(value), data }
}

/** A list in one value; what does not fit is counted, never dropped silently. */
export function listText(items: readonly string[]): string {
  let shown = ''
  for (const [i, item] of items.entries()) {
    const next = i === 0 ? item : `${shown}, ${item}`
    const rest = items.length - i - 1
    if (next.length > MAX_VALUE - (rest === 0 ? 0 : 20)) {
      return i === 0
        ? `${item.slice(0, 150)}…${rest === 0 ? '' : ` and ${rest} more`}`
        : `${shown} and ${items.length - i} more`
    }
    shown = next
  }
  return shown
}

/** The members of one plan as the words read them. */
export interface PlanFacts {
  readonly content: JsonObject
  readonly analysis: JsonObject
  /** The recorded tier is production, or it is not known (fail closed). */
  readonly production: boolean
}

export interface KindWords {
  /** The change in one sentence; `{subject}` is what the plan is about. Default: the action's title. */
  readonly what?: string | ((plan: PlanFacts) => string)
  /** What the sentence and the reader need from nested members of the plan. */
  readonly facts?: (plan: PlanFacts) => readonly Fact[]
  /** Top-level members `facts` already shows. */
  readonly shows?: readonly string[]
  readonly risks: (plan: PlanFacts) => readonly Risk[]
  readonly wayBack: (plan: PlanFacts) => WayBack
}

// ----- reading a stored plan -----

const text = (o: JsonObject, key: string): string | undefined => {
  const v = o[key]
  return typeof v === 'string' && v !== '' ? v : undefined
}
const num = (o: JsonObject, key: string): number | undefined => {
  const v = o[key]
  return typeof v === 'number' ? v : undefined
}
const obj = (o: JsonObject, key: string): JsonObject => {
  const v = o[key]
  return isJsonObject(v) ? v : {}
}
const list = (o: JsonObject, key: string): readonly JsonValue[] => {
  const v = o[key]
  return isJsonArray(v) ? v : []
}
const objects = (o: JsonObject, key: string): readonly JsonObject[] =>
  list(o, key).filter(isJsonObject)
const strings = (o: JsonObject, key: string): readonly string[] =>
  list(o, key).filter((v): v is string => typeof v === 'string')

/** An empty value, or one that could read as something else, is quoted. */
const plain = (value: string): string =>
  value === '' || /[\s,="'\\]|^\(/.test(value) ? JSON.stringify(value) : value

/** An object's name as it is, or quoted where it could read as a second object. */
const objectName = (value: string): string =>
  /^[\p{L}\p{N}_$.-]+$/u.test(value) ? value : JSON.stringify(value)

/** One line of compact parameters (`mode=humans_only, approvals=1`). */
export function paramsText(params: JsonValue | undefined): string {
  if (!isJsonObject(params)) return ''
  return listText(
    // A text that could read as another setting (`Prod, tier=nonprod`) is quoted.
    Object.entries(params).map(
      ([k, v]) => `${k}=${typeof v === 'string' ? plain(v) : JSON.stringify(v)}`,
    ),
  )
}

// ----- building blocks -----

const info = (sentence: string, ...facts: Fact[]): Risk => ({ severity: 'info', sentence, facts })
const warning = (sentence: string, ...facts: Fact[]): Risk => ({
  severity: 'warning',
  sentence,
  facts,
})
const danger = (sentence: string, ...facts: Fact[]): Risk => ({
  severity: 'danger',
  sentence,
  facts,
})
const back = (possible: WayBack['possible'], sentence: string, ...facts: Fact[]): WayBack => ({
  possible,
  sentence,
  facts,
})

const RECORD_ONLY = info(
  'Only a record in ExponetDB changes. No database and no server is touched.',
)
const READ_ONLY = info('This only reads. Nothing on the database or the server changes.')
const NOTHING_TO_UNDO = back('not_needed', 'Nothing is changed, so there is nothing to undo.')

const reads = (what: string): KindWords => ({
  what,
  risks: () => [READ_ONLY],
  wayBack: () => NOTHING_TO_UNDO,
})

// ----- migrations -----

const EVIDENCE: Readonly<Record<string, Risk>> = {
  present: info('It ran and was verified on the test environment first.'),
  missing: danger('These migrations have not run on the test environment first.'),
  unverified: danger(
    'These migrations ran on the test environment, but their result was not verified there.',
  ),
  unreachable: danger(
    'ExponetDB could not read the test environment, so nobody knows whether this was tried there.',
  ),
  other_verify_digest: warning(
    'These migrations were verified on the test environment with other checks than now.',
  ),
}

/** What a migration runs, from the server's analysis: its name is only what the author called it. */
export function statementsText(analysis: JsonObject): string {
  return counted(
    objects(analysis, 'perMigration').flatMap((m) => objects(m, 'statements').map(statementText)),
  )
}

/** The existing tables behind the strongest lock; a lock on a table the plan creates counts for nobody. */
function lockedObjects(analysis: JsonObject, severity: string): string[] {
  const found = objects(analysis, 'perMigration').flatMap((m) =>
    objects(m, 'statements').flatMap((s) => {
      const lock = obj(s, 'lock')
      return lock['severity'] === severity && lock['onNewTable'] !== true
        ? [...strings(lock, 'objects')]
        : []
    }),
  )
  return [...new Set(found)]
}

function lockRisk(analysis: JsonObject): Risk[] {
  const severity = text(obj(analysis, 'summary'), 'lockSeverity')
  if (severity === 'none' || severity === 'low') return []
  if (severity !== 'medium' && severity !== 'high' && severity !== 'critical') {
    return [warning('ExponetDB could not tell which tables this locks, or for how long.')]
  }
  const on = lockedObjects(analysis, severity)
  const where = on.length === 0 ? [] : [fact('locked', 'Locked', listText(on.map(objectName)))]
  const name = on.length === 0 ? 'some tables' : '{locked}'
  return [
    severity === 'medium'
      ? warning(`Applications that write to ${name} may have to wait while this runs.`, ...where)
      : danger(`Applications that use ${name} may have to wait until this is done.`, ...where),
  ]
}

/** Objects that hold no rows of their own: dropping one loses no data. Anything else may. */
const WITHOUT_ROWS =
  /^(index|view|function|procedure|aggregate|trigger|event trigger|policy|constraint|rule|comment|statistics|cast|operator|collation) /

/** `ALTER TABLE on public.accounts`. */
function statementText(s: JsonObject): string {
  const on = strings(obj(s, 'lock'), 'objects')
  return `${text(s, 'kind') ?? 'a statement of unknown kind'}${on.length === 0 ? '' : ` on ${on.map(objectName).join(' and ')}`}`
}

/** Each text once, with how often it occurs. */
function counted(texts: readonly string[]): string {
  const times = new Map<string, number>()
  for (const t of texts) times.set(t, (times.get(t) ?? 0) + 1)
  return listText([...times].map(([t, n]) => (n === 1 ? t : `${t} (${n} times)`)))
}

/** Statements that change who may read or write, whatever else they are. */
const ACCESS =
  /^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES|(CREATE|ALTER|DROP) (POLICY|ROLE|USER))\b|ROW SECURITY|SECURITY DEFINER|VIEW SECURITY|OWNER/i

/**
 * What the statements of a migration do, read one by one: the class of the whole plan is only its
 * worst one, and "unknown" beside a DELETE would hide the DELETE.
 */
interface Effects {
  /** Dropped objects that may hold rows. */
  readonly dropped: readonly string[]
  /** Dropped objects without rows of their own. */
  readonly removed: readonly string[]
  /** Statements that delete or shorten rows without dropping an object the plan names. */
  readonly erased: readonly JsonObject[]
  readonly changed: readonly JsonObject[]
  readonly access: readonly JsonObject[]
  readonly cascade: readonly JsonObject[]
  /** Statements no rule classifies, such as a DO block. */
  readonly unread: readonly JsonObject[]
  /** Statements that run functions, or make a rule that turns later writes into others. */
  readonly calls: readonly JsonObject[]
  readonly rules: readonly JsonObject[]
  /** Views written anew: PostgreSQL drops the security options the new text does not repeat. */
  readonly replacedViews: readonly JsonObject[]
  /** Whether every statement could be classified; false also for a plan without an analysis. */
  readonly known: boolean
  readonly deletes: boolean
  readonly breaking: boolean
}

function effects(analysis: JsonObject): Effects {
  const summary = text(obj(analysis, 'summary'), 'compatibility')
  const perMigration = objects(analysis, 'perMigration').map((m) => {
    const dropped = strings(m, 'destructive')
    const statements = objects(m, 'statements')
    const erased = statements.filter((s) => {
      const kind = text(s, 'kind') ?? ''
      if (/\b(WITH DELETE|DETACH PARTITION)\b/.test(kind)) return true
      if (s['compatibility'] !== 'destructive') return false
      if (/^DROP\b/.test(kind)) return dropped.length === 0
      // Only the ALTER TABLE that drops the column is explained by it, never a DELETE beside it.
      if (!/^ALTER TABLE\b/.test(kind)) return true
      const tables = strings(obj(s, 'lock'), 'objects')
      return !dropped.some((d) => tables.some((t) => d.startsWith(`column ${t}.`)))
    })
    return {
      dropped: dropped.map((d) => {
        const [kind = '', ...name] = d.split(' ')
        return `${kind.replaceAll('_', ' ')} ${objectName(name.join(' '))}`
      }),
      statements,
      erased,
    }
  })
  const statements = perMigration.flatMap((m) => m.statements)
  const dropped = perMigration.flatMap((m) => m.dropped)
  const erased = perMigration.flatMap((m) => m.erased)
  const data = dropped.filter((d) => !WITHOUT_ROWS.test(d))
  const of = (...classes: string[]) =>
    statements.filter((s) => classes.includes(text(s, 'compatibility') ?? 'unknown'))
  const cascade = statements.filter((s) => /\bCASCADE\b/.test(text(s, 'kind') ?? ''))
  const unread = of('unknown')
  const kinds = (pattern: RegExp) => statements.filter((s) => pattern.test(text(s, 'kind') ?? ''))
  return {
    dropped: data,
    removed: dropped.filter((d) => WITHOUT_ROWS.test(d)),
    erased,
    changed: statements.filter(
      (s) =>
        s['compatibility'] === 'data_rewrite' ||
        // An ALTER TABLE that also drops a column has only its worst class.
        (/^ALTER TABLE\b/.test(text(s, 'kind') ?? '') &&
          (s['rewrite'] === 'table' || s['rewrite'] === 'possible')) ||
        /\bWITH UPDATE\b/.test(text(s, 'kind') ?? ''),
    ),
    access: statements.filter((s) => ACCESS.test(text(s, 'kind') ?? '')),
    cascade,
    unread,
    calls: kinds(/\bWITH FUNCTION CALL\b/),
    rules: kinds(/^CREATE RULE\b/),
    replacedViews: kinds(/^CREATE OR REPLACE VIEW$/),
    known:
      summary !== undefined &&
      unread.length === 0 &&
      // Nothing explains why the whole is unknown: nobody may read the rest as harmless.
      summary !== 'unknown',
    deletes:
      data.length > 0 ||
      erased.length > 0 ||
      cascade.length > 0 ||
      (statements.length === 0 && summary === 'destructive'),
    breaking:
      of('potentially_breaking', 'destructive').some(
        (s) => !/^(DELETE|TRUNCATE|MERGE|INSERT|UPDATE)\b/.test(text(s, 'kind') ?? ''),
      ) ||
      (statements.length === 0 &&
        (summary === 'potentially_breaking' || summary === 'destructive')),
  }
}

function statementRisks(analysis: JsonObject): Risk[] {
  const does = effects(analysis)
  const says = (name: string, label: string, of: readonly JsonObject[]) =>
    fact(name, label, counted(of.map(statementText)))
  const rewritten = [
    ...new Set(
      objects(analysis, 'perMigration').flatMap((m) =>
        objects(m, 'rewriteRisk').flatMap((r) => {
          const relation = text(r, 'relation')
          return relation === undefined ? [] : [relation]
        }),
      ),
    ),
  ]
  const named = does.dropped.length + does.erased.length + does.cascade.length > 0
  return [
    ...(does.dropped.length === 0
      ? []
      : [
          danger(
            'Deletes for good: {deleted}.',
            fact('deleted', 'Deleted', listText(does.dropped)),
          ),
        ]),
    ...(does.erased.length === 0
      ? []
      : [
          danger(
            'Deletes, shortens or detaches data for good: {erased}.',
            says('erased', 'Deletes data', does.erased),
          ),
        ]),
    ...(does.deletes && !named ? [danger('Deletes, shortens or detaches data for good.')] : []),
    ...(does.cascade.length === 0
      ? []
      : [
          danger(
            'Also removes or empties everything that depends on it: {cascade}.',
            says('cascade', 'With what depends on it', does.cascade),
          ),
        ]),
    ...(does.unread.length === 0
      ? does.known
        ? []
        : [danger('ExponetDB cannot tell whether this changes or deletes existing data.')]
      : [
          danger(
            'ExponetDB cannot tell what these statements do, also not whether they delete data: {unread}. Read them before you approve.',
            says('unread', 'Not understood', does.unread),
          ),
        ]),
    ...(does.access.length === 0
      ? []
      : [
          danger(
            'Changes who may read or change data: {access}. Read these statements before you approve.',
            says('access', 'Changes access', does.access),
          ),
        ]),
    ...(does.calls.length === 0
      ? []
      : [
          warning(
            'Runs functions that ExponetDB does not look into. They can also change or delete data: {calls}.',
            says('calls', 'Runs functions', does.calls),
          ),
        ]),
    ...(does.rules.length === 0
      ? []
      : [
          warning(
            'Creates a rule: later writes can then do something else, also delete data. Read it before you approve.',
          ),
        ]),
    ...(does.replacedViews.length === 0
      ? []
      : [
          warning(
            'Writes a view anew. Security options that its new text does not repeat are lost, and more people may then read through it.',
          ),
        ]),
    ...lockRisk(analysis),
    ...(does.removed.length === 0
      ? []
      : [warning('Removes: {removed}.', fact('removed', 'Removed', listText(does.removed)))]),
    ...(does.changed.length === 0
      ? []
      : [
          warning(
            'Changes rows that are already there: {changed}.',
            says('changed', 'Changes rows', does.changed),
          ),
        ]),
    ...(rewritten.length === 0
      ? []
      : [
          warning(
            'Rewrites whole tables: {rewritten}. The larger the table, the longer it takes.',
            fact('rewritten', 'Rewritten', listText(rewritten)),
          ),
        ]),
  ]
}

const APPLIED_STAYS =
  'If it fails while it runs, nothing of it stays. If only the check afterwards fails, the change stays.'

const migrationApply: KindWords = {
  risks: ({ content, analysis, production }) => {
    const evidence = text(obj(content, 'facts'), 'evidence')
    const count = list(content, 'migrations').length
    const known = evidence !== undefined && Object.hasOwn(EVIDENCE, evidence)
    return [
      ...statementRisks(analysis),
      ...(evidence === 'not_required'
        ? []
        : known
          ? [EVIDENCE[evidence] as Risk]
          : production
            ? [danger('The plan does not say whether this was tried on a test environment.')]
            : []),
      ...(effects(analysis).breaking
        ? [warning('Applications that still expect the old structure may fail afterwards.')]
        : []),
      obj(content, 'execution')['mode'] === 'transactional'
        ? info(
            count > 1
              ? `Each migration is one step, and those before a failed one stay. ${APPLIED_STAYS}`
              : APPLIED_STAYS,
          )
        : warning('If it fails halfway, a part of it stays and a person has to continue it.'),
    ]
  },
  wayBack: ({ analysis }) => {
    const per = objects(analysis, 'perMigration')
    if (per.length === 0)
      return back('unknown', 'The plan does not say whether this can be undone.')
    const rollbacks = per.map((m) => obj(m, 'rollback'))
    const available = rollbacks.filter((r) => r['available'] === true)
    const { deletes, known, changed, calls } = effects(analysis)
    const lost = deletes
      ? ' Deleted data comes back only from a backup.'
      : known && calls.length === 0
        ? changed.length === 0
          ? ''
          : ' Values that this overwrites may come back only from a backup.'
        : ' If it deletes data, that comes back only from a backup.'
    if (available.length === 0) {
      return back(
        'no',
        `There is no prepared way back. It takes a new corrective migration or a restore from a backup.${lost}`,
      )
    }
    if (available.length < per.length) {
      return back(
        'partly',
        `Only {undoable} of {total} migrations have a prepared way back.${lost}`,
        fact('undoable', 'With a way back', String(available.length), false),
        fact('total', 'Migrations', String(per.length), false),
      )
    }
    if (lost !== '') {
      return back('partly', `A rollback is prepared and can be planned as its own change.${lost}`)
    }
    return available.every((r) => r['declaredSafety'] === 'safe')
      ? back(
          'yes',
          'A rollback is prepared, and its author calls it safe. It never runs by itself: a person plans it.',
        )
      : back(
          'partly',
          'A rollback is prepared, but its author does not call it safe: it can lose data written since.',
        )
  },
}

const migrationRollback: KindWords = {
  risks: ({ content, analysis }) => {
    const safety = text(content, 'safety')
    return [
      ...(safety === 'safe'
        ? []
        : safety === 'lossy'
          ? [danger('Its author says that this rollback loses data.')]
          : safety === 'unsafe'
            ? [danger('Its author calls this rollback unsafe.')]
            : [danger('Nobody has said whether this rollback is safe.')]),
      ...statementRisks(analysis),
      warning('Applications that already use the new structure may fail afterwards.'),
    ]
  },
  wayBack: ({ content, analysis }) =>
    text(content, 'safety') === 'safe' &&
    effects(analysis).known &&
    !effects(analysis).deletes &&
    effects(analysis).changed.length === 0 &&
    effects(analysis).calls.length === 0
      ? back(
          'partly',
          'A new migration can make the change again. This one is not undone by itself.',
        )
      : back(
          'partly',
          'A new migration can make the structure again, but data that this deletes comes back only from a backup.',
        ),
}

/** The remaining statements of a stopped migration, by the facts its resume plan holds. */
const migrationResume: KindWords = {
  risks: ({ content, analysis }) => {
    const facts = obj(content, 'facts')
    const compatibility = text(facts, 'compatibility')
    const lock = text(facts, 'lockSeverity')
    const cleanup = text(analysis, 'cleanup')
    const from = num(analysis, 'fromStatement')
    const total = num(analysis, 'statements')
    return [
      ...(compatibility === 'destructive'
        ? [danger('The remaining statements delete or shorten data for good, or remove objects.')]
        : []),
      ...(compatibility === 'data_rewrite'
        ? [warning('The remaining statements change rows that are already there.')]
        : []),
      ...(compatibility === undefined || compatibility === 'unknown'
        ? [danger('ExponetDB cannot tell whether the remaining statements delete data.')]
        : []),
      ...(lock === 'none' || lock === 'low'
        ? []
        : lock === 'medium'
          ? [warning('Applications that write to its tables may have to wait while this runs.')]
          : [danger('Applications that use its tables may have to wait until this is done.')]),
      ...(cleanup === undefined
        ? []
        : [
            warning(
              'First removes the unfinished index {cleanup}.',
              fact('cleanup', 'Removed first', cleanup),
            ),
          ]),
      ...(from !== undefined && total !== undefined && from >= total
        ? []
        : [
            danger(
              'This plan does not list the remaining statements. They can also change who may read or change data. Read them before you approve.',
            ),
          ]),
      ...(compatibility === 'potentially_breaking' || compatibility === 'destructive'
        ? [warning('Applications that still expect the old structure may fail afterwards.')]
        : []),
      from === undefined || total === undefined
        ? warning('The migration stopped halfway before. It can stop again and stay half done.')
        : from >= total
          ? info('All statements have run already. Only the check and the record are missing.')
          : warning(
              'It stopped halfway before and can stop again. It goes on at statement {from} of {total}.',
              // The plan counts from 0, a person from 1.
              fact('from', 'Goes on at statement', String(from + 1), false),
              fact('total', 'Statements', String(total), false),
            ),
      warning('Each finished statement stays, also when a later one fails.'),
    ]
  },
  wayBack: () =>
    back('no', 'Finished statements are not taken back. It takes a new corrective migration.'),
}

// ----- servers and PostgreSQL -----

/** A reload loads every changed file, not only what this plan writes. */
const LOADS_ALL = warning(
  'Settings that somebody else changed on the server but did not load take effect too.',
)

const configApply: KindWords = {
  what: 'Change the PostgreSQL settings of {subject}: {settings}.',
  shows: ['change'],
  facts: ({ content }) => {
    const changes = objects(obj(content, 'change'), 'changes').map((c) => {
      const value = c['value']
      const shown = value === null || value === undefined ? '(default)' : plain(String(value))
      return `${text(c, 'name') ?? '(not named)'} = ${shown}`
    })
    return [fact('settings', 'Settings', changes.length === 0 ? 'not stated' : listText(changes))]
  },
  risks: ({ analysis, content }) => [
    ...(analysis['needsRestart'] === true
      ? [
          warning(
            'Some of these settings take effect only after a restart, which is its own change.',
          ),
        ]
      : analysis['needsRestart'] === false
        ? []
        : [warning('The plan does not say whether a restart is needed.')]),
    ...(obj(content, 'change')['reload'] === false
      ? [warning('The settings are written but not loaded yet.')]
      : [LOADS_ALL]),
    warning('A wrong value can slow PostgreSQL down or keep it from starting next time.'),
  ],
  wayBack: ({ analysis }) => {
    const before = objects(analysis, 'parameters').map((p) => {
      const current = p['current']
      const shown =
        typeof current === 'string'
          ? plain(current)
          : current === null
            ? '(default)'
            : '(not shown)'
      return `${text(p, 'name') ?? '(not named)'} = ${shown}`
    })
    return before.length === 0
      ? back('partly', 'Plan the old values again. Note them first: this plan does not say them.')
      : back(
          'partly',
          'Plan the old values again: {before}. If PostgreSQL does not start any more, a person has to repair it on the server.',
          fact('before', 'Values before', listText(before)),
        )
  },
}

/** One step in words; a password is only named, never shown. */
function roleStepText(s: JsonObject): string {
  const role = text(s, 'role') ?? '(not named)'
  const member = text(s, 'member') ?? '(not named)'
  const setting = `${text(s, 'setting') ?? '(not named)'}${s['database'] === null || s['database'] === undefined ? '' : ` in ${String(s['database'])}`}`
  const attributes = Object.entries(obj(s, 'attributes'))
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k} ${v === true ? 'on' : v === false ? 'off' : String(v)}`)
  const having = attributes.length === 0 ? '' : ` (${attributes.join(', ')})`
  switch (text(s, 'op')) {
    case 'create_role':
      return `create ${role}${having}`
    case 'alter_role':
      return `change ${role}${having}`
    case 'set_password':
      return `new password for ${role}`
    case 'clear_password':
      return `remove the password of ${role}`
    case 'grant_membership':
      return `${member} gets the rights of ${role}${s['admin'] === true ? ' and may pass them on' : ''}`
    case 'revoke_membership':
      return `${member} loses the rights of ${role}`
    case 'set_role_setting':
      return `${role}: ${setting} = ${plain(String(s['value']))}`
    case 'reset_role_setting':
      return `${role}: ${setting} back to the default`
    default:
      return `${text(s, 'op') ?? 'an unknown step'} ${role}`
  }
}

const rolesApply: KindWords = {
  what: 'Change roles and their rights on {subject}: {steps}.',
  shows: ['change'],
  facts: ({ content }) => {
    const steps = objects(obj(content, 'change'), 'steps').map(roleStepText)
    return [fact('steps', 'Steps', steps.length === 0 ? 'not stated' : listText(steps))]
  },
  risks: ({ analysis, content }) => {
    const steps = objects(obj(content, 'change'), 'steps')
    const classes = objects(analysis, 'steps').map((s) => s['classification'])
    const critical = steps.filter((_, i) => classes[i] === 'critical').map(roleStepText)
    return [
      ...(critical.length === 0
        ? []
        : [
            danger(
              'Far-reaching: {strong}.',
              fact('strong', 'Far-reaching steps', listText(critical)),
            ),
          ]),
      ...(classes.length === steps.length && steps.length > 0
        ? []
        : [danger('The plan does not say how far-reaching these steps are.')]),
      warning('Applications that use these roles can gain or lose access at once.'),
    ]
  },
  wayBack: () =>
    back(
      'partly',
      'Plan the opposite steps. ExponetDB cannot delete a role that this creates, and cannot restore a password that this replaces or removes.',
    ),
}

const restart: KindWords = {
  what: 'Restart PostgreSQL on {subject}.',
  facts: ({ analysis }) => {
    const rows = objects(obj(analysis, 'observed'), 'connections')
    return rows.length === 0
      ? []
      : [
          fact(
            'connected',
            'Connected when planned',
            listText(
              rows.map((r) => `${text(r, 'role') ?? '(no role)'} (${num(r, 'count') ?? '?'})`),
            ),
          ),
        ]
  },
  risks: ({ analysis }) => {
    const observed = obj(analysis, 'observed')
    const seen = Object.keys(observed).length > 0
    const busy = (key: string) => (num(observed, key) ?? 0) > 0
    const standbys = objects(observed, 'replicationSlots').some((x) => x['active'] === true)
    return [
      danger('Every connection to this cluster is cut. Applications fail until it is up again.'),
      ...(seen
        ? []
        : [danger('The plan does not say whether a backup is running or who is connected.')]),
      ...(busy('activeBackups') ? [danger('A backup is running and would be broken off.')] : []),
      ...(busy('activeMaintenance')
        ? [warning('Maintenance work is running and would be broken off.')]
        : []),
      ...(standbys ? [warning('Copies on other servers fall behind until it is up again.')] : []),
      warning('If PostgreSQL does not come up again, a person has to repair it on the server.'),
    ]
  },
  wayBack: () =>
    back('no', 'A restart cannot be undone. Applications have to connect again by themselves.'),
}

// ----- the table -----

const restoreFacts = ({ content }: PlanFacts): Fact[] => {
  const source = obj(content, 'source')
  const label = text(source, 'label')
  const at = text(source, 'pointInTime')
  return [
    ...(label === undefined ? [] : [fact('backup', 'Backup', label)]),
    fact(
      'until',
      'Data as of',
      at ?? (label === undefined ? 'not stated' : 'the newest change the backup store holds'),
      false,
    ),
    fact('checked', 'Backup checked', text(source, 'verification') ?? 'not stated', false),
  ]
}

const endpointText = (e: JsonObject): string =>
  `${text(e, 'host') ?? '?'}:${num(e, 'port') ?? '?'}${e['kind'] === 'pooler' ? ' (pooler)' : ''}`

/** Whose session a signal ends: names a client chose itself, so untrusted. */
const sessionFacts = ({ content }: PlanFacts): Fact[] => {
  const session = obj(content, 'session')
  return (
    [
      ['role', 'Role', 'role'],
      ['application', 'Application', 'applicationName'],
      ['state', 'State when planned', 'state'],
    ] as const
  ).flatMap(([name, label, key]) => {
    const value = text(session, key)
    return value === undefined ? [] : [fact(name, label, value)]
  })
}

/** Migrations the database does not know (any more): they count as not applied and can run again. */
function reopened(content: JsonObject): Risk[] {
  const missing = num(obj(content, 'counts'), 'missing')
  if (missing === 0) return []
  return missing === undefined
    ? [danger('The plan does not say how many migrations count as not applied afterwards.')]
    : [
        danger(
          '{missing} recorded migrations are missing in the database. They count as not applied afterwards and can run again.',
          fact('missing', 'Missing in the database', String(missing), false),
        ),
      ]
}

const changesOf = ({ content }: PlanFacts): Fact[] => [
  fact('changes', 'New values', paramsText(content['changes']) || 'not stated'),
]

/** What the settings of a project do to its later migrations (`changed`: against an earlier value). */
function projectRules(settings: JsonObject, changed = false): Risk[] {
  const waived = Object.entries(obj(settings, 'evidenceOverride'))
    .filter(([, v]) => v === 'none')
    .map(([environment]) => environment)
  return [
    ...(waived.length === 0
      ? changed && 'evidenceOverride' in settings
        ? [info('Migrations have to be tried first again where the environment asks for it.')]
        : []
      : [
          danger(
            'Migrations may run without having been tried first in: {waived}.',
            fact('waived', 'Without a trial run', listText(waived)),
          ),
        ]),
    ...('executionRoles' in settings
      ? [
          danger(
            'Later migrations run with the rights of these database roles. A strong role can do more harm.',
          ),
        ]
      : []),
    ...('trustedExtensions' in settings
      ? [warning('Changes which extensions a migration may install.')]
      : []),
    ...('managedScope' in settings && changed
      ? [warning('Changes which part of a database ExponetDB watches for changes made outside.')]
      : []),
  ]
}

const FINAL_RECORD = back(
  'no',
  'This is final. It can only be registered again as a new record; the old one stays as history.',
)
const opposite =
  (sentence: string): (() => WayBack) =>
  () =>
    back('yes', sentence)

/** The words of every kind a plan can have. */
export const PLAN_WORDS: Readonly<Record<string, KindWords>> = {
  'migration.apply': migrationApply,
  'migration.rollback': migrationRollback,
  'migration.resume': migrationResume,
  'migration.verify': {
    what: 'Check again whether the migrations on {subject} did what they should.',
    risks: () => [
      info(
        'Tables and data stay as they are. The result is written to ExponetDB’s list in the database.',
      ),
    ],
    wayBack: () => back('not_needed', 'Only a check result is added, so there is nothing to undo.'),
  },
  'migration.baseline': {
    risks: () => [
      info('Only the list of applied migrations is written. Tables and data stay as they are.'),
      warning('If the recorded history is wrong, later migrations build on a wrong start.'),
    ],
    wayBack: () => back('no', 'A recorded history cannot be replaced or recorded a second time.'),
  },
  'migration.import.replay': {
    risks: () => [info('Runs on a scratch database only, never on the real one.')],
    wayBack: () => back('not_needed', 'The scratch database can be thrown away.'),
  },
  'migration.revisions.purge': {
    what: 'Delete old stored migration files of {subject} that no plan ever used.',
    risks: () => [
      warning('The deleted files cannot be read in ExponetDB any more.'),
      info('No database is touched. Migrations that ran keep their files.'),
    ],
    wayBack: () =>
      back(
        'no',
        'The files are deleted for good. They can only be uploaded again from their source.',
      ),
  },
  'ledger.reconcile': {
    what: 'Take over the migration list of {subject} into ExponetDB, as the database has it.',
    risks: ({ content }) => [
      ...reopened(content),
      info('The database is not changed. ExponetDB corrects its own copy of the list.'),
      warning('If the list in the database was changed by hand, that becomes the accepted state.'),
    ],
    wayBack: () => back('no', 'The earlier copy is replaced. Its rows are kept as history.'),
  },
  'drift.accept': {
    what: 'Accept the current structure of {subject} as correct, although no migration made it so.',
    risks: ({ analysis }) => {
      const security = num(analysis, 'securityRelevant')
      return [
        ...(security === undefined
          ? [danger('The plan does not say whether access rights or security are concerned.')]
          : []),
        ...(security !== undefined && security > 0
          ? [
              danger(
                '{security} of the differences concern access rights or security.',
                fact('security', 'Security differences', String(security), false),
              ),
            ]
          : []),
        warning('ExponetDB stops warning about these differences, also if nobody meant them.'),
        info('The database itself is not changed.'),
      ]
    },
    wayBack: () =>
      back('partly', 'The differences are not reported again. A migration can still correct them.'),
  },
  'operation.force_release': {
    what: 'Close a stuck change on {subject}: a person states how it ended.',
    facts: ({ analysis }) => {
      const kind = text(analysis, 'kind')
      return kind === undefined ? [] : [fact('stuck', 'Stuck change', kind, false)]
    },
    risks: () => [
      danger('If the statement is wrong, ExponetDB believes something that is not true.'),
      warning('The next change may start at once. Make sure that the stuck one no longer runs.'),
    ],
    wayBack: () => back('no', 'The stated outcome cannot be changed afterwards.'),
  },
  'connections.cancel': {
    what: 'Cancel the query that one session runs on {subject}.',
    shows: ['session'],
    facts: sessionFacts,
    risks: () => [warning('The application gets an error for this query. Its connection stays.')],
    wayBack: () => back('no', 'A canceled query is gone. The application has to run it again.'),
  },
  'connections.terminate': {
    what: 'Cut one connection to {subject}.',
    shows: ['session'],
    facts: sessionFacts,
    risks: () => [
      warning('The application loses this connection. What it had not finished is rolled back.'),
    ],
    wayBack: () => back('no', 'The connection is gone. The application has to connect again.'),
  },

  'postgres.restart': restart,
  'postgres.reload': {
    what: 'Load the changed PostgreSQL settings of {subject} without a restart.',
    risks: () => [LOADS_ALL, info('Connections stay open.')],
    wayBack: () => back('partly', 'Set the old values again and load the settings once more.'),
  },
  'postgres.config.apply': configApply,
  'postgres.roles.apply': rolesApply,
  'postgres.roles.verifier.set': {
    what: 'Set a new password for the role {roleName} on {subject}.',
    risks: () => [
      danger('Applications that still use the old password can no longer connect.'),
      info('Connections that are already open stay.'),
    ],
    wayBack: () =>
      back(
        'partly',
        'Set another password. ExponetDB does not know the old one and cannot restore it.',
      ),
  },
  'postgres.extensions.apply': {
    what: 'Install or update PostgreSQL extensions on {subject}: {extensions}.',
    shows: ['change'],
    facts: ({ content }) => {
      const change = obj(content, 'change')
      const steps = objects(change, 'steps').map((s) =>
        [text(s, 'op'), text(s, 'name'), text(s, 'version')]
          .filter((v) => v !== undefined)
          .join(' '),
      )
      return [
        fact('extensions', 'Extensions', steps.length === 0 ? 'not stated' : listText(steps)),
        fact('database', 'Database', text(change, 'database') ?? 'not stated'),
      ]
    },
    risks: () => [
      warning('An update can change functions that applications use.'),
      warning('An extension runs its own code inside the database.'),
    ],
    wayBack: () => back('no', 'ExponetDB cannot go back to an older version of an extension.'),
  },
  'postgres.hba.apply': {
    what: 'Change who may connect to {subject}, and from where.',
    shows: ['change'],
    facts: ({ analysis, content }) => [
      fact(
        'rules',
        'Rules afterwards',
        listText(
          objects(obj(content, 'change'), 'managedRules').map((r) =>
            Object.values(r)
              .filter((v) => v !== null)
              .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
              .join(' '),
          ),
        ) || (Array.isArray(obj(content, 'change')['managedRules']) ? 'none' : 'not stated'),
      ),
      fact(
        'foreign',
        'Rules kept from others',
        String(num(analysis, 'foreignRules') ?? '?'),
        false,
      ),
    ],
    risks: () => [
      danger('An application that no rule covers can no longer open a connection.'),
      LOADS_ALL,
      info('ExponetDB keeps its own access. Open connections stay.'),
    ],
    wayBack: () => back('yes', 'Plan the change again with the old rules.'),
  },
  'postgres.tls.rotate': {
    what: 'Replace the server certificate of {subject}.',
    shows: ['change'],
    facts: ({ content }) => {
      const change = obj(content, 'change')
      const names = [...strings(change, 'dnsNames'), ...strings(change, 'ipAddresses')]
      return [
        fact('names', 'Valid for', names.length === 0 ? 'not stated' : listText(names)),
        fact('days', 'Valid for days', String(num(change, 'validityDays') ?? 'not stated'), false),
      ]
    },
    risks: ({ content }) => [
      danger(
        'Applications that do not trust the new certificate or its names can no longer connect.',
      ),
      warning(
        'It ends after {days} days. Without a new one by then, connections that check it fail.',
        fact(
          'days',
          'Valid for days',
          String(num(obj(content, 'change'), 'validityDays') ?? 'an unknown number of'),
          false,
        ),
      ),
      LOADS_ALL,
    ],
    wayBack: () =>
      back(
        'partly',
        'The server keeps the old files until the next exchange. A person has to put them back.',
      ),
  },
  'credential.rotate': {
    what: 'Give ExponetDB’s own role {roleName} on {subject} a new password.',
    risks: () => [
      info('This is ExponetDB’s own role. Applications have their own.'),
      warning('If it fails halfway, ExponetDB may lose this access until a person sets it again.'),
    ],
    wayBack: () =>
      back('not_needed', 'The old password is not needed again. It can be changed any time.'),
  },

  'target.register': {
    risks: ({ analysis }) =>
      analysis['mode'] === 'observed'
        ? [info('Nothing is written to the database. ExponetDB only reads it.')]
        : [
            info(
              'Adds a schema named exponetdb to the database. Existing tables stay as they are.',
            ),
            warning(
              'From then on ExponetDB can change this database through plans. On production a person approves them by default.',
            ),
          ],
    wayBack: ({ analysis }) =>
      analysis['mode'] === 'observed'
        ? back('partly', 'The target can be decommissioned. Its path can never be used again.')
        : back(
            'partly',
            'The target can be decommissioned. The added schema stays, and its path can never be used again.',
          ),
  },
  'target.suspend': {
    what: 'Stop ExponetDB from changing {subject}.',
    risks: () => [
      info('Applications keep working. Only migrations and other changes to this database stop.'),
      warning('Restarts, settings and roles of its cluster can still be changed.'),
      warning('Until it is resumed, no migration runs, an urgent correction neither.'),
    ],
    wayBack: () =>
      back('yes', 'Resume the target. ExponetDB first checks that it is still the same database.'),
  },
  'target.resume': {
    what: 'Let ExponetDB change {subject} again.',
    risks: () => [
      warning('Changes may run again. Make sure that the reason for the stop is gone.'),
      info('ExponetDB first checks that it is still the same database.'),
    ],
    wayBack: opposite('Suspend the target again.'),
  },
  'target.decommission': {
    what: 'Remove {subject} from ExponetDB for good.',
    risks: () => [
      danger('ExponetDB no longer watches, changes or protects this database.'),
      info('The database itself and its data stay as they are. Applications keep working.'),
    ],
    wayBack: () =>
      back(
        'no',
        'This is final, and the path can never be used again. A database that ExponetDB managed keeps its mark and cannot be registered again while it has it.',
      ),
  },

  'registry.product.create': {
    risks: () => [RECORD_ONLY],
    wayBack: () => back('no', 'A product cannot be deleted. It can stay unused.'),
  },
  'registry.environment.create': {
    risks: ({ content }) => [
      ...(content['tier'] === 'prod' && content['evidenceFrom'] === null
        ? [danger('Migrations may run here without having been tried anywhere first.')]
        : []),
      RECORD_ONLY,
    ],
    wayBack: () =>
      back('partly', 'An environment cannot be deleted, but its settings can be changed.'),
  },
  'registry.environment.update': {
    what: 'Change the environment {subject}: {changes}.',
    shows: ['changes'],
    facts: changesOf,
    risks: ({ content }) => {
      const changes = obj(content, 'changes')
      return [
        ...('tier' in changes
          ? [danger('Changes whether the strict rules for production apply to its databases.')]
          : []),
        ...('evidenceFrom' in changes
          ? [
              changes['evidenceFrom'] === null
                ? danger(
                    'Migrations then no longer have to be tried anywhere before they run here.',
                  )
                : danger('Changes where a migration has to be tried before it may run here.'),
            ]
          : []),
        RECORD_ONLY,
      ]
    },
    wayBack: ({ content }) =>
      'tier' in obj(content, 'changes')
        ? back(
            'partly',
            'Change it back, but only while no live database and no migration role is registered in it.',
          )
        : back('yes', 'Change it back to the old values.'),
  },
  'registry.project.create': {
    risks: ({ content }) => [...projectRules(content), RECORD_ONLY],
    wayBack: () => back('partly', 'A project cannot be deleted, but its settings can be changed.'),
  },
  'registry.project.update': {
    what: 'Change the project {subject}: {changes}.',
    shows: ['changes'],
    facts: changesOf,
    risks: ({ content }) => [...projectRules(obj(content, 'changes'), true), RECORD_ONLY],
    wayBack: opposite('Change it back to the old values.'),
  },
  'registry.server.create': {
    risks: () => [RECORD_ONLY],
    wayBack: opposite('Retire the server record.'),
  },
  'registry.server.retire': {
    what: 'Retire the server {subject} in ExponetDB.',
    risks: () => [RECORD_ONLY, warning('ExponetDB no longer lists or manages this server.')],
    wayBack: () => FINAL_RECORD,
  },
  'registry.cluster.register': {
    what: 'Tell ExponetDB about the PostgreSQL cluster {subject} at {addresses}.',
    shows: ['endpoints'],
    facts: ({ content }) => {
      const at = objects(content, 'endpoints').map(endpointText)
      return [fact('addresses', 'Address', at.length === 0 ? 'not stated' : listText(at))]
    },
    risks: () => [
      info(
        'Only a record is made. Nothing changes on the cluster, and no database is managed yet.',
      ),
      warning(
        'ExponetDB will connect to this address and trust this certificate. Compare both with the server.',
      ),
    ],
    wayBack: opposite('Retire the cluster record. Nothing on the cluster has to be cleaned up.'),
  },
  'registry.cluster.confirm': {
    what: 'Confirm that {subject} is the cluster ExponetDB reached, and remember its identity.',
    risks: () => [
      warning('If it is the wrong cluster, everything planned later goes to the wrong one.'),
      info('Nothing changes on the cluster.'),
    ],
    wayBack: () =>
      back(
        'partly',
        'The remembered identity cannot be changed. Retire the record and register again.',
      ),
  },
  'registry.cluster.retire': {
    what: 'Retire the cluster {subject} in ExponetDB, with its addresses and access.',
    risks: () => [
      danger('ExponetDB no longer reaches, watches or manages this cluster.'),
      info('The cluster and its data stay as they are. Applications keep working.'),
    ],
    wayBack: () => FINAL_RECORD,
  },
  'registry.cluster.adopt_agent': {
    what: 'Let the agent on the server manage {subject} from now on.',
    risks: () => [
      warning(
        'Restarts, settings and backups can then be planned in ExponetDB. On production a person approves them by default.',
      ),
      info('Nothing changes on the cluster right now.'),
    ],
    wayBack: () => back('no', 'A cluster can never go back to being managed without the agent.'),
  },
  'registry.cluster.declare_tier': {
    what: 'State that {subject} is a {tier} cluster.',
    shows: ['declaredTier'],
    facts: ({ content }) => {
      const tier = text(content, 'declaredTier')
      return [
        fact(
          'tier',
          'Stated as',
          tier === 'prod'
            ? 'production'
            : tier === 'nonprod'
              ? 'non-production'
              : (tier ?? 'unknown'),
          tier !== 'prod' && tier !== 'nonprod',
        ),
      ]
    },
    risks: ({ content }) => [
      text(content, 'declaredTier') === 'nonprod'
        ? danger('The strict rules for production no longer protect it by this statement.')
        : info('The strict rules for production then apply to registering databases on it.'),
      RECORD_ONLY,
    ],
    wayBack: () => back('yes', 'State the other tier. The statement can be changed, not removed.'),
  },
  'registry.cluster.declare_memory_limit': {
    what: 'State the memory limit of {subject}: {memoryLimit}.',
    risks: ({ content }) => [
      text(content, 'memoryLimit') === 'none'
        ? info('AI agents may then not read rows from its databases.')
        : danger(
            'AI agents may then read rows here where the rules allow it. Check that it is true.',
          ),
      RECORD_ONLY,
    ],
    wayBack: () => back('yes', 'State the other value. The statement can be changed, not removed.'),
  },
  'registry.endpoint.add': {
    what: 'Add the address {address} to {subject}.',
    shows: ['endpoint'],
    facts: ({ content }) => [fact('address', 'Address', endpointText(obj(content, 'endpoint')))],
    risks: ({ analysis }) => [
      ...(analysis['probe'] === 'matches'
        ? [info('ExponetDB reached this address, and it is the same cluster.')]
        : [
            danger(
              'ExponetDB could not check that this address is the same cluster. A wrong one stops changes on its databases.',
            ),
          ]),
      info('Nothing changes on the cluster.'),
    ],
    wayBack: opposite('Retire the address again.'),
  },
  'registry.endpoint.retire': {
    what: 'Stop using an address of {subject}.',
    facts: ({ analysis }) => {
      const label = text(analysis, 'label')
      return label === undefined ? [] : [fact('address', 'Address', label)]
    },
    risks: () => [
      warning('If the other addresses fail, ExponetDB can no longer reach this cluster.'),
      info('Applications are not affected. They connect by themselves.'),
    ],
    wayBack: opposite('Add the address again.'),
  },
  'registry.database.register': {
    what: 'Tell ExponetDB about the database {name} on {subject}.',
    risks: () => [RECORD_ONLY],
    wayBack: opposite('Retire the database record.'),
  },
  'registry.database.retire': {
    what: 'Retire the record of a database on {subject}.',
    facts: ({ analysis }) => {
      const name = text(analysis, 'name')
      return name === undefined ? [] : [fact('database', 'Database', name)]
    },
    risks: () => [
      info('The database itself and its data stay as they are.'),
      warning('ExponetDB no longer lists it.'),
    ],
    wayBack: () => back('yes', 'The database can be registered again as a new record.'),
  },
  'registry.execution_role_binding.set': {
    what: 'Set which database roles migrations run as in {subject}: {roles}.',
    shows: ['roles'],
    facts: ({ content }) => [
      fact('roles', 'Roles', paramsText(content['roles']) || 'the roles of the project'),
    ],
    risks: () => [
      danger(
        'Later migrations run with the rights of these roles. A strong role can do more harm.',
      ),
      warning('Waiting migration plans have to be made again.'),
    ],
    wayBack: opposite('Set the old roles again.'),
  },
  'registry.execution_role_exception.declare': {
    what: 'Allow migrations in {subject} to run as {role}, which ignores row security.',
    risks: () => [
      danger('Such migrations can read and change the rows of every customer or tenant.'),
    ],
    wayBack: opposite('Revoke the exception. What a migration did until then stays.'),
  },
  'registry.execution_role_exception.revoke': {
    what: 'No longer allow migrations in {subject} to run as a role that ignores row security.',
    facts: ({ analysis }) => {
      const role = text(analysis, 'role')
      return role === undefined ? [] : [fact('role', 'Role', role)]
    },
    risks: () => [
      warning('Migrations as this role are refused until it no longer ignores row security.'),
      warning('Waiting plans that use the exception have to be made again.'),
    ],
    wayBack: opposite('Declare the exception again.'),
  },

  'node.enroll': {
    what: 'Let a new agent on the server {subject} join ExponetDB.',
    risks: () => [
      danger(
        'Whoever has the one-time code within 30 minutes can join as this server. Keep it secret.',
      ),
    ],
    wayBack: () =>
      back(
        'partly',
        'An unused code ends by itself after 30 minutes. A node that joined can be revoked.',
      ),
  },
  'node.revoke': {
    what: 'Shut out the agent {subject}.',
    risks: () => [
      danger('ExponetDB can no longer manage or back up through this server.'),
      warning('Waiting jobs are canceled. How a running job ends stays unknown.'),
      info('PostgreSQL and the applications keep working.'),
    ],
    wayBack: () =>
      back('no', 'The agent cannot come back as it was. The server has to join again as new.'),
  },
  'node.decommission': {
    what: 'Remove the agent {subject} for good.',
    risks: () => [
      danger('ExponetDB can no longer manage or back up through this server.'),
      warning('Waiting jobs are canceled. How a running job ends stays unknown.'),
      info('PostgreSQL and the applications keep working.'),
    ],
    wayBack: () => back('no', 'This is final. The server has to join again as new.'),
  },
  'node.inspect': reads('Let the agent {subject} look at its server and report back.'),
  'node.config.update': {
    what: 'Change which signing keys the agent {subject} accepts for its jobs.',
    risks: () => [
      danger('Whoever holds an accepted key can give this server jobs.'),
      warning('If the keys do not match, the agent refuses all jobs until a person repairs it.'),
    ],
    wayBack: () =>
      back(
        'no',
        'A removed key cannot be accepted again. An added key can be removed only after a newer one has replaced it.',
      ),
  },

  'backup.repository.adopt': {
    what: 'Watch an existing backup store of {subject}.',
    risks: () => [
      info('ExponetDB only reads the list of backups. Backups and settings stay as they are.'),
    ],
    wayBack: opposite('Retire the record of the backup store. No backup is deleted.'),
  },
  'backup.repository.ownership': {
    what: 'Let ExponetDB start backups in the backup store of {subject}.',
    risks: () => [
      warning('Backups can put load on the server and use up storage.'),
      info('Existing backups, schedules and keys stay as they are.'),
    ],
    wayBack: () => back('no', 'ExponetDB has no change yet that takes this permission back.'),
  },
  'backup.repository.retire': {
    what: 'Stop counting a backup store as protection for {subject}.',
    facts: ({ analysis }) => {
      const n = num(analysis, 'backupsListed')
      return n === undefined ? [] : [fact('listed', 'Backups listed there', String(n), false)]
    },
    risks: () => [
      danger(
        'ExponetDB no longer watches these backups. Without another store there is no protection.',
      ),
      info('No backup is deleted.'),
    ],
    wayBack: () => FINAL_RECORD,
  },
  'backup.repository.attest_offline_key': {
    what: 'State that a copy of the backup key of {subject} is kept offline.',
    risks: () => [
      danger(
        'ExponetDB believes this without a check. If it is not true, backups may be unreadable one day.',
      ),
    ],
    wayBack: () =>
      back('no', 'The statement cannot be taken back. A newer one can replace its date.'),
  },
  'backup.policy.set': {
    what: 'Write down how often {subject} should be backed up and how long backups are kept.',
    shows: ['body'],
    risks: () => [
      warning('Looser goals mean that ExponetDB warns later when backups are missing.'),
      info(
        'The timers on the server decide when a backup runs. They stay as they are, and no backup is deleted.',
      ),
    ],
    facts: ({ content }) => [
      fact('policy', 'New rules', paramsText(content['body']) || 'not stated'),
    ],
    wayBack: opposite('Set the old rules again.'),
  },
  'backup.catalog.refresh': reads('Read the list of backups of {subject}.'),
  'backup.run': {
    what: 'Make a backup of {subject} now.',
    risks: () => [
      warning('It puts load on the server and uses storage while it runs.'),
      info('Existing backups are not deleted.'),
    ],
    wayBack: () => back('not_needed', 'A backup changes no data, so there is nothing to undo.'),
  },
  'backup.verify': reads('Check whether a backup of {subject} is complete and readable.'),
  'restore.drill': {
    what: 'Try out a backup of {subject} in a separate, temporary place.',
    shows: ['source'],
    facts: restoreFacts,
    risks: () => [
      info('The real database is not touched.'),
      warning('It uses disk space and puts load on the server while it runs.'),
    ],
    wayBack: () =>
      back(
        'not_needed',
        'The temporary copy is deleted afterwards. If that fails, a person has to discard it.',
      ),
  },
  'restore.execute': {
    what: 'Restore a backup of {subject} into a new cluster beside the old one.',
    shows: ['source'],
    facts: restoreFacts,
    risks: () => [
      info(
        'The old database stays, and applications keep using it. The copy is checked and then stopped.',
      ),
      warning(
        'ExponetDB cannot switch applications over to the copy yet. A person has to do that.',
      ),
      warning('The copy lacks everything written after the time it is restored to.'),
      warning('It uses as much disk space as the database and puts load on the server.'),
    ],
    wayBack: opposite('Discard the restored copy.'),
  },
  'restore.discard': {
    what: ({ content }) =>
      content['purpose'] === 'drill'
        ? 'Delete the temporary copy of {subject}.'
        : 'Delete the restored copy of {subject}.',
    risks: ({ content }) =>
      content['purpose'] === 'drill'
        ? [info('The real database and its backups stay as they are.')]
        : [
            danger(
              'Everything in the restored copy is deleted, also what was written there since.',
            ),
            info('The old database and its backups stay as they are.'),
          ],
    wayBack: () =>
      back('no', 'The copy is gone. As long as the backup exists, it can be restored again.'),
  },

  'access.role_binding.create': {
    risks: ({ content }) => {
      const role = text(content, 'roleId')
      return [
        warning('These rights apply at once. The rules for approvals still apply.'),
        ...(text(content, 'expiresAt') === undefined
          ? [warning('The access has no end. It stays until somebody removes it.')]
          : []),
        ...(role !== undefined && !isBuiltInRoleId(role)
          ? [danger('ExponetDB does not know what this role allows.')]
          : []),
      ]
    },
    wayBack: opposite('Remove the role again. What the person did until then stays.'),
  },
  'access.role_binding.delete': {
    risks: () => [
      warning('The person loses this access at once. Work they have started may stop.'),
    ],
    wayBack: opposite('Give the role again.'),
  },
  'access.policy_settings.update': {
    risks: () => [
      danger(
        'This rule protects databases. A looser value lets changes through with fewer checks.',
      ),
    ],
    wayBack: ({ analysis }) => {
      const before = paramsText(analysis['before'])
      return before === ''
        ? back('yes', 'Set the old value again.')
        : back(
            'yes',
            'Set the value that applied before again: {before}.',
            fact('before', 'Value before', before),
          )
    },
  },
  'access.identity.enable': {
    what: 'Let {person} sign in again.',
    risks: () => [warning('Roles that the person still has apply again at once.')],
    wayBack: opposite('Disable the person again.'),
  },
  'access.identity.erase': {
    what: 'Delete the personal data of {person} for good.',
    risks: () => [
      danger(
        'Name, e-mail, sign-in, sessions and roles are deleted. The person is locked out at once.',
      ),
      info('The audit log stays, without the name.'),
    ],
    wayBack: () => back('no', 'This is final. The person has to be invited again as somebody new.'),
  },
  'notify.channel.create': {
    what: 'Send warnings and messages to the new address {endpointHost}.',
    risks: () => [
      warning('Messages about your databases then leave ExponetDB for this address. Check it.'),
    ],
    wayBack: opposite('Switch the channel off. Messages already sent stay with the receiver.'),
  },
  'notify.channel.change': {
    what: 'Change where warnings and messages go: {endpointHost}, then {state}.',
    risks: ({ analysis }) => [
      ...(analysis['stateAfter'] === 'disabled'
        ? [danger('No more warnings go out through this channel.')]
        : []),
      ...(analysis['endpointChanged'] === true
        ? [warning('Messages go to another address from then on. Check it.')]
        : []),
      info('Databases are not touched.'),
    ],
    wayBack: () =>
      back('partly', 'Change it back. ExponetDB does not show the old address and secret again.'),
  },
}

const UNKNOWN: KindWords = {
  risks: () => [
    danger('ExponetDB has no description of what can go wrong with this kind of change.'),
  ],
  wayBack: () => back('unknown', 'ExponetDB does not know whether this can be undone.'),
}

export function wordsOf(kind: string): KindWords {
  return (Object.hasOwn(PLAN_WORDS, kind) ? PLAN_WORDS[kind] : undefined) ?? UNKNOWN
}

const ORDER = { danger: 0, warning: 1, info: 2 } as const

/**
 * What can go wrong and how the change is undone. A plan that overrides rules under break-glass
 * says so first, whatever its kind. The most severe risk comes first; the rest keep their order.
 */
export function planNotes(
  kind: string,
  plan: PlanFacts,
  policy: JsonValue | undefined,
): { readonly risks: Risk[]; readonly wayBack: WayBack } {
  const words = wordsOf(kind)
  const overridden = isJsonObject(policy) ? strings(policy, 'overriddenRules') : []
  const risks = [
    ...(overridden.length === 0
      ? []
      : [
          danger(
            'Emergency access switches off these safety rules: {overridden}.',
            fact('overridden', 'Rules switched off', listText(overridden)),
          ),
        ]),
    ...words.risks(plan),
  ]
  const ordered = risks
    .map((risk, i) => ({ risk, i }))
    .sort((a, b) => ORDER[a.risk.severity] - ORDER[b.risk.severity] || a.i - b.i)
    .map(({ risk }) => risk)
  const over = ordered.length - MAX_RISKS + 1
  return {
    risks:
      over <= 1
        ? ordered
        : [
            // Never cut unseen: the last place says how many more there are.
            ...ordered.slice(0, MAX_RISKS - 1),
            warning(
              '{more} more points are only in the full plan. Open it before you decide.',
              fact('more', 'More points', String(over), false),
            ),
          ],
    wayBack: words.wayBack(plan),
  }
}
