import { dropDatabase, matrix, runAsSuperuser, withSuperuser } from '@exponetdb/testkit'
import { describe, expect, it } from 'vitest'
import {
  LEDGER_TABLES,
  ledgerTrust,
  lockMarker,
  markerWithin,
  preflightStamp,
  readLedgerMeta,
  readLedgerRows,
  readMarker,
  readMigrationEvents,
  readVerifications,
  type Stamp,
  stampTarget,
  type TargetSession,
} from '../src/index.ts'
import { open, prepareDatabase } from './targets.ts'

/**
 * Before ExponetDB reads schema `exponetdb` it knows whose it is (ledger.md
 * §2.8): the catalogs must show the ledger owner or a superuser as owner and
 * the tables as `stampTarget` makes them. Everything else is refused without
 * a statement that names the table.
 */
const TARGET = 'tgt_01M4A000000000000000000010'

function stamp(session: TargetSession): Stamp {
  return {
    databaseOid: session.facts.databaseOid,
    installationId: 'ins_01M4A000000000000000000001',
    targetId: TARGET,
    targetPath: 'acme/app/staging',
    tier: 'nonprod',
    generation: 1,
    operationId: 'op_01M4A000000000000000000003',
    projectId: 'prj_01M4A000000000000000000004',
  }
}

const MARKER_TABLE = `CREATE TABLE exponetdb.target_identity (installation_id text, target_id text,
  target_path text, tier text, generation int, stamped_at timestamptz, stamped_by_op text, cluster_system_id text)`
const OPEN_TO_ALL = [
  'GRANT USAGE ON SCHEMA exponetdb TO PUBLIC',
  'GRANT SELECT ON ALL TABLES IN SCHEMA exponetdb TO PUBLIC',
]

