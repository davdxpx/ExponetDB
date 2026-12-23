import { PLAN_WORDS } from '@exponetdb/application'
import { actionDefinition, isActionId } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import {
  ACCESS_ENGINE_KINDS,
  DISPATCH_EXEMPT_KINDS,
  dispatchCoveredKinds,
  workerKinds,
} from '../src/composition/access.ts'

/**
 * STB-05 (maturation, 2026-12-05): the dispatch admission was an allowlist, and production
 * `migration.baseline` and `ledger.reconcile` (approval and reauthentication rules), import replay,
 * the revision purge, `operation.force_release`, most `registry.*` and `target.*` started without
 * an approval recount or an authority re-check. It is default-deny now: this test classifies every
 * kind the worker registers, so a new kind is covered or exempt with a written reason.
 */
const kinds = workerKinds(
  { store: {} as never, keyring: {} as never },
  { clock: { nowMs: () => 0 } as never },
  'ins_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z',
)
const names = kinds.map((k) => k.kind)
const covered = new Set(dispatchCoveredKinds(kinds))

describe('the dispatch admission covers every kind the worker runs (STB-05)', () => {
  it('classifies every registered kind: covered, or exempt with a reason', () => {
    for (const name of names) {
      const reason = DISPATCH_EXEMPT_KINDS[name]
      expect(covered.has(name) !== (reason !== undefined), name).toBe(true)
      if (reason !== undefined) expect(reason.length, name).toBeGreaterThan(40)
    }
    // Nothing exempt that the worker does not run (a stale entry hides nothing, but is noise).
    for (const name of Object.keys(DISPATCH_EXEMPT_KINDS)) expect(names).toContain(name)
  })

  // REV-STAB F2, OD-85: the access kinds used to start without a dispatch re-check. D-25 (OD-85
  // option (a), provisionally; REV-ACC R-1) re-checks the applier's live authority and the
  // approvals for them, so the exemption list is empty: the designed acceptance of this test.
  it('exempts no kind: the access kinds are re-checked for authority and approvals (D-25)', () => {
    expect(Object.keys(DISPATCH_EXEMPT_KINDS)).toEqual([])
    for (const name of ACCESS_ENGINE_KINDS) {
      expect(names).toContain(name)
      expect(covered.has(name), name).toBe(true)
    }
  })

  // Approval words (design-system.md §4): whoever approves a plan reads what can go wrong and how it
  // is undone. A kind without its words would say that ExponetDB does not know.
  it('has the approval words of every kind it runs, and of no other', () => {
    expect(Object.keys(PLAN_WORDS).sort()).toEqual([...names].sort())
  })

  it('covers the kinds the stability report named', () => {
    for (const name of [
      'migration.baseline',
      'ledger.reconcile',
      'migration.import.replay',
      'migration.revisions.purge',
      'operation.force_release',
      'registry.cluster.register',
      'registry.database.retire',
      'target.decommission',
      'target.register',
      'credential.rotate',
      'migration.apply',
      'node.enroll',
      'backup.catalog.refresh',
    ]) {
      expect(covered.has(name), name).toBe(true)
    }
  })

  it('re-checks each covered kind against a fixed permission (the authority check can hold)', () => {
    for (const name of covered) {
      expect(isActionId(name), name).toBe(true)
      if (isActionId(name)) expect(actionDefinition(name).permission.kind, name).toBe('fixed')
    }
  })
})
