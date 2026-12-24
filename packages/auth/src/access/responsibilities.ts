import type { DisableIdentityRequest, Responsibilities } from '@exponetdb/contracts'
import { ControlStoreError, type Queryable, type Row, type Tx } from '@exponetdb/control-store'
import { type IdentityId, isId, type OAuthClientId } from '@exponetdb/kernel'
import { type AuditRequest, appendAudit, humanActor, labelOf, webClient } from '../audit.ts'
import { loadGrants } from '../authorization/scope.ts'
import type { AuthDeps } from '../deps.ts'
import { AuthError } from '../errors.ts'
import {
  accountsLeftBehind,
  currentResponsibles,
  holdAccountability,
  liveServiceCredentials,
  lockIdentities,
  recordsResponsibles,
} from '../oauth/responsible.ts'
import { removeServiceClientKeys } from '../oauth/service-accounts.ts'
import type { SessionContext } from '../sessions.ts'
import { coversScope } from './facts.ts'

/**
 * What a person leaves behind (identity.md §5, §7). A service account and
 * its keys act on their own, so ending the person does not end them. Two
 * things need a choice before the person goes:
 *
 * - every active **service account** they are responsible for: end it, or
 *   name another person;
 * - every live **key, machine grant or client key** they set up on an
 *   account that goes on: they may have a copy of the secret. End it, or keep
 *   it on purpose, which is recorded.
 *
 * Nothing here lists only a page: the refusal counts all of them. The roles the
 * person gave to others stay as well and ask for no choice (`rolesLeftBehind`).
 */
export type ResponsibilityChoices = Pick<
  DisableIdentityRequest,
  'serviceAccounts' | 'credentials' | 'endEverything'
>

/** What needs a choice; the roles they gave need none. */
type LeftBehind = Omit<Responsibilities, 'rolesGiven'>
type Account = Responsibilities['serviceAccounts'][number]
type Credential = Responsibilities['credentials'][number]

const UTC = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`

function accountOf(row: Row): Account {
  const id = row.text('identity_id')
  if (!isId('idn', id)) throw new AuthError('INTERNAL')
  return {
    id,
    label: labelOf('service', row.int('label_number')),
    displayName: row.textOrNull('display_name'),
    activeKeys: row.int('active_keys'),
    activeGrants: row.int('active_grants'),
    lastUsedAt: row.textOrNull('last_used_at'),
  }
}

function credentialOf(row: Row): Credential {
  const id = row.text('credential_id')
  const serviceAccountId = row.text('identity_id')
  if (!isId('idn', serviceAccountId)) throw new AuthError('INTERNAL')
  const known = isId('key', id)
    ? ({ id, kind: 'api_key' } as const)
    : isId('grt', id)
      ? ({ id, kind: 'machine_grant' } as const)
      : isId('cli', id)
        ? ({ id, kind: 'client_keys' } as const)
        : undefined
  if (known === undefined) throw new AuthError('INTERNAL')
  return {
    ...known,
    label: row.textOrNull('label'),
    serviceAccountId,
    serviceAccountLabel: labelOf('service', row.int('label_number')),
    serviceAccountName: row.textOrNull('display_name'),
    expiresAt: row.textOrNull('expires_at'),
  }
}

/**
 * Everything the person would leave behind now, or left behind without a
 * decision; complete. With `kept` also the credentials that were kept on
 * purpose: they still work, so whoever ends something ends them too.
 */
export async function readResponsibilities(
  q: Queryable,
  identityId: IdentityId,
  options: { readonly kept?: boolean } = {},
): Promise<LeftBehind> {
  const accounts = await q.query(
    'auth.responsibilities.accounts',
    `SELECT i.identity_id, i.label_number, i.display_name,
            (SELECT count(*)::int FROM oauth.api_keys k
              WHERE k.identity_id = i.identity_id AND k.revoked_at IS NULL
                AND k.expires_at > clock_timestamp()) AS active_keys,
            (SELECT count(*)::int FROM oauth.grants g
              WHERE g.identity_id = i.identity_id AND g.state = 'active'
                AND g.expires_at > clock_timestamp()) AS active_grants,
            (SELECT to_char(max(k.last_used_at) AT TIME ZONE 'UTC', ${UTC}) FROM oauth.api_keys k
              WHERE k.identity_id = i.identity_id) AS last_used_at
       FROM ${await currentResponsibles(q)} r JOIN auth.identities i ON i.identity_id = r.identity_id
      WHERE r.responsible_identity_id = $1 AND i.state = 'active'
      ORDER BY i.label_number`,
    [identityId],
  )
  const credentials = await q.query(
    'auth.responsibilities.credentials',
    `SELECT c.credential_id, c.label, c.identity_id, i.label_number, i.display_name,
            to_char(c.expires_at AT TIME ZONE 'UTC', ${UTC}) AS expires_at
       FROM ${await liveServiceCredentials(q)} c JOIN auth.identities i ON i.identity_id = c.identity_id
      WHERE c.set_up_by_identity_id = $1 AND ($2::boolean OR NOT c.decided)
      ORDER BY i.label_number, c.credential_id`,
    [identityId, options.kept === true],
  )
  const now = await q.query(
    'auth.responsibilities.now',
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', ${UTC}) AS now`,
  )
  return {
    identityId,
    serviceAccounts: accounts.rows.map(accountOf),
    credentials: credentials.rows.map(credentialOf),
    observedAt: now.rows[0]?.text('now') ?? '',
  }
}

