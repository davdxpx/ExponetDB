import { newId } from '@exponetdb/kernel'
import type { Harness } from './flows.ts'

/**
 * Break-glass fixtures for the access-ending paths (REV-BG N-5, N-6). The auth suites carry no
 * registry, so a grant is written with the guards and foreign keys off and names a synthetic
 * target; the code under test (breakglass.end_for_identity) reads only the grant's identity, its
 * revocation and its expiry.
 */
export async function openBreakGlassGrant(h: Harness, identityId: string): Promise<string> {
  const grantId = newId('bgl', Date.now())
  await h.withoutGuards(async (c) => {
    await c.query(
      `INSERT INTO breakglass.grants (grant_id, identity_id, target_id, rules, reason, expires_at, max_uses)
       VALUES ($1, $2, $3, ARRAY['migration.staging-evidence'],
               'Fixture: a grant that a recovery must end.', clock_timestamp() + interval '30 minutes', 1)`,
      [grantId, identityId, newId('tgt', Date.now())],
    )
  })
  return grantId
}

/** The grant's revocation as the database records it, and the person's sign-out epoch. */
export async function breakGlassAfter(
  h: Harness,
  grantId: string,
  identityId: string,
): Promise<{ revoked: boolean; cause: string | null; epoch: number }> {
  return h.db.asSuperuser(async (c) => {
    const g = await c.query(
      `SELECT g.revoked_at IS NOT NULL AS revoked, r.cause FROM breakglass.grants g
         LEFT JOIN breakglass.revocations r USING (grant_id) WHERE g.grant_id = $1`,
      [grantId],
    )
    const e = await c.query(
      'SELECT coalesce((SELECT epoch FROM breakglass.signout_epochs WHERE identity_id = $1), 0)::int AS epoch',
      [identityId],
    )
    return {
      revoked: g.rows[0]?.revoked === true,
      cause: (g.rows[0]?.cause as string | null) ?? null,
      epoch: Number(e.rows[0]?.epoch ?? 0),
    }
  })
}
