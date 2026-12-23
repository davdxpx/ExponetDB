import { isPartialRolePlan } from '@exponetdb/auth'
import {
  actionDefinition,
  type ConfirmationRequirements,
  isActionId,
  isBuiltInRoleId,
  PERMISSIONS,
  rolePermissions,
} from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isId, isJsonArray, isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import {
  cut,
  deletedText,
  type Fact,
  fact,
  listText,
  MAX_FACTS,
  type PlanFacts,
  paramsText,
  planNotes,
  sqlName,
  statementsText,
  wordsOf,
} from './plan-words.ts'
import { withoutLocation } from './views.ts'

/**
 * The readable side of a stored plan (maturation walkthroughs UXT-2 F5, F10
 * and UXT-3 F-4): what it changes in one sentence with its key facts, and
 * the real subject a person confirms (target, cluster, node, server, person,
 * policy rule or the installation) with whether production is affected.
 * Derived from the stored plan body and the registry's names; every name is
 * data the interfaces render as untrusted text. The sentence carries
 * `{fact}` placeholders, never a name, so an interface can render each fact
 * inertly; the sentence itself is ExponetDB's own text.
 */
type Summary = ConfirmationRequirements['summary']
type Subject = ConfirmationRequirements['subject']

function text(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

async function one(q: Queryable, sql: string, id: string): Promise<string | undefined> {
  const { rows } = await q.query('application.plan_summary.name', sql, [id])
  return rows[0]?.textOrNull('name') ?? undefined
}

/**
 * A registry or identity id as a person reads it; the id itself when its name cannot be read.
 * A person without a name shows their address, except where `address` is false.
 */
async function nameOf(q: Queryable, id: string, address = true): Promise<string> {
  const found = isId('idn', id)
    ? await one(
        q,
        `SELECT coalesce(display_name, ${address ? 'email, ' : ''}kind || ' #' || label_number) AS name FROM auth.identities WHERE identity_id = $1`,
        id,
      )
    : isId('tgt', id)
      ? await one(q, 'SELECT path AS name FROM registry.targets WHERE target_id = $1', id)
      : isId('cls', id)
        ? await one(
            q,
            'SELECT display_name AS name FROM registry.clusters WHERE cluster_id = $1',
            id,
          )
        : isId('srv', id)
          ? await one(
              q,
              'SELECT display_name AS name FROM registry.servers WHERE server_id = $1',
              id,
            )
          : isId('prd', id)
            ? await one(q, 'SELECT slug AS name FROM registry.products WHERE product_id = $1', id)
            : isId('prj', id)
              ? await one(
                  q,
                  `SELECT p.slug || '/' || j.slug AS name FROM registry.projects j
                     JOIN registry.products p ON p.product_id = j.product_id WHERE j.project_id = $1`,
                  id,
                )
              : isId('env', id)
                ? await one(
                    q,
                    `SELECT p.slug || ' ' || e.slug AS name FROM registry.environments e
                       JOIN registry.products p ON p.product_id = e.product_id WHERE e.environment_id = $1`,
                    id,
                  )
                : isId('dbs', id)
                  ? await one(q, 'SELECT name FROM registry.databases WHERE database_id = $1', id)
                  : undefined
  return found ?? id
}

/** Names of members that read badly when only split into words. */
const LABELS: Readonly<Record<string, string>> = { caBundle: 'Certificate' }

function humanize(key: string): string {
  const label = Object.hasOwn(LABELS, key) ? LABELS[key] : undefined
  if (label !== undefined) return label
  const words = key
    .replace(/Id$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

async function scopeText(q: Queryable, scope: JsonValue | undefined): Promise<string> {
  if (!isJsonObject(scope)) return 'an unknown scope'
  const kind = scope['kind']
  if (kind === 'global') return 'everything (global)'
  for (const key of ['productId', 'projectId', 'environmentId', 'targetId']) {
    const id = text(scope[key])
    if (id !== undefined) return `${String(kind)} ${await nameOf(q, id)}`
  }
  return 'an unknown scope'
}

/**
 * The permissions a built-in role carries, as one line (UXT-3 N-1). For a
 * service account the human-only permissions are left out: the engine never
 * grants them to a non-human principal (REV-ACC R-17).
 */
function permissionsText(role: string | undefined, service: boolean): string {
  if (role === undefined || !isBuiltInRoleId(role)) return 'not known'
  return cut(
    rolePermissions(role)
      .filter((p) => !service || !PERMISSIONS[p].humanOnly)
      .join(', '),
  )
}

async function isServiceIdentity(q: Queryable, identityId: string | undefined): Promise<boolean> {
  if (identityId === undefined || !isId('idn', identityId)) return false
  const { rows } = await q.query(
    'application.plan_summary.identity_kind',
    'SELECT kind FROM auth.identities WHERE identity_id = $1',
    [identityId],
  )
  return rows[0]?.text('kind') === 'service'
}

/** A binding's role, scope and end, read from the Control Store (null end: none). */
async function bindingOf(
  q: Queryable,
  bindingId: string | undefined,
): Promise<{ role: string; scope: JsonObject; ends: string | null } | undefined> {
  if (bindingId === undefined || !isId('rlb', bindingId)) return undefined
  const { rows } = await q.query(
    'application.plan_summary.binding',
    `SELECT role_id, scope_kind, scope_id,
            to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends
       FROM auth.role_bindings WHERE binding_id = $1`,
    [bindingId],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  const kind = row.text('scope_kind')
  const id = row.textOrNull('scope_id')
  const key =
    kind === 'product'
      ? 'productId'
      : kind === 'project'
        ? 'projectId'
        : kind === 'environment'
          ? 'environmentId'
          : kind === 'target'
            ? 'targetId'
            : undefined
  return {
    role: row.text('role_id'),
    scope: key === undefined || id === null ? { kind } : { kind, [key]: id },
    ends: row.textOrNull('ends'),
  }
}

/** Members that only repeat the plan's subject, bind it technically or are a second id of it. */
const TECHNICAL = new Set([
  'argsHash',
  'generation',
  'localName',
  'revision',
  'systemIdentifier',
  'verifierId',
  'secretId',
])

/**
 * The top-level members of the content as facts, ids resolved to names. What is not shown (a
 * nested member, or one beyond the limit) is named in a last fact, never dropped silently.
 */
async function contentFacts(
  q: Queryable,
  content: JsonObject,
  known: { readonly keys: ReadonlySet<string>; readonly values: ReadonlySet<string> },
  room: number,
): Promise<Fact[]> {
  const facts: Fact[] = []
  const hidden: string[] = []
  for (const [key, value] of Object.entries(content)) {
    if (value === null || known.keys.has(key)) continue
    if (isJsonObject(value) && Object.keys(value).length === 0) continue
    if (TECHNICAL.has(key) || isJsonObject(value)) {
      hidden.push(humanize(key).toLowerCase())
    } else if (typeof value === 'string') {
      const id = /Id$/.test(key)
      const name = id ? await nameOf(q, value) : value
      // The subject again: its id, or the display name of a record this plan creates. Any other
      // member that happens to be named like the subject (a role, a database) is shown.
      if ((id || key === 'displayName') && (known.values.has(name) || known.values.has(value)))
        continue
      facts.push(fact(key, `${humanize(key)}${id && name === value ? ' id' : ''}`, name))
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      facts.push(fact(key, humanize(key), String(value), false))
    } else if (isJsonArray(value)) {
      const texts = value.filter((v): v is string => typeof v === 'string')
      facts.push(
        texts.length === value.length && texts.length > 0 && !texts.some((v) => isIdText(v))
          ? fact(key, humanize(key), listText(texts))
          : fact(key, humanize(key), `${value.length} item${value.length === 1 ? '' : 's'}`, false),
      )
    }
  }
  const over = facts.length + (hidden.length > 0 ? 1 : 0) > room
  const shown = over ? facts.slice(0, Math.max(0, room - 1)) : facts
  const rest = [...facts.slice(shown.length).map((f) => f.label.toLowerCase()), ...hidden]
  return rest.length === 0
    ? shown
    : [...shown, fact('notShown', 'Only in the full plan', listText(rest), false)]
}

const isIdText = (value: string): boolean => /^[a-z]{3}_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value)

function titleOf(kind: string): string {
  return isActionId(kind) ? actionDefinition(kind).title : 'A change'
}

/** What ends, what stays and what is dropped when a stopped migration is given up. */
function giveUpSummary(content: JsonObject, subject: JsonObject): Summary {
  const item = isJsonArray(content['migrations']) ? content['migrations'][0] : undefined
  const migration = isJsonObject(item)
    ? (text(item['name']) ?? text(item['migrationId']))
    : undefined
  const giveUp = isJsonObject(content['giveUp']) ? content['giveUp'] : {}
  const cleanup = isJsonObject(giveUp['cleanup']) ? giveUp['cleanup'] : undefined
  const stopped = isJsonObject(giveUp['stopped']) ? giveUp['stopped'] : undefined
  const kept = isJsonObject(stopped?.['invalidIndex']) ? stopped['invalidIndex'] : undefined
  const finished = giveUp['finishedCount']
  const unproven = stopped !== undefined && stopped['nothingElseLeft'] !== true
  const index =
    cleanup === undefined
      ? undefined
      : sqlName(`${text(cleanup['schema'])}.${text(cleanup['name'])}`)
  return {
    sentence: `Give up the stopped migration {migration} on {target}: it stays not applied, and what ${unproven ? 'is proven to have finished' : 'finished'} ({finished} ${finished === 1 ? 'statement' : 'statements'}) stays${index === undefined ? '' : '; the invalid index {index} is dropped'}.`,
    facts: [
      fact('migration', 'Migration', migration ?? 'not named'),
      fact('target', 'Target', text(subject['targetPath']) ?? 'not named'),
      fact('finished', 'Finished statements that stay', String(finished ?? 'unknown'), false),
      ...(index === undefined ? [] : [fact('index', 'Index to drop', index)]),
      ...(kept === undefined
        ? []
        : [
            fact(
              'kept',
              'Invalid index that stays',
              sqlName(`${text(kept['schema'])}.${text(kept['name'])}`),
            ),
          ]),
      ...(stopped?.['nothingElseLeft'] === false
        ? [fact('unproven', 'Not provable', 'whether the stopped statement left something', false)]
        : []),
    ],
  }
}

/** The members a summary may read: a backup repository's location is withheld as in every read. */
function readable(plan: PlanRecord): PlanFacts {
  const raw = plan.body['content']
  const content = plan.kind.startsWith('backup.') && raw !== undefined ? withoutLocation(raw) : raw
  const analysis = plan.body['analysis']
  const subject = plan.body['subject']
  return {
    content: isJsonObject(content) ? content : {},
    analysis: isJsonObject(analysis) ? analysis : {},
    production: !(isJsonObject(subject) && subject['tier'] === 'nonprod'),
  }
}

/** What is special about a role given in one product or project (authorization.md §3.4). */
function reachFacts({ analysis }: PlanFacts): Fact[] {
  return [
    ...(analysis['endsWithGiver'] === true
      ? [fact('endReason', 'Why it ends then', 'the giver’s own role ends then', false)]
      : []),
    ...(analysis['needsApprovalAbove'] === true
      ? [
          fact(
            'approvedAbove',
            'Who has to approve',
            'somebody whose role reaches further than the giver’s, not the giver and not this person',
            false,
          ),
        ]
      : []),
  ]
}

/**
 * The live roles somebody gave there, which stay when they lose the role that manages access
 * (authorization.md §3.4): one fact each, as many as fit; the stored change holds the whole list.
 */
async function rolesGivenFacts(
  q: Queryable,
  { analysis }: PlanFacts,
  address: boolean,
  room: number,
): Promise<Fact[]> {
  const given = (isJsonArray(analysis['rolesGiven']) ? analysis['rolesGiven'] : []).filter(
    isJsonObject,
  )
  const shown = given.length > room ? given.slice(0, room - 1) : given
  const facts: Fact[] = []
  for (const [index, role] of shown.entries()) {
    const person = text(role['identityId'])
    const where = text(role['scopeId'])
    const who = person === undefined ? 'somebody' : await nameOf(q, person, address)
    const on = where === undefined ? 'everything' : await nameOf(q, where)
    facts.push(
      fact(
        `rolesGiven${index + 1}`,
        'Role they gave there, which stays',
        `${who}: ${text(role['roleId'])} on ${text(role['scopeKind'])} ${on}`,
      ),
    )
  }
  const more = given.length - shown.length
  if (more > 0) {
    facts.push(
      fact(
        'rolesGivenMore',
        'More roles they gave there, which stay',
        `${more}${analysis['moreRolesGiven'] === true ? ' or more' : ''}; the stored change and the page Project roles list them`,
        false,
      ),
    )
  }
  return facts
}

/** What a plan changes, what can go wrong and how it is undone, for the person who approves it. */
export async function planSummary(q: Queryable, plan: PlanRecord): Promise<Summary> {
  const facts = readable(plan)
  return {
    ...(await planChange(q, plan, facts)),
    ...planNotes(plan.kind, facts, plan.body['policy']),
  }
}

/** The plan's change in one sentence with placeholders and its key facts. */
async function planChange(q: Queryable, plan: PlanRecord, read: PlanFacts): Promise<Summary> {
  const { content } = read
  const words = wordsOf(plan.kind)
  const what = typeof words.what === 'function' ? words.what(read) : words.what
  const subject = isJsonObject(plan.body['subject']) ? plan.body['subject'] : {}
  // Whoever has a role in one product or project reads such a plan: it shows no address.
  const address = !isPartialRolePlan(plan)
  switch (plan.kind) {
    case 'access.role_binding.create': {
      // Maturation round 2 (UXT-3 N-1, N-2): what the role allows there, until when, and why.
      const identity = text(content['identityId'])
      const role = text(content['roleId'])
      const ends = text(content['expiresAt'])
      const purpose = text(content['purpose'])
      const reason = text(content['reason'])
      const facts = [
        fact(
          'person',
          'Person',
          identity === undefined ? 'not named' : await nameOf(q, identity, address),
        ),
        fact('role', 'Role', role ?? 'not named'),
        fact('scope', 'Applies to', await scopeText(q, content['scope'])),
        fact(
          'allows',
          'What the role allows there',
          permissionsText(role, await isServiceIdentity(q, identity)),
          false,
        ),
        fact('ends', 'Access ends', ends === undefined ? 'no end (until removed)' : ends, false),
        ...reachFacts(read),
        ...(purpose === 'incident' ? [fact('purpose', 'Purpose', 'incident access', false)] : []),
        ...(reason === undefined ? [] : [fact('reason', 'Reason', reason)]),
      ]
      return {
        sentence:
          ends === undefined
            ? 'Give {person} the role {role} on {scope} with no end.'
            : purpose === 'incident'
              ? 'Give {person} the role {role} on {scope} until {ends} as incident access.'
              : 'Give {person} the role {role} on {scope} until {ends}.',
        facts,
      }
    }
    case 'access.role_binding.delete': {
      // UXT-3 N-3: the removal content names only the binding; its role, scope and end are read
      // from the binding itself (they never change once written).
      const identity = text(content['identityId'])
      const binding = await bindingOf(q, text(content['bindingId']))
      const facts = [
        fact(
          'person',
          'Person',
          identity === undefined ? 'not named' : await nameOf(q, identity, address),
        ),
        fact('role', 'Role', binding?.role ?? 'not named'),
        fact(
          'scope',
          'Applies to',
          binding === undefined ? 'an unknown scope' : await scopeText(q, binding.scope),
        ),
        ...(binding?.ends === undefined || binding.ends === null
          ? []
          : [fact('ends', 'Would end', binding.ends, false)]),
      ]
      facts.push(...(await rolesGivenFacts(q, read, address, MAX_FACTS - facts.length)))
      return { sentence: 'Remove the role {role} of {person} on {scope}.', facts }
    }
    case 'access.policy_settings.update': {
      const scopeKind = text(content['scopeKind']) ?? 'installation'
      const scopeId = text(content['scopeId'])
      return {
        sentence: 'Set the policy rule {rule} for {scope} to {params}.',
        facts: [
          fact('rule', 'Rule', text(content['ruleId']) ?? 'not named'),
          fact(
            'scope',
            'Applies to',
            scopeId === undefined || scopeId === '' || scopeKind === 'installation'
              ? 'the whole installation'
              : `${scopeKind} ${await nameOf(q, scopeId)}`,
          ),
          fact('params', 'New parameters', paramsText(content['params'])),
        ],
      }
    }
    default:
      break
  }
  if (plan.kind.startsWith('access.identity.') || plan.kind.startsWith('access.')) {
    const identity = text(content['identityId'])
    if (identity !== undefined) {
      return {
        sentence: what ?? `${titleOf(plan.kind)}: {person}.`,
        facts: [fact('person', 'Person', await nameOf(q, identity))],
      }
    }
  }
  if (plan.kind === 'migration.give_up') return giveUpSummary(content, subject)
  if (plan.kind.startsWith('migration.') && plan.kind !== 'migration.revisions.purge') {
    // The migrations a plan runs (maturation round 2, UXT-5 N3): by name, so two waiting
    // production changes differ on the queue without opening them. Names are bundle data.
    const items = isJsonArray(content['migrations']) ? content['migrations'] : undefined
    const names = (items ?? [])
      .map((m) => (isJsonObject(m) ? (text(m['name']) ?? text(m['migrationId'])) : undefined))
      .filter((n): n is string => n !== undefined)
    const bundles = isJsonArray(content['bundles']) ? content['bundles'].length : undefined
    const ids = isJsonArray(content['migrationIds']) ? content['migrationIds'].length : undefined
    const count = items?.length ?? bundles ?? ids
    const where = text(subject['targetPath'])
    const analysis = plan.body['analysis']
    const statements = statementsText(isJsonObject(analysis) ? analysis : {})
    const deleted =
      plan.kind === 'migration.apply' && isJsonObject(analysis) ? deletedText(analysis) : ''
    const shown = names.slice(0, 5).join(', ')
    const more = names.length > 5 ? ` and ${names.length - 5} more` : ''
    const facts = [
      ...(names.length === 0 ? [] : [fact('migrations', 'Migrations', `${shown}${more}`)]),
      ...(statements === '' ? [] : [fact('statements', 'What it does', statements)]),
      ...(deleted === '' ? [] : [fact('deleted', 'Deletes for good', deleted)]),
      ...(where === undefined ? [] : [fact('target', 'Target', where)]),
      ...(count === undefined ? [] : [fact('count', 'Number of migrations', String(count), false)]),
    ]
    const which =
      names.length > 0 ? ': {migrations}' : count === undefined ? '' : ' ({count} migrations)'
    return {
      sentence:
        what !== undefined && where !== undefined
          ? what.replace('{subject}', '{target}')
          : plan.kind === 'migration.apply' && names.length > 0 && where !== undefined
            ? `Change the database {target} with prepared steps (migrations): {migrations}.${statements === '' ? '' : ' What they do: {statements}.'}${deleted === '' ? '' : ' This deletes for good: {deleted}.'}`
            : `${titleOf(plan.kind)}${which}${where === undefined ? '' : ' on {target}'}.${statements === '' ? '' : ' What it does: {statements}.'}`,
      facts,
    }
  }
  // Every other kind: its own sentence (or the catalog's title), its subject and its members.
  const label = await subjectLabel(q, plan)
  const own = [...(words.facts?.(read) ?? []), ...eventTriggerFacts(plan)].map((f) => ({ ...f }))
  if (plan.kind === 'registry.environment.update') {
    // Its changes name the environment to try migrations in by id.
    const id = text(
      isJsonObject(content['changes']) ? content['changes']['evidenceFrom'] : undefined,
    )
    const name = id === undefined ? undefined : await nameOf(q, id)
    for (const f of own)
      if (id !== undefined && name !== undefined) f.value = cut(f.value.replace(id, name))
  }
  const first =
    label.kind === 'installation' ? [] : [fact('subject', SUBJECT_LABELS[label.kind], label.label)]
  const raw = plan.body['content']
  // A member taken out on purpose (where a backup store lies) is named, never missing silently.
  const withheld =
    isJsonObject(raw) &&
    Object.entries(raw).some(([key, value]) => value !== null && !(key in content))
  const members = await contentFacts(
    q,
    content,
    {
      keys: new Set(words.shows ?? []),
      // Only what the label itself says is no news; every other id of the subject is shown by name.
      values: new Set(
        label.kind === 'installation'
          ? []
          : [label.label, ...(label.id === undefined ? [] : [label.id])],
      ),
    },
    MAX_FACTS - first.length - own.length - (withheld ? 1 : 0),
  )
  const facts = [
    ...first,
    ...own,
    ...members,
    ...(withheld ? [fact('withheld', 'Not shown', 'where the backups are stored', false)] : []),
  ]
  const title = titleOf(plan.kind)
  const named = new Set(facts.map((f) => f.name))
  // A sentence whose fact this plan does not carry falls back to the title: never a gap in it.
  const complete =
    what !== undefined && [...what.matchAll(/\{([A-Za-z]+)\}/g)].every((m) => named.has(m[1] ?? ''))
  return {
    sentence: complete
      ? what
      : label.kind === 'installation'
        ? `${title}.`
        : `${title}: {subject}.`,
    facts,
  }
}

/**
 * An extension change runs without the database's event triggers: whoever decides sees which,
 * because one that sets up new objects (grants, row security) has to be made up for by hand.
 */
function eventTriggerFacts(plan: PlanRecord): Fact[] {
  const analysis = plan.body['analysis']
  const unrun = isJsonObject(analysis) ? analysis['eventTriggersNotRun'] : undefined
  const names = isJsonArray(unrun) ? unrun.filter((n): n is string => typeof n === 'string') : []
  if (names.length === 0) return []
  return [
    {
      name: 'eventTriggers',
      label: 'Event triggers that do not run',
      value: listText(names.map(sqlName)),
      data: true,
    },
  ]
}

const SUBJECT_LABELS: Readonly<Record<Subject['kind'], string>> = {
  target: 'Target',
  cluster: 'Cluster',
  node: 'Node',
  server: 'Server',
  person: 'Person',
  policy_rule: 'Policy rule',
  project: 'Project',
  product: 'Product',
  environment: 'Environment',
  installation: 'Installation',
}

const TYPED_NAMES: Readonly<Record<Subject['kind'], string>> = {
  target: 'the target path',
  cluster: 'the cluster name',
  node: 'the node id',
  server: 'the server name',
  person: 'the person’s name',
  policy_rule: 'the rule id',
  project: 'the project',
  product: 'the product',
  environment: 'the environment',
  installation: 'the change',
}

async function subjectLabel(
  q: Queryable,
  plan: PlanRecord,
): Promise<{ kind: Subject['kind']; label: string; id?: string }> {
  const subject = isJsonObject(plan.body['subject']) ? plan.body['subject'] : {}
  const content = isJsonObject(plan.body['content']) ? plan.body['content'] : {}
  // A role given in one product or project records its scope; it still is about the person.
  const holder = plan.kind.startsWith('access.role_binding.')
    ? text(content['identityId'])
    : undefined
  if (holder !== undefined) {
    const label = await nameOf(q, holder, !isPartialRolePlan(plan))
    return { kind: 'person', label, id: holder }
  }
  const path = text(subject['targetPath'])
  const target = text(subject['targetId'])
  if (path !== undefined) return { kind: 'target', label: path, ...(target && { id: target }) }
  if (target !== undefined) return { kind: 'target', label: await nameOf(q, target), id: target }
  // A record this plan creates has no name in the registry yet: its own display name then.
  const named = async (id: string) => {
    const name = await nameOf(q, id)
    return name === id ? (text(content['displayName']) ?? id) : name
  }
  const cluster = text(subject['clusterId']) ?? text(content['clusterId'])
  if (cluster !== undefined) return { kind: 'cluster', label: await named(cluster), id: cluster }
  const node = text(subject['nodeId']) ?? text(content['nodeId'])
  if (node !== undefined) return { kind: 'node', label: node, id: node }
  const server = text(subject['serverId']) ?? text(content['serverId'])
  if (server !== undefined) return { kind: 'server', label: await named(server), id: server }
  if (plan.kind === 'access.policy_settings.update') {
    return { kind: 'policy_rule', label: text(content['ruleId']) ?? 'policy rule' }
  }
  const identity = text(content['identityId'])
  if (identity !== undefined)
    return { kind: 'person', label: await nameOf(q, identity), id: identity }
  for (const [key, kind] of [
    ['environmentId', 'environment'],
    ['projectId', 'project'],
    ['productId', 'product'],
  ] as const) {
    const id = text(subject[key]) ?? text(content[key])
    if (id !== undefined) return { kind, label: await named(id), id }
  }
  return { kind: 'installation', label: titleOf(plan.kind) }
}

/**
 * The subject a person confirms, what they type when the class asks for a
 * typed confirmation, and whether production is affected: `yes` and `no`
 * only when the plan's tier (or an access change's computed coverage) says
 * so; anything else is `unknown`, which the interfaces treat as production
 * (fail closed) while saying that the tier is not known.
 */
export async function planSubject(q: Queryable, plan: PlanRecord): Promise<Subject> {
  const label = await subjectLabel(q, plan)
  const subject = isJsonObject(plan.body['subject']) ? plan.body['subject'] : {}
  const tier = subject['tier']
  let production: Subject['production'] =
    tier === 'prod' ? 'yes' : tier === 'nonprod' ? 'no' : 'unknown'
  const analysis = plan.body['analysis']
  const covers = isJsonObject(analysis) ? analysis['coversProduction'] : undefined
  if (production === 'unknown' && typeof covers === 'boolean') production = covers ? 'yes' : 'no'
  return {
    kind: label.kind,
    label: cut(label.label),
    typedName: TYPED_NAMES[label.kind],
    production,
  }
}