export function responsibilitiesOpen(
  accounts: readonly Pick<Account, 'id'>[],
  credentials: readonly Pick<Credential, 'id'>[],
): AuthError {
  return new AuthError('RESPONSIBILITIES_OPEN', {
    details: {
      serviceAccounts: accounts.length,
      credentials: credentials.length,
      serviceAccountIds: accounts.slice(0, 64).map((a) => a.id),
      credentialIds: credentials.slice(0, 64).map((c) => c.id),
    },
  })
}

/**
 * Refuses an erasure that would leave something without a person. What was
 * kept on purpose when the person was disabled does not stand in the way.
 */
export async function requireErasable(q: Queryable, identityId: IdentityId): Promise<void> {
  const open = await readResponsibilities(q, identityId)
  if (open.serviceAccounts.length > 0 || open.credentials.length > 0) {
    throw responsibilitiesOpen(open.serviceAccounts, open.credentials)
  }
}

/**
 * The same question for the worker, which may not read API keys: it reads
 * the view that names who set up a credential. Without the bundle of that
 * view only the accounts are looked at; planning looked at both.
 */
export async function erasureBlocked(q: Queryable, identityId: IdentityId): Promise<boolean> {
  const { rows } = await q.query(
    'auth.responsibilities.erasure_accounts',
    `SELECT EXISTS (SELECT FROM ${await currentResponsibles(q)} r
                      JOIN auth.identities i ON i.identity_id = r.identity_id
                     WHERE r.responsible_identity_id = $1 AND i.state = 'active') AS open`,
    [identityId],
  )
  if (rows[0]?.bool('open') !== false) return true
  if (!(await recordsResponsibles(q))) return false
  const credentials = await q.query(
    'auth.responsibilities.erasure_credentials',
    `SELECT EXISTS (SELECT FROM oauth.live_service_credentials
                     WHERE set_up_by_identity_id = $1 AND NOT decided) AS open`,
    [identityId],
  )
  return credentials.rows[0]?.bool('open') !== false
}

/**
 * Whether the person responsible for a service account is active; true for
 * an identity that is no service account. With `hold` they stay so until the
 * transaction ends: an account is enabled only while somebody answers for it.
 */
export async function hasActiveResponsible(
  q: Queryable,
  identityId: IdentityId,
  options: { readonly hold?: boolean } = {},
): Promise<boolean> {
  const current = await q.query(
    'auth.responsibilities.of_account',
    `SELECT responsible_identity_id FROM ${await currentResponsibles(q)} r WHERE identity_id = $1`,
    [identityId],
  )
  const person = current.rows[0]?.text('responsible_identity_id')
  if (person === undefined) return true
  const { rows } = await q.query(
    'auth.responsibilities.person_active',
    `SELECT 1 FROM auth.identities WHERE identity_id = $1 AND kind = 'human' AND state = 'active'${
      options.hold === true ? ' FOR SHARE' : ''
    }`,
    [person],
  )
  return rows.length === 1
}

