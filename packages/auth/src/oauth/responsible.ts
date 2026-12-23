import type { PublicJwk } from '@exponetdb/contracts'
import { ACCOUNTABILITY_LOCK, type Queryable, type Tx } from '@exponetdb/control-store'
import type { IdentityId, OAuthClientId } from '@exponetdb/kernel'
import { AuthError } from '../errors.ts'

/**
 * Who is responsible for a service account now (identity.md §5). The first
 * person is in `oauth.service_accounts`, which never changes; later ones are
 * rows of `oauth.service_account_responsibles`, and the view
 * `oauth.current_responsibles` answers for both.
 */
const FIRST_PERSON_ONLY = `(SELECT identity_id, responsible_identity_id, created_at AS responsible_since
                              FROM oauth.service_accounts)`

/** Whether the Control Store can record a change of the responsible person (its bundle is applied). */
export async function recordsResponsibles(q: Queryable): Promise<boolean> {
  const { rows } = await q.query(
    'oauth.responsible.recorded',
    `SELECT to_regclass('oauth.current_responsibles') IS NOT NULL AS recorded`,
  )
  return rows[0]?.bool('recorded') === true
}

/**
 * The relation to read the responsible person from. Without the bundle no
 * change can have been recorded, so the first person is the true answer.
 */
export async function currentResponsibles(q: Queryable): Promise<string> {
  return (await recordsResponsibles(q)) ? 'oauth.current_responsibles' : FIRST_PERSON_ONLY
}

const LIVE_CREDENTIALS_ONLY = `(
  SELECT c.credential_id, c.kind, c.label, c.identity_id, c.set_up_by_identity_id, c.expires_at, false AS decided
    FROM (SELECT k.key_id AS credential_id, 'api_key' AS kind, k.label, k.identity_id,
                 k.created_by_identity_id AS set_up_by_identity_id, k.expires_at
            FROM oauth.api_keys k WHERE k.revoked_at IS NULL AND k.expires_at > clock_timestamp()
           UNION ALL
          SELECT g.grant_id, 'machine_grant', NULL, g.identity_id, g.created_by_identity_id, g.expires_at
            FROM oauth.grants g
           WHERE g.kind = 'machine' AND g.state = 'active' AND g.expires_at > clock_timestamp()
           UNION
          SELECT cl.client_id, 'client_keys', NULL, cl.service_identity_id, who.identity_id, NULL
            FROM oauth.clients cl
           CROSS JOIN LATERAL (VALUES (cl.created_by_identity_id), (cl.approved_by_identity_id)) who (identity_id)
           WHERE cl.service_identity_id IS NOT NULL AND cl.state = 'active' AND who.identity_id IS NOT NULL) c
    JOIN auth.identities i ON i.identity_id = c.identity_id
   WHERE i.state = 'active')`

/**
 * Every live credential of an active service account with each person who set
 * it up, and whether it was kept on purpose after that person left. Without
 * the bundle no decision can have been recorded, and the person who
 * registered a client and the last one who replaced its keys hold all of them.
 */
export async function liveServiceCredentials(q: Queryable): Promise<string> {
  return (await recordsResponsibles(q)) ? 'oauth.live_service_credentials' : LIVE_CREDENTIALS_ONLY
}

/**
 * Lets the changes that decide who stands behind a service account follow
 * each other. Call it before the transaction locks a row: what is read after
 * it, no other such change is altering.
 */
export async function holdAccountability(tx: Tx): Promise<void> {
  await tx.query('oauth.responsible.hold', 'SELECT pg_advisory_xact_lock($1, $2)', [
    ACCOUNTABILITY_LOCK.key1,
    ACCOUNTABILITY_LOCK.key2,
  ])
}

/**
 * Locks identities until the transaction ends in the one order every change
 * uses, people before service accounts and then by id, so two changes never
 * wait for each other in a ring. `exclusive` is the one that is changed.
 */
export async function lockIdentities(
  tx: Tx,
  ids: readonly IdentityId[],
  exclusive?: IdentityId,
): Promise<void> {
  // An identity never changes its kind, so the order read here stands.
  const { rows } = await tx.query(
    'oauth.responsible.lock_order',
    `SELECT identity_id FROM auth.identities WHERE identity_id = ANY($1::text[])
      ORDER BY kind = 'service', identity_id`,
    [[...new Set(ids)]],
  )
  for (const row of rows) {
    const id = row.text('identity_id')
    await tx.query(
      'oauth.responsible.lock_identity',
      `SELECT 1 FROM auth.identities WHERE identity_id = $1 ${id === exclusive ? 'FOR UPDATE' : 'FOR SHARE'}`,
      [id],
    )
  }
}

/**
 * Holds the person who ends a credential before the credential itself: the
 * row names them, and disabling them locks the person first.
 */
export async function holdEndingPerson(tx: Tx, identityId: IdentityId): Promise<void> {
  await tx.query(
    'oauth.responsible.hold_ending',
    'SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR KEY SHARE',
    [identityId],
  )
}

/**
 * Holds the person who creates a service account or gives it a credential
 * until the transaction ends. Disabling a person reads what they leave behind
 * under the same lock: a creation in flight is either finished and counted,
 * or refused here. `others` are people the change names too.
 */
