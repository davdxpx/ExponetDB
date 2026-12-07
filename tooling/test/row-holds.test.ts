import { describe, expect, it } from 'vitest'
import {
  ALLOWED,
  guardedColumns,
  type RowHoldInput,
  repositoryInput,
  rowHoldProblems,
} from '../checks/row-holds.ts'

/** REV-BG R10-1: the row-hold check of writes referencing identities or grants. */
describe('row holds before the audit chain', () => {
  const repo = repositoryInput()

  /** The repository with one more source file or migration. */
  function planted(extra: { readonly source?: string; readonly migration?: string }): RowHoldInput {
    return {
      migrations: [
        ...repo.migrations,
        ...(extra.migration === undefined
          ? []
          : [{ bundle: '01ZZZZZZZZZZZZZZZZZZZZZZZZ_planted', sql: extra.migration }]),
      ],
      sources: [
        ...repo.sources,
        ...(extra.source === undefined
          ? []
          : [{ path: 'packages/registry/src/planted.ts', text: extra.source }]),
      ],
    }
  }

  it('holds for the repository', () => {
    expect(rowHoldProblems(repo)).toEqual([])
  })

  it('reads the guarded tables and columns from the migrations', () => {
    const guarded = guardedColumns(repo.migrations.map((m) => m.sql))
    expect(guarded.get('notify.notifications')).toEqual(
      new Set(['recipient_identity_id', 'grant_id']),
    )
    expect(guarded.get('breakglass.events')).toEqual(new Set(['grant_id']))
    expect(guarded.get('breakglass.grants')).toEqual(new Set(['identity_id', 'reviewed_by']))
    // A table of another schema is guarded only when it references a grant.
    expect(guarded.has('auth.web_sessions')).toBe(false)
  })

  it('fails on a raw insert into a guarded table outside a held writer', () => {
    const problems = rowHoldProblems(
      planted({
        source: `export async function tellEveryone(tx: Tx, ids: string[]) {
  await appendAuditEvent(tx, event, options)
  await tx.query('x', \`INSERT INTO notify.notifications (notification_id, kind, recipient_identity_id)
     VALUES ($1, $2, $3)\`, [a, b, c])
}`,
      }),
    )
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(
      'packages/registry/src/planted.ts::tellEveryone::notify.notifications',
    )
  })

  it('fails on an insert without a column list, and on a method of a class', () => {
    const problems = rowHoldProblems(
      planted({
        source: `export class Planted {
  async #record(tx: Tx) {
    if (ready) {
      await tx.query('x', 'INSERT INTO breakglass.events VALUES ($1, $2, $3)', [a, b, c])
    }
  }
}`,
      }),
    )
    expect(problems).toEqual([expect.stringContaining('planted.ts::#record::breakglass.events')])
  })

  it('fails on an update that sets a referencing column, not on one that sets others', () => {
    const problems = rowHoldProblems(
      planted({
        source: `export async function review(tx: Tx) {
  await tx.query('a', \`UPDATE breakglass.grants g SET reviewed_by = $2 WHERE grant_id = $1\`, [a, b])
}
export async function count(tx: Tx) {
  await tx.query('b', \`UPDATE breakglass.grants SET uses = uses + 1 WHERE grant_id = $1\`, [a])
}`,
      }),
    )
    expect(problems).toEqual([expect.stringContaining('planted.ts::review::breakglass.grants')])
  })

  it('passes a writer that checks its hold before the write', () => {
    expect(
      rowHoldProblems(
        planted({
          source: `export async function recordThing(tx: Tx, hold: RowHold, grantId: string) {
  hold.requireGrant(grantId, 'thing')
  await tx.query('x', 'INSERT INTO breakglass.events (grant_id, kind) VALUES ($1, $2)', [grantId, k])
}`,
        }),
      ),
    ).toEqual([])
  })

  it('fails on a database function of a new bundle, and covers a new referencing table', () => {
    const problems = rowHoldProblems(
      planted({
        migration: `CREATE TABLE breakglass.notes (
  note_id  text PRIMARY KEY,
  grant_id text NOT NULL REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT
);
CREATE FUNCTION breakglass.note(p_grant text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $fn$
  INSERT INTO breakglass.notes (note_id, grant_id) VALUES ('n', p_grant);
$fn$;
CREATE FUNCTION breakglass.event(p_grant text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $fn$
  INSERT INTO breakglass.events (grant_id, kind) VALUES (p_grant, 'expired');
$fn$;`,
      }),
    )
    expect(problems).toHaveLength(2)
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('_planted::breakglass.note::breakglass.notes'),
        expect.stringContaining('_planted::breakglass.event::breakglass.events'),
      ]),
    )
  })

  it('fails on an allowed write that no longer exists, and every allowed write names a reason', () => {
    const problems = rowHoldProblems(repo, [
      ...ALLOWED,
      { key: 'packages/registry/src/gone.ts::gone::notify.notifications', reason: 'gone' },
    ])
    expect(problems).toEqual([
      'row holds: allowed write no longer exists: packages/registry/src/gone.ts::gone::notify.notifications',
    ])
    for (const a of ALLOWED) expect(a.reason.length).toBeGreaterThan(20)
  })

  it('matches quoted and spaced identifiers, in a write and in a migration', () => {
    const problems = rowHoldProblems(
      planted({
        source: `export async function quoted(tx: Tx) {
  await tx.query('a', 'INSERT INTO "notify"."notifications" ("notification_id", "recipient_identity_id") VALUES ($1, $2)', [a, b])
}
export async function spaced(tx: Tx) {
  await tx.query('b', \`UPDATE breakglass . grants SET "reviewed_by" = $2 WHERE grant_id = $1\`, [a, b])
}`,
        migration: `CREATE TABLE "breakglass"."marks" (
  mark_id    text PRIMARY KEY,
  "grant_id" text NOT NULL REFERENCES "breakglass"."grants" (grant_id) ON DELETE RESTRICT
);`,
      }),
    )
    expect(problems).toHaveLength(2)
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('planted.ts::quoted::notify.notifications'),
        expect.stringContaining('planted.ts::spaced::breakglass.grants'),
      ]),
    )
    const guarded = guardedColumns([
      ...repo.migrations.map((m) => m.sql),
      `CREATE TABLE "breakglass"."marks" (
  mark_id    text PRIMARY KEY,
  "grant_id" text NOT NULL REFERENCES "breakglass"."grants" (grant_id) ON DELETE RESTRICT
);`,
    ])
    expect(guarded.get('breakglass.marks')).toEqual(new Set(['grant_id']))
  })

  it('resolves a module-level SQL constant to the functions that use it', () => {
    // The constant follows a held writer: attributing it to the function before it (as a
    // nearest-function search would) would wrongly count it as held.
    const problems = rowHoldProblems(
      planted({
        source: `export async function heldWriter(tx: Tx, hold: RowHold, grantId: string) {
  hold.requireGrant(grantId, 'event')
  await tx.query('x', 'INSERT INTO breakglass.events (grant_id, kind) VALUES ($1, $2)', [grantId, k])
}

const TELL = \`INSERT INTO notify.notifications (notification_id, recipient_identity_id)
  VALUES ($1, $2)\`

export async function heldTeller(tx: Tx, hold: RowHold, who: string) {
  hold.requireIdentity(who, 'notification')
  await tx.query('t', TELL, [a, who])
}

export async function unheldTeller(tx: Tx, who: string) {
  await appendAuditEvent(tx, event, options)
  await tx.query('t', TELL, [a, who])
}`,
      }),
    )
    expect(problems).toEqual([
      expect.stringContaining('planted.ts::unheldTeller::notify.notifications'),
    ])
  })

  it('reports a SQL constant used in no function of its file under the constant, for an explicit allowance', () => {
    const source = `export const RECORD_EVENT = 'INSERT INTO breakglass.events (grant_id, kind) VALUES ($1, $2)'
`
    expect(rowHoldProblems(planted({ source }))).toEqual([
      expect.stringContaining('planted.ts::const RECORD_EVENT::breakglass.events'),
    ])
    expect(
      rowHoldProblems(planted({ source }), [
        ...ALLOWED,
        {
          key: 'packages/registry/src/planted.ts::const RECORD_EVENT::breakglass.events',
          reason: 'planted: used only by a writer that holds the grant first',
        },
      ]),
    ).toEqual([])
  })
})