/** The refusal to enable an account nobody answers for: name another person first. */
export async function requireActiveResponsible(
  q: Queryable,
  identityId: IdentityId,
): Promise<void> {
  if (!(await hasActiveResponsible(q, identityId))) throw notEligible(identityId, 'not_active')
}

function notEligible(
  serviceAccountId: IdentityId,
  reason: 'not_active' | 'same_person' | 'missing_permissions',
  permissions: readonly string[] = [],
): AuthError {
  return new AuthError('RESPONSIBLE_NOT_ELIGIBLE', {
    details: { serviceAccountId, reason, permissions: permissions.slice(0, 64) },
  })
}

interface Decided {
  readonly action: string
  readonly changes: Record<string, string | number | null>
}

/**
 * Writes what was decided to the audit log. The last thing a change does:
 * appending holds the audit chain until the commit, and somebody who waits
 * for it may hold a key or a grant that this change still needs.
 */
export async function recordDecided(
  tx: Tx,
  deps: Pick<AuthDeps, 'clock'>,
  session: SessionContext,
  request: AuditRequest,
  decided: readonly Decided[],
  reason: string | undefined,
): Promise<void> {
  for (const { action, changes } of decided) {
    await appendAudit(
      tx,
      {
        action,
        phase: 'completed',
        actor: humanActor(session, session.reauthAt),
        client: webClient(session.sessionId),
        request,
        ...(reason === undefined || reason.length === 0 ? {} : { reason }),
        changes,
        result: { status: 'succeeded' },
      },
      deps.clock,
    )
  }
}

/** Everybody a disabling touches, locked before anything about them is read. */
export async function lockForDisabling(
  tx: Tx,
  leaving: IdentityId,
  actor: IdentityId,
  choices: ResponsibilityChoices,
): Promise<void> {
  const named = (choices.serviceAccounts ?? []).flatMap((c) =>
    c.action === 'transfer' ? [c.responsibleIdentityId] : [],
  )
  await holdAccountability(tx)
  await lockIdentities(tx, [leaving, actor, ...named], leaving)
}

/**
 * Records another responsible person. They must be active, another person
 * than now, and hold every permission of the account's live roles at a
 * covering scope (the rule for giving a role): nobody answers for access
 * they do not have themselves. The people are locked by the caller.
 */
async function transfer(
  tx: Tx,
  session: SessionContext,
  account: IdentityId,
  from: IdentityId,
  to: IdentityId,
): Promise<Decided> {
  if (to === from) throw notEligible(account, 'same_person')
  const { rows } = await tx.query(
    'auth.responsibilities.successor',
    `SELECT 1 FROM auth.identities WHERE identity_id = $1 AND kind = 'human' AND state = 'active'`,
    [to],
  )
  if (rows.length === 0) throw notEligible(account, 'not_active')
  const held = await loadGrants(tx, to)
  const missing = (await loadGrants(tx, account)).filter(
    (needed) =>
      !held.some((g) => g.permission === needed.permission && coversScope(g, needed.scope)),
  )
  if (missing.length > 0) {
    throw notEligible(
      account,
      'missing_permissions',
      [...new Set(missing.map((g) => g.permission))].sort(),
    )
  }
  if (!(await recordsResponsibles(tx))) {
    // The Control Store is older than this release: refuse, nothing can record the change.
    throw new AuthError('CONTROL_PLANE_DEGRADED')
  }
  try {
    await tx.savepoint((sp) =>
      sp.query(
        'auth.responsibilities.transfer',
        `INSERT INTO oauth.service_account_responsibles
                (identity_id, previous_identity_id, responsible_identity_id, changed_by_identity_id, changed_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())`,
        [account, from, to, session.identityId],
      ),
    )
  } catch (error) {
    if (error instanceof ControlStoreError && error.sqlstate === 'EXO02') {
      throw notEligible(account, 'not_active')
    }
    throw error
  }
  return {
    action: 'service_account.responsible_changed',
    changes: { serviceAccountId: account, fromIdentityId: from, toIdentityId: to },
  }
}