export async function holdActingPerson(
  tx: Tx,
  identityId: IdentityId,
  others: readonly IdentityId[] = [],
): Promise<void> {
  await holdAccountability(tx)
  await lockIdentities(tx, [identityId, ...others])
  const { rows } = await tx.query(
    'oauth.responsible.hold_actor',
    `SELECT 1 FROM auth.identities WHERE identity_id = $1 AND kind = 'human' AND state = 'active'`,
    [identityId],
  )
  if (rows.length === 0) {
    throw new AuthError('IDENTITY_STATE_INVALID')
  }
}

/**
 * The active service accounts somebody left behind: their responsible person
 * is no longer active, or a credential a person set up still works after they
 * left and nobody decided to keep it. One relation with the account's id.
 */
export async function accountsLeftBehind(q: Queryable): Promise<string> {
  return `(SELECT r.identity_id
             FROM ${await currentResponsibles(q)} r
             JOIN auth.identities i ON i.identity_id = r.identity_id
             JOIN auth.identities p ON p.identity_id = r.responsible_identity_id
            WHERE i.state = 'active' AND p.state <> 'active'
            UNION
           SELECT c.identity_id
             FROM ${await liveServiceCredentials(q)} c
             JOIN auth.identities p ON p.identity_id = c.set_up_by_identity_id
            WHERE p.state IN ('disabled', 'erased') AND NOT c.decided)`
}

/** The `kid`s of keys not in use whose private half a person who left may have. */
async function keysOfPeopleWhoLeft(
  tx: Tx,
  keys: readonly PublicJwk[],
  inUse: readonly PublicJwk[],
): Promise<ReadonlySet<string>> {
  // Without the bundle nobody recorded whose key it is.
  if (!(await recordsResponsibles(tx))) return new Set()
  const { rows } = await tx.query(
    'oauth.responsible.keys_of_the_gone',
    `SELECT DISTINCT k.value ->> 'kid' AS kid
       FROM jsonb_array_elements($1::jsonb) k
       JOIN oauth.client_key_holders h ON h.key_hash = oauth.client_key_hash(k.value)
       JOIN auth.identities p ON p.identity_id = h.holder_identity_id
      WHERE p.state <> 'active'
        AND NOT EXISTS (SELECT FROM jsonb_array_elements($2::jsonb) u
                         WHERE oauth.client_key_hash(u.value) = h.key_hash)
      ORDER BY 1`,
    [JSON.stringify(keys), JSON.stringify(inUse)],
  )
  return new Set(rows.map((row) => row.text('kid')))
}

/**
 * Refuses to put a public key to use whose private half a person who left
 * may have, on whichever client they registered it: the ended key would work
 * again. A decision to keep a key holds only while the key is in use, so it
 * does not count here; `inUse` are the keys an active client has now.
 */
export async function refuseKeysOfPeopleWhoLeft(
  tx: Tx,
  keys: readonly PublicJwk[],
  inUse: readonly PublicJwk[],
): Promise<void> {
  const gone = await keysOfPeopleWhoLeft(tx, keys, inUse)
  if (gone.size > 0) {
    throw new AuthError('VALIDATION_FAILED', {
      details: {
        errors: keys.flatMap((key, i) =>
          gone.has(key.kid)
            ? [
                {
                  path: `/keys/${i}`,
                  code: 'key_of_former_person',
                  message:
                    'Somebody who is no longer active registered this key and may still have its private half. Register a new key pair.',
                },
              ]
            : [],
        ),
      },
    })
  }
}

/**
 * Refuses to put a disabled client to use again with the keys it has when a
 * person who left may have one of them, kept once or not: it needs new keys.
 */
export async function refuseClientOfPeopleWhoLeft(
  tx: Tx,
  clientId: OAuthClientId,
  keys: readonly PublicJwk[],
): Promise<void> {
  if ((await keysOfPeopleWhoLeft(tx, keys, [])).size > 0) throw clientKeysOpen([clientId])
}

function clientKeysOpen(credentialIds: readonly string[]): AuthError {
  return new AuthError('RESPONSIBILITIES_OPEN', {
    details: {
      serviceAccounts: 0,
      credentials: credentialIds.length,
      serviceAccountIds: [],
      credentialIds: [...credentialIds],
    },
  })
}

/**
 * Refuses a new grant while the client carries a key of a person who left
 * and nobody decided to keep it: the grant would work for that person too.
 * Without the bundle this also stops the approval of such a client.
 */
export async function refuseKeysLeftBehind(tx: Tx, identityId: IdentityId): Promise<void> {
  const { rows } = await tx.query(
    'oauth.responsible.keys_left_behind',
    `SELECT DISTINCT c.credential_id FROM ${await liveServiceCredentials(tx)} c
       JOIN auth.identities p ON p.identity_id = c.set_up_by_identity_id
      WHERE c.identity_id = $1 AND c.kind = 'client_keys' AND NOT c.decided AND p.state <> 'active'`,
    [identityId],
  )
  if (rows.length > 0) throw clientKeysOpen(rows.map((row) => row.text('credential_id')))
}
