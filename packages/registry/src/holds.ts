import type { Tx } from '@exponetdb/control-store'
import { InvariantError } from '@exponetdb/kernel'

/**
 * The rows a transaction holds before its first audit event (maturation review REV-BG R8-1,
 * R9-1).
 *
 * A row written with a foreign key takes the referenced row's key share. When that happens after
 * the transaction took the audit chain, and another path holds the referenced row for update and
 * then wants the chain, the two deadlock. The paths that lock rows for update before the chain:
 * a revocation, a revoke-all and an acceptance lock grant rows; a sign-out everywhere, a
 * recovery, an erasure, a role-binding change and the binding-expiry sweep lock identity rows.
 *
 * So the one lock order of every path is: identity rows, grant rows (each in id order), plan and
 * operation rows, the audit chain. A break-glass or notification write that references an
 * identity or a grant (a notification, a delivery, a grant event, a revocation) takes a
 * `RowHold`, and refuses with an invariant error when the row it references was not held when the
 * hold was taken. The writes that need one cannot be called without one, so a new path cannot
 * forget the rule silently: its first test fails.
 */
export class RowHold {
  readonly #identities: Set<string>
  readonly #grants: Set<string>

  private constructor(identities: Iterable<string>, grants: Iterable<string>) {
    this.#identities = new Set(identities)
    this.#grants = new Set(grants)
  }

  /** @internal Built by `holdRows` only. */
  static of(identities: Iterable<string>, grants: Iterable<string>): RowHold {
    return new RowHold(identities, grants)
  }

  /** A grant this transaction inserted itself: its row is its own, nobody else can lock it. */
  adoptGrant(grantId: string): void {
    this.#grants.add(grantId)
  }

  requireIdentity(identityId: string | null, where: string): void {
    if (identityId !== null && !this.#identities.has(identityId)) {
      throw new InvariantError(`${where}: identity row not held before the audit chain`)
    }
  }

  requireGrant(grantId: string | null, where: string): void {
    if (grantId !== null && !this.#grants.has(grantId)) {
      throw new InvariantError(`${where}: grant row not held before the audit chain`)
    }
  }
}

/**
 * Holds identity rows and then grant rows for key share, each in id order
 * (`breakglass.hold_rows`; serve and the worker may lock neither themselves). With
 * `grants: 'update'` the grant rows are locked for update instead, after the identities, for a
 * path that changes them (a revocation, a revoke-all). Call it before any plan, operation or
 * audit lock, with every identity and grant the transaction's later writes will reference.
 */
export async function holdRows(
  tx: Tx,
  input: {
    readonly identities?: readonly string[]
    readonly grants?: readonly string[]
    readonly grantMode?: 'key_share' | 'update'
  },
): Promise<RowHold> {
  const identities = [...new Set(input.identities ?? [])].sort()
  const grants = [...new Set(input.grants ?? [])].sort()
  const update = input.grantMode === 'update'
  if (identities.length > 0 || (grants.length > 0 && !update)) {
    await tx.query('registry.holds.rows', 'SELECT breakglass.hold_rows($1::text[], $2::text[])', [
      identities,
      update ? [] : grants,
    ])
  }
  if (update && grants.length > 0) {
    await tx.query(
      'registry.holds.grants_for_update',
      `SELECT 1 FROM breakglass.grants WHERE grant_id = ANY ($1::text[])
        ORDER BY grant_id FOR UPDATE`,
      [grants],
    )
  }
  return RowHold.of(identities, grants)
}