/** Names another responsible person for one account; also the way out for an account whose person is gone. */
export async function changeResponsible(
  tx: Tx,
  deps: Pick<AuthDeps, 'clock'>,
  session: SessionContext,
  request: AuditRequest,
  account: IdentityId,
  to: IdentityId,
  reason: string | undefined,
): Promise<void> {
  const responsibleNow = async (): Promise<IdentityId> => {
    const current = await tx.query(
      'auth.responsibilities.current',
      `SELECT responsible_identity_id FROM ${await currentResponsibles(tx)} r WHERE identity_id = $1`,
      [account],
    )
    const person = current.rows[0]?.text('responsible_identity_id')
    if (!isId('idn', person)) throw new AuthError('NOT_FOUND')
    return person
  }
  await holdAccountability(tx)
  // Every person the change names, the former one too, before the account: the order of a disabling.
  const from = await responsibleNow()
  await lockIdentities(tx, [from, to, session.identityId])
  const { rows } = await tx.query(
    'auth.responsibilities.lock_account',
    `SELECT state FROM auth.identities WHERE identity_id = $1 AND kind = 'service' FOR UPDATE`,
    [account],
  )
  if (rows[0] === undefined) throw new AuthError('NOT_FOUND')
  if (rows[0].text('state') === 'erased') throw new AuthError('IDENTITY_STATE_INVALID')
  const decided = await transfer(tx, session, account, from, to)
  await recordDecided(tx, deps, session, request, [decided], reason)
}

function invalidChoice(path: string): AuthError {
  return new AuthError('VALIDATION_FAILED', {
    details: {
      errors: [
        {
          path,
          code: 'invalid',
          message:
            'This is not something the person leaves behind, or it is named twice. Read the list again.',
        },
      ],
    },
  })
}

/** One choice per id; a second one for the same id refuses, whatever it says. */
function byId<T>(items: readonly T[], id: (item: T) => string, path: string): Map<string, T> {
  const out = new Map<string, T>()
  for (const item of items) {
    if (out.has(id(item))) throw invalidChoice(path)
    out.set(id(item), item)
  }
  return out
}

/**
 * Carries out the choices for a person who is being disabled, in the same
 * transaction; the caller holds the locks of `lockForDisabling`. Creating an
 * account or a credential holds its creator (`holdActingPerson`) and giving
 * an account holds the new person, so what is read here is all there is.
 * The caller writes `decided` to the audit log once it has changed the rest.
 */
