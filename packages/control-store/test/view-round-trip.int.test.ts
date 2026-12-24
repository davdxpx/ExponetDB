import { afterAll, beforeAll, expect, it } from 'vitest'
import { type MigratedTestDatabase, migratedTestDatabase } from '../src/testing/index.ts'

/**
 * The check of a restored store compares what PostgreSQL prints for a view with what it prints
 * in a store built from the bundles. An export carries the printed text, so a view must print
 * the same after it was created from its own text. An unnamed constant in a later part of a
 * UNION does not: it comes back with a name, and every good export would be refused.
 */
let db: MigratedTestDatabase

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_views')
})

afterAll(async () => {
  await db?.drop()
})

const VIEWS = `SELECT c.oid::regclass::text AS name, pg_get_viewdef(c.oid) AS exported,
                      pg_get_viewdef(c.oid, true) AS printed
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind = 'v' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                ORDER BY 1`

/** The names of the views that print differently once they are created from their own text. */
async function changed(extra = ''): Promise<{ views: number; names: string[] }> {
  return db.asSuperuser(async (c) => {
    await c.query("BEGIN; SELECT set_config('search_path', '', true)")
    try {
      if (extra !== '') await c.query(extra)
      const before = (await c.query(VIEWS)).rows
      for (const view of before) {
        await c.query(`CREATE OR REPLACE VIEW ${view.name} AS ${view.exported}`)
      }
      const after = (await c.query(VIEWS)).rows
      return {
        views: before.length,
        names: before.filter((v, i) => v.printed !== after[i]?.printed).map((v) => v.name),
      }
    } finally {
      await c.query('ROLLBACK')
    }
  })
}

it('prints every view the same after an export and a restore', async () => {
  const { views, names } = await changed()
  expect(views).toBeGreaterThan(1)
  expect(names).toEqual([])
})

it('finds a view that does not', async () => {
  const { names } = await changed(
    "CREATE VIEW control.unnamed AS SELECT u.kind FROM (SELECT 'a' AS kind UNION ALL SELECT 'b') u",
  )
  expect(names).toEqual(['control.unnamed'])
})