describe.each(matrix().map((s) => [s.major, s] as const))(
  'whose ledger it is, on PostgreSQL %i',
  (_m, server) => {
    const app = `ledger_trust_app_${server.major}`

    /** A database whose owner of `app` is an ordinary role; `body` runs in it, then all is dropped. */
    async function within(
      label: string,
      statements: readonly string[],
      body: (db: string) => Promise<void>,
    ): Promise<void> {
      const db = await prepareDatabase(server, `trust_${label}_${server.major}`)
      try {
        await runAsSuperuser(server, db, [
          `DO $$ BEGIN CREATE ROLE ${app}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
          `GRANT CREATE ON DATABASE "${db}" TO ${app}`,
          ...statements,
        ])
        await body(db)
      } finally {
        await dropDatabase(server, db)
        await runAsSuperuser(server, 'postgres', [`DROP ROLE IF EXISTS ${app}`])
      }
    }

    async function using<T>(
      db: string,
      role: 'migrator' | 'observer' | 'operator' | 'verifier' | 'reader',
      fn: (session: TargetSession) => Promise<T>,
    ): Promise<T> {
      const session = await open(server, db, role)
      try {
        return await fn(session)
      } finally {
        await session.close()
      }
    }

    it('refuses the marker of another role without reading the table', async () => {
      await within(
        'foreign',
        [
          `SET ROLE ${app}`,
          'CREATE SCHEMA exponetdb',
          MARKER_TABLE,
          // Fails as soon as a statement on the table is planned.
          `CREATE FUNCTION exponetdb.never(i int) RETURNS int IMMUTABLE LANGUAGE plpgsql AS
             $f$ BEGIN IF current_user <> '${app}' THEN RAISE EXCEPTION 'evaluated'; END IF; RETURN i; END $f$`,
          'CREATE INDEX ON exponetdb.target_identity (target_id) WHERE generation > exponetdb.never(1)',
          'CREATE TABLE exponetdb.schema_migrations (migration_id text)',
          ...OPEN_TO_ALL,
          'RESET ROLE',
        ],
        async (db) => {
          for (const role of ['migrator', 'observer', 'operator', 'verifier', 'reader'] as const) {
            await using(db, role, async (session) => {
              expect(await readMarker(session)).toEqual({ status: 'unreadable', reason: 'owner' })
              await expect(session.readOnly((tx) => readLedgerRows(tx))).rejects.toMatchObject({
                code: 'TARGET_IDENTITY_MISMATCH',
                reason: 'ledger_not_trusted',
              })
            })
          }
          await using(db, 'migrator', async (session) => {
            await expect(
              preflightStamp(session, stamp(session), session.facts.systemIdentifier),
            ).rejects.toMatchObject({ reason: 'marker_unreadable', details: { reason: 'owner' } })
          })
        },
      )
    })

    it('asks for the owner of the schema and of the table, each', async () => {
      await within(
        'halves',
        [`CREATE SCHEMA exponetdb AUTHORIZATION ${app}`, MARKER_TABLE, ...OPEN_TO_ALL],
        async (db) => {
          await using(db, 'observer', async (session) => {
            expect(await readMarker(session)).toEqual({ status: 'unreadable', reason: 'owner' })
            await runAsSuperuser(server, db, [
              'ALTER SCHEMA exponetdb OWNER TO exponetdb_ledger_owner',
              `ALTER TABLE exponetdb.target_identity OWNER TO ${app}`,
            ])
            expect(await readMarker(session)).toEqual({ status: 'unreadable', reason: 'owner' })
            await runAsSuperuser(server, db, [
              'ALTER TABLE exponetdb.target_identity OWNER TO exponetdb_ledger_owner',
            ])
            // Now it is the ledger's own, and only empty.
            expect(await readMarker(session)).toEqual({ status: 'unreadable', reason: 'empty' })
          })
        },
      )
    })

    it('refuses a table that is not as plain as ExponetDB makes it', async () => {
      const changes: readonly (readonly [what: string, on: string, off: string])[] = [
        [
          'a partial index',
          'CREATE INDEX odd ON exponetdb.target_identity (tier) WHERE generation > 1',
          'DROP INDEX exponetdb.odd',
        ],
        [
          'an index on an expression',
          'CREATE INDEX odd ON exponetdb.target_identity (lower(tier))',
          'DROP INDEX exponetdb.odd',
        ],
        [
          'statistics on an expression',
          'CREATE STATISTICS exponetdb.odd ON (lower(tier)) FROM exponetdb.target_identity',
          'DROP STATISTICS exponetdb.odd',
        ],
        [
          'row security',
          'ALTER TABLE exponetdb.target_identity ENABLE ROW LEVEL SECURITY',
          'ALTER TABLE exponetdb.target_identity DISABLE ROW LEVEL SECURITY',
        ],
        [
          'a child table',
          'CREATE TABLE exponetdb.odd () INHERITS (exponetdb.target_identity)',
          'DROP TABLE exponetdb.odd',
        ],
        [
          'a rule',
          'CREATE RULE odd AS ON INSERT TO exponetdb.target_identity DO ALSO NOTHING',
          'DROP RULE odd ON exponetdb.target_identity',
        ],
        [
          'a trigger with a function of another role',
          'CREATE TRIGGER odd BEFORE INSERT ON exponetdb.target_identity FOR EACH ROW EXECUTE FUNCTION public.odd()',
          'DROP TRIGGER odd ON exponetdb.target_identity',
        ],
        [
          'a trigger with a condition',
          'CREATE TRIGGER odd BEFORE INSERT ON exponetdb.target_identity FOR EACH ROW WHEN (NEW.generation > 0) EXECUTE FUNCTION exponetdb.refuse_change()',
          'DROP TRIGGER odd ON exponetdb.target_identity',
        ],
        [
          'a check with a function of its own',
          'ALTER TABLE exponetdb.target_identity ADD CONSTRAINT odd CHECK (public.odd_int() = 1)',
          'ALTER TABLE exponetdb.target_identity DROP CONSTRAINT odd',
        ],
        [
          'a check that calls a built-in function',
          'ALTER TABLE exponetdb.target_identity ADD CONSTRAINT odd CHECK (pg_catalog.length(tier) > 0)',
          'ALTER TABLE exponetdb.target_identity DROP CONSTRAINT odd',
        ],
        [
          'a default that calls a built-in function',
          "ALTER TABLE exponetdb.target_identity ALTER COLUMN tier SET DEFAULT pg_catalog.lower('X')",
          'ALTER TABLE exponetdb.target_identity ALTER COLUMN tier DROP DEFAULT',
        ],
        [
          'a default with a function of its own',
          'ALTER TABLE exponetdb.target_identity ALTER COLUMN generation SET DEFAULT public.odd_int()',
          'ALTER TABLE exponetdb.target_identity ALTER COLUMN generation DROP DEFAULT',
        ],
        [
          'a generated column',
          'ALTER TABLE exponetdb.target_identity ADD COLUMN odd int GENERATED ALWAYS AS (generation + 1) STORED',
          'ALTER TABLE exponetdb.target_identity DROP COLUMN odd',
        ],
        [
          'a column of a type of its own',
          'ALTER TABLE exponetdb.target_identity ADD COLUMN odd public.odd_type',
          'ALTER TABLE exponetdb.target_identity DROP COLUMN odd',
        ],
        [
          'a view in its place',
          'ALTER TABLE exponetdb.target_identity RENAME TO kept; CREATE VIEW exponetdb.target_identity AS SELECT * FROM exponetdb.kept',
          'DROP VIEW exponetdb.target_identity; ALTER TABLE exponetdb.kept RENAME TO target_identity',
        ],
      ]
      await within(
        'plain',
        [
          `CREATE FUNCTION public.odd() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
          `ALTER FUNCTION public.odd() OWNER TO ${app}`,
          'CREATE DOMAIN public.odd_type AS text',
          `CREATE FUNCTION public.odd_int() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
        ],
        async (db) => {
          await using(db, 'migrator', async (session) => {
            await stampTarget(session, stamp(session), session.facts.systemIdentifier)
          })
          await using(db, 'observer', async (session) => {
            for (const [what, on, off] of changes) {
              await runAsSuperuser(server, db, [on])
              expect(await readMarker(session), what).toEqual({
                status: 'unreadable',
                reason: 'shape',
              })
              await runAsSuperuser(server, db, [off])
              expect((await readMarker(session)).status, `without ${what}`).toBe('present')
            }
          })
        },
      )
    })

    it('reads a stamped ledger with every role, also one that a superuser owns after a restore', async () => {
      await within('own', [], async (db) => {
        await using(db, 'migrator', async (session) => {
          await stampTarget(session, stamp(session), session.facts.systemIdentifier)
        })
        const everything = async () => {
          for (const role of ['migrator', 'observer', 'operator', 'verifier', 'reader'] as const) {
            await using(db, role, async (session) => {
              await session.readOnly(async (tx) => {
                expect(await ledgerTrust(tx, LEDGER_TABLES), role).toBe('trusted')
                expect((await markerWithin(tx)).status, role).toBe('present')
                expect((await readLedgerMeta(tx))?.ledgerSchemaVersion).toBe(1)
                expect(await readLedgerRows(tx)).toEqual([])
                expect(await readMigrationEvents(tx)).toEqual([])
                expect(await readVerifications(tx)).toEqual([])
              })
            })
          }
          await using(db, 'migrator', (session) =>
            session.transaction(() =>
              lockMarker(session, {
                installationId: stamp(session).installationId,
                targetId: TARGET,
                generation: 1,
                systemIdentifier: session.facts.systemIdentifier,
              }),
            ),
          )
        }
        await everything()
        const superuser = await withSuperuser(
          server,
          db,
          async (c) => (await c.query('SELECT current_user::text AS name')).rows[0].name as string,
        )
        await runAsSuperuser(server, db, [
          `ALTER SCHEMA exponetdb OWNER TO "${superuser}"`,
          ...LEDGER_TABLES.map((t) => `ALTER TABLE exponetdb.${t} OWNER TO "${superuser}"`),
        ])
        await everything()
        // One table of another role is enough to refuse a transaction that writes the ledger.
        await runAsSuperuser(server, db, [`ALTER TABLE exponetdb.migration_events OWNER TO ${app}`])
        await using(db, 'migrator', async (session) => {
          await expect(
            session.transaction(() =>
              lockMarker(session, {
                installationId: stamp(session).installationId,
                targetId: TARGET,
                generation: 1,
                systemIdentifier: session.facts.systemIdentifier,
              }),
            ),
          ).rejects.toMatchObject({ reason: 'ledger_not_trusted' })
        })
      })
    })

    it('notices a table that was replaced before or after it was looked at', async () => {
      const swap = [
        'DROP SCHEMA exponetdb CASCADE',
        `SET ROLE ${app}`,
        'CREATE SCHEMA exponetdb',
        MARKER_TABLE,
        ...OPEN_TO_ALL,
        'RESET ROLE',
      ]
      for (const when of ['before', 'after'] as const) {
        await within(`swap_${when}`, [], async (db) => {
          await using(db, 'migrator', async (session) => {
            await stampTarget(session, stamp(session), session.facts.systemIdentifier)
          })
          await using(db, 'observer', async (session) => {
            const seen: string[] = []
            // The transaction already has its snapshot when the body starts.
            const state = await session.readOnly(async (tx) => {
              if (when === 'before') await runAsSuperuser(server, db, swap)
              return markerWithin({
                facts: tx.facts,
                readCursor: (...args) => tx.readCursor(...args),
                query: async (statement, params, options) => {
                  if (when === 'after' && statement.text.startsWith('LOCK')) {
                    await runAsSuperuser(server, db, swap)
                  }
                  seen.push(statement.text)
                  return tx.query(statement, params, options)
                },
              })
            })
            expect(state).toMatchObject({ status: 'unreadable' })
            expect(seen.some((text) => text.startsWith('LOCK'))).toBe(when === 'after')
            expect(seen.some((text) => text.includes('FROM exponetdb.'))).toBe(false)
          })
        })
      }
    })

    it('works again once a superuser gave everything back, with its functions', async () => {
      await within('back', [], async (db) => {
        await using(db, 'migrator', async (session) => {
          await stampTarget(session, stamp(session), session.facts.systemIdentifier)
        })
        const everythingTo = (owner: string) => [
          `ALTER SCHEMA exponetdb OWNER TO ${owner}`,
          ...LEDGER_TABLES.map((t) => `ALTER TABLE exponetdb.${t} OWNER TO ${owner}`),
          ...['refuse_change', 'guard_migration_update', 'guard_identity_update'].map(
            (f) => `ALTER FUNCTION exponetdb.${f}() OWNER TO ${owner}`,
          ),
        ]
        await using(db, 'observer', async (session) => {
          await runAsSuperuser(server, db, everythingTo(app))
          expect(await readMarker(session)).toEqual({ status: 'unreadable', reason: 'owner' })
          await runAsSuperuser(server, db, everythingTo('exponetdb_ledger_owner'))
          expect((await readMarker(session)).status).toBe('present')
        })
      })
    })

    it('lets nobody add a trigger while a transaction writes the ledger', async () => {
      await within('writer', [], async (db) => {
        await using(db, 'migrator', async (session) => {
          await stampTarget(session, stamp(session), session.facts.systemIdentifier)
          await session.transaction(async () => {
            await lockMarker(session, {
              installationId: stamp(session).installationId,
              targetId: TARGET,
              generation: 1,
              systemIdentifier: session.facts.systemIdentifier,
            })
            for (const table of LEDGER_TABLES) {
              await expect(
                runAsSuperuser(server, db, [
                  `SET lock_timeout = '300ms'`,
                  `CREATE TRIGGER odd BEFORE INSERT ON exponetdb.${table} FOR EACH ROW EXECUTE FUNCTION exponetdb.refuse_change()`,
                ]),
                table,
              ).rejects.toMatchObject({ code: '55P03' })
            }
          })
        })
      })
    })

    it('holds the table from the check to the end of the transaction', async () => {
      await within('held', [], async (db) => {
        await using(db, 'migrator', async (session) => {
          await stampTarget(session, stamp(session), session.facts.systemIdentifier)
        })
        await using(db, 'observer', async (session) => {
          await session.readOnly(async (tx) => {
            expect((await markerWithin(tx)).status).toBe('present')
            for (const change of [
              `ALTER TABLE exponetdb.target_identity OWNER TO ${app}`,
              'ALTER TABLE exponetdb.target_identity RENAME TO other',
              'DROP SCHEMA exponetdb CASCADE',
            ]) {
              await expect(
                runAsSuperuser(server, db, [`SET lock_timeout = '300ms'`, change]),
                change,
              ).rejects.toMatchObject({ code: '55P03' })
            }
          })
        })
      })
    })
  },
)