export async function settleResponsibilities(
  tx: Tx,
  session: SessionContext,
  identityId: IdentityId,
  choices: ResponsibilityChoices,
): Promise<{
  readonly accountsEnded: number
  readonly credentialsEnded: number
  readonly decided: readonly Decided[]
}> {
  // The accounts first, those with a credential of the person too: a change of one of them that is
  // under way finishes before this one reads it.
  await tx.query(
    'auth.responsibilities.lock_accounts',
    `SELECT 1 FROM auth.identities
      WHERE identity_id IN (SELECT identity_id FROM ${await currentResponsibles(tx)} r
                             WHERE responsible_identity_id = $1
                            UNION
                           SELECT identity_id FROM ${await liveServiceCredentials(tx)} c
                            WHERE set_up_by_identity_id = $1)
      ORDER BY identity_id FOR UPDATE`,
    [identityId],
  )
  const open = await readResponsibilities(tx, identityId)
  const all = choices.endEverything === true
  const undecidedIds = new Set<string>(open.credentials.map((c) => c.id))
  const accountChoice = byId(
    choices.serviceAccounts ?? [],
    (c) => c.serviceAccountId,
    '/serviceAccounts',
  )
  const credentialChoice = byId(choices.credentials ?? [], (c) => c.id, '/credentials')
  const ending = open.serviceAccounts.filter(
    (a) => all || accountChoice.get(a.id)?.action === 'end',
  )
  const ended = new Set<string>(ending.map((a) => a.id))
  // What was kept on purpose is not asked about again, but it ends when that is what is asked for.
  const live = (await readResponsibilities(tx, identityId, { kept: true })).credentials
  const remaining = live.filter(
    (c) =>
      !ended.has(c.serviceAccountId) &&
      (undecidedIds.has(c.id) || all || credentialChoice.get(c.id)?.action === 'end'),
  )
  if (!all) {
    const undecided = open.serviceAccounts.filter((a) => !accountChoice.has(a.id))
    // A credential of an account without a choice is asked about once the account is decided too.
    const undecidedCredentials = remaining.filter((c) => !credentialChoice.has(c.id))
    if (undecided.length > 0 || undecidedCredentials.length > 0) {
      throw responsibilitiesOpen(undecided, undecidedCredentials)
    }
    await refuseForeignChoices(
      tx,
      identityId,
      { ...open, credentials: live },
      accountChoice,
      credentialChoice,
    )
  }

  const decided: Decided[] = []
  for (const account of open.serviceAccounts) {
    const choice = accountChoice.get(account.id)
    if (choice?.action === 'transfer') {
      decided.push(
        await transfer(
          tx,
          session,
          account.id as IdentityId,
          identityId,
          choice.responsibleIdentityId as IdentityId,
        ),
      )
    }
  }
  for (const account of ending) {
    // The Control Store ends the account's grants, keys and client in the same step.
    await tx.query(
      'auth.responsibilities.end_account',
      `UPDATE auth.identities SET state = 'disabled', session_epoch = session_epoch + 1
        WHERE identity_id = $1 AND state = 'active'`,
      [account.id],
    )
    decided.push({
      action: 'service_account.ended',
      changes: {
        serviceAccountId: account.id,
        responsibleIdentityId: identityId,
        keysEnded: account.activeKeys,
        grantsEnded: account.activeGrants,
      },
    })
  }
  const keeping = remaining.filter((c) => !all && credentialChoice.get(c.id)?.action === 'keep')
  if (keeping.length > 0 && !(await recordsResponsibles(tx))) {
    // The Control Store is older than this release: refuse, nothing can record the decision.
    throw new AuthError('CONTROL_PLANE_DEGRADED')
  }
  const note = (credential: Credential, action: string) =>
    decided.push({
      action,
      changes: {
        credentialId: credential.id,
        kind: credential.kind,
        serviceAccountId: credential.serviceAccountId,
        setUpByIdentityId: identityId,
      },
    })
  let credentialsEnded = 0
  // A client left without a key is disabled and its grant ends with it: also one that was to be kept.
  const withoutClient = new Set<string>()
  for (const credential of remaining.filter((c) => !keeping.includes(c))) {
    const ended = await endCredential(tx, credential, identityId, session.identityId)
    const withClient =
      credential.kind === 'machine_grant' && withoutClient.has(credential.serviceAccountId)
    // Somebody else ended it at the same moment: their change is on record, not this one.
    if (ended === 'nothing' && !withClient) continue
    if (ended === 'client') withoutClient.add(credential.serviceAccountId)
    credentialsEnded++
    note(credential, 'service_account.credential_ended')
  }
  for (const credential of keeping) {
    if (credential.kind === 'machine_grant' && withoutClient.has(credential.serviceAccountId)) {
      credentialsEnded++
      note(credential, 'service_account.credential_ended')
      continue
    }
    if (!(await keepCredential(tx, credential, identityId, session.identityId))) continue
    note(credential, 'service_account.credential_kept')
  }
  // A grant that was kept earlier and not named now ends with its client all the same.
  for (const credential of live) {
    if (remaining.includes(credential) || credential.kind !== 'machine_grant') continue
    if (!withoutClient.has(credential.serviceAccountId)) continue
    credentialsEnded++
    note(credential, 'service_account.credential_ended')
  }
  return { accountsEnded: ending.length, credentialsEnded, decided }
}

/** Records that a credential goes on without the person; false when it ended meanwhile. */
async function keepCredential(
  tx: Tx,
  credential: Credential,
  holder: IdentityId,
  by: IdentityId,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    'auth.responsibilities.keep',
    `INSERT INTO oauth.kept_credentials (credential_id, key_hash, holder_identity_id, decided_by_identity_id)
     SELECT v.credential_id, k.key_hash, v.set_up_by_identity_id, $3
       FROM oauth.live_service_credentials v
       LEFT JOIN LATERAL (
            SELECT DISTINCT h.key_hash
              FROM oauth.clients cl
             CROSS JOIN LATERAL jsonb_array_elements(cl.jwks -> 'keys') j
              JOIN oauth.client_key_holders h
                ON h.key_hash = oauth.client_key_hash(j.value)
             WHERE cl.client_id = v.credential_id AND h.holder_identity_id = $2) k ON v.kind = 'client_keys'
      WHERE v.credential_id = $1 AND v.set_up_by_identity_id = $2`,
    [credential.id, holder, by],
  )
  return (rowCount ?? 0) > 0
}

