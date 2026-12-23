import { sql, TargetError, type TargetRow, type TrustedSql } from '@exponetdb/postgres'
import { arrayParam } from '../live.ts'
import type { AccessFacts, PolicyFact } from './facts.ts'

/**
 * What the conditions of the policies say, as digests, for a comparison alone.
 * PostgreSQL locks every table that a condition names while it writes the
 * condition out, and holds those locks to the end of the transaction. So they
 * are read a few at a time, each group in a transaction of its own; a group
 * that waits for a lock of somebody else, or a condition too long to read, is
 * reported as not read and does not end the answer.
 */
const GROUP_POLICIES = 200
/** Stored characters of one group: a table named in a condition takes hundreds of them. */
const GROUP_CHARACTERS = 200_000
/** After this no further group is read. */
const READING_MS = 5000

const TEXTS = sql`SELECT p.oid::text AS oid,
       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.json_build_array(
         pg_catalog.pg_get_expr(p.polqual, p.polrelid),
         pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid))::text, 'UTF8')), 'hex') AS digest
  FROM pg_catalog.pg_policy p
 WHERE p.oid = ANY($1::oid[])
   -- NULL for a stored condition: the table was dropped while this waited for it.
   AND (p.polqual IS NULL OR pg_catalog.pg_get_expr(p.polqual, p.polrelid) IS NOT NULL)
   AND (p.polwithcheck IS NULL OR pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) IS NOT NULL)`

export interface TextReader {
  readOnly<T>(
    fn: (tx: {
      query(statement: TrustedSql, params?: readonly string[]): Promise<TargetRow[]>
    }) => Promise<T>,
  ): Promise<T>
}

export function groupsOf(policies: readonly PolicyFact[]): PolicyFact[][] {
  const groups: PolicyFact[][] = []
  let group: PolicyFact[] = []
  let characters = 0
  for (const policy of policies) {
    if (policy.textLength > GROUP_CHARACTERS) continue
    characters += policy.textLength
    if (group.length === GROUP_POLICIES || characters > GROUP_CHARACTERS) {
      groups.push(group)
      group = []
      characters = policy.textLength
    }
    group.push(policy)
  }
  if (group.length > 0) groups.push(group)
  return groups
}

/** `facts` with the digest of each policy that could be read; the others keep `null`. */
export async function withPolicyTexts(
  session: TextReader,
  facts: AccessFacts,
): Promise<AccessFacts> {
  const until = performance.now() + READING_MS
  const digests = new Map<string, string>()
  const policies = [...facts.relations.values()].flatMap((r) => r.policies)
  for (const group of groupsOf(policies)) {
    if (performance.now() > until) break
    const oids = arrayParam(group.map((p) => p.oid))
    try {
      const rows = await session.readOnly((tx) => tx.query(TEXTS, [oids]))
      for (const row of rows) digests.set(row.text('oid'), row.text('digest'))
    } catch (error) {
      // A lock of somebody else, a table dropped meanwhile, no room for more locks: the others
      // can still be read. A target that no longer answers ends it.
      const passing = error instanceof TargetError && error.sqlstate !== undefined
      if (!passing || error.code === 'TARGET_UNAVAILABLE') throw error
    }
  }
  const relations = new Map(facts.relations)
  for (const [oid, rel] of relations) {
    if (rel.policies.length === 0) continue
    relations.set(oid, {
      ...rel,
      policies: rel.policies.map((p) => ({ ...p, textDigest: digests.get(p.oid) ?? null })),
    })
  }
  return { ...facts, relations }
}
