import { afterAll, beforeAll, expect, it } from 'vitest'
import { catalogLines, compareCatalogs } from '../src/catalog.ts'
import { rowsOf } from '../src/rows.ts'
import { type MigratedTestDatabase, migratedTestDatabase } from '../src/testing/index.ts'

/**
 * The check of a restored store compares it with a store built from the bundles on the day of the
 * check. The two hold partitions of different days and months, and only their shape may count: a
 * partition name the comparison does not know as periodic would refuse every good export that was
 * made in another month.
 */
let db: MigratedTestDatabase

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_periods')
})

afterAll(async () => {
  await db?.drop()
})

const PARTITIONS = `SELECT c.oid::regclass::text AS name, i.inhparent::regclass::text AS parent
                      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                     WHERE c.relispartition AND c.relkind = 'r' ORDER BY 1`

it('finds no difference between stores whose partitions are of other months', async () => {
  await db.asSuperuser(async (c) => {
    const lines = () =>
      catalogLines({
        query: async (_queryClass, sql, params = []) => {
          const result = await c.query({ text: sql, values: [...params] })
          return { rows: rowsOf(result.rows), rowCount: result.rowCount ?? 0 }
        },
      })
    const partitions = async (): Promise<{ name: string; parent: string }[]> =>
      (await c.query(PARTITIONS)).rows
    await c.query("BEGIN; SELECT set_config('search_path', '', true)")
    try {
      const today = await partitions()
      const reference = await lines()
      for (const { name } of today) await c.query(`DROP TABLE ${name}`)

      // The product's own functions name the partitions; only their clock is moved.
      const { rows: makers } = await c.query(
        `SELECT p.oid::regproc::text AS name, p.pronargs AS args, pg_get_functiondef(p.oid) AS definition
           FROM pg_proc p WHERE p.proname ~ '^ensure_.*partitions$'`,
      )
      for (const { name, args, definition } of makers) {
        const moved = definition.replaceAll(
          'clock_timestamp()',
          "(clock_timestamp() + interval '130 days')",
        )
        expect(moved, name).not.toBe(definition)
        await c.query(moved)
        await c.query(`SELECT ${name}(${args === 0 ? '' : '1'})`)
        await c.query(definition)
      }

      const later = await partitions()
      const names = new Set(today.map((p) => p.name))
      expect(later.filter((p) => names.has(p.name))).toEqual([])
      expect(new Set(later.map((p) => p.parent))).toEqual(new Set(today.map((p) => p.parent)))
      expect(compareCatalogs(reference, await lines())).toEqual([])
    } finally {
      await c.query('ROLLBACK')
    }
  })
})