/** Ends one credential; `client` when the account's client lost its last key, `nothing` when it had ended already. */
async function endCredential(
  tx: Tx,
  credential: Credential,
  holder: IdentityId,
  by: IdentityId,
): Promise<'ended' | 'client' | 'nothing'> {
  if (credential.kind === 'client_keys') {
    const left = await removeServiceClientKeys(tx, credential.id as OAuthClientId, holder, by)
    return left === undefined ? 'nothing' : left === 0 ? 'client' : 'ended'
  }
  const { rowCount } =
    credential.kind === 'api_key'
      ? await tx.query(
          'auth.responsibilities.end_key',
          `UPDATE oauth.api_keys SET revoked_at = clock_timestamp(), revoke_reason = 'administrator',
                  revoked_by_identity_id = $2
            WHERE key_id = $1 AND revoked_at IS NULL`,
          [credential.id, by],
        )
      : await tx.query(
          'auth.responsibilities.end_grant',
          `UPDATE oauth.grants SET state = 'revoked', revoke_reason = 'administrator', revoked_by_identity_id = $2
            WHERE grant_id = $1 AND state = 'active'`,
          [credential.id, by],
        )
  return rowCount === 1 ? 'ended' : 'nothing'
}

/**
 * A choice for something that ended since the person looked is fine: nothing
 * is left to do. A choice for an account of somebody else, or a credential
 * somebody else set up, is refused, so nobody believes it was carried out.
 */
async function refuseForeignChoices(
  tx: Tx,
  identityId: IdentityId,
  open: LeftBehind,
  accounts: ReadonlyMap<string, unknown>,
  credentials: ReadonlyMap<string, unknown>,
): Promise<void> {
  const openAccounts = new Set<string>(open.serviceAccounts.map((a) => a.id))
  const strangeAccounts = [...accounts.keys()].filter((id) => !openAccounts.has(id))
  if (strangeAccounts.length > 0) {
    const { rows } = await tx.query(
      'auth.responsibilities.own_accounts',
      `SELECT count(*)::int AS n FROM ${await currentResponsibles(tx)} r
        WHERE responsible_identity_id = $1 AND identity_id = ANY($2::text[])`,
      [identityId, strangeAccounts],
    )
    if (rows[0]?.int('n') !== strangeAccounts.length) throw invalidChoice('/serviceAccounts')
  }
  const openCredentials = new Set<string>(open.credentials.map((c) => c.id))
  const strange = [...credentials.keys()].filter((id) => !openCredentials.has(id))
  if (strange.length > 0) {
    const { rows } = await tx.query(
      'auth.responsibilities.own_credentials',
      `SELECT (SELECT count(*) FROM oauth.api_keys
                WHERE created_by_identity_id = $1 AND key_id = ANY($2::text[]))::int
            + (SELECT count(*) FROM oauth.grants
                WHERE kind = 'machine' AND created_by_identity_id = $1 AND grant_id = ANY($2::text[]))::int
            + (SELECT count(*) FROM oauth.clients c
                WHERE c.client_id = ANY($2::text[]) AND ${
                  (await recordsResponsibles(tx))
                    ? `EXISTS (SELECT FROM oauth.client_key_holders h
                                WHERE h.holder_identity_id = $1
                                  AND (h.client_id = c.client_id OR h.key_hash IN (
                                         SELECT oauth.client_key_hash(k.value)
                                           FROM jsonb_array_elements(c.jwks -> 'keys') k)))`
                    : '$1 IN (c.created_by_identity_id, c.approved_by_identity_id)'
                })::int AS n`,
      [identityId, strange],
    )
    if (rows[0]?.int('n') !== strange.length) throw invalidChoice('/credentials')
  }
}

/** How many active service accounts somebody left behind. */
export async function countAccountsLeftBehind(q: Queryable): Promise<number> {
  const { rows } = await q.query(
    'auth.responsibilities.left_behind',
    `SELECT count(*)::int AS n FROM ${await accountsLeftBehind(q)} l`,
  )
  return rows[0]?.int('n') ?? 0
}
