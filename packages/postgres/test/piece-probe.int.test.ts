import { matrix } from '@exponetdb/testkit'
import { describe, expect, it } from 'vitest'
import {
  type CutTable,
  executePiece,
  probePiece,
  sql,
  TargetError,
  type TargetSession,
  type TrustedSql,
} from '../src/index.ts'
import { open, prepareDatabase } from './targets.ts'

/**
 * The second execution of a piece (ADR-0049 §2): it tells a row that the piece itself had written from
 * a row that somebody else committed in between, also when the piece wrote in subtransactions.
 */
const T: CutTable = { schema: 'public', name: 't', key: 'id', keyType: 'int4' }

const FILL = sql`PREPARE exponetdb_pieces (int4, int4) AS
  UPDATE public.t SET total = 1 WHERE id > $1 AND id <= $2 AND total IS NULL`
const AGAIN = sql`PREPARE exponetdb_pieces (int4, int4) AS
  UPDATE public.t SET total = total + 1 WHERE id > $1 AND id <= $2`

/** Rows 1 to 3 in one subtransaction that is over, 4 to 6 in one each, the rest by the piece itself. */
const IN_BLOCKS = sql`DO $$ BEGIN
  BEGIN UPDATE public.t SET total = 1 WHERE id <= 3; EXCEPTION WHEN division_by_zero THEN NULL; END;
  FOR i IN 4..6 LOOP
    BEGIN UPDATE public.t SET total = 1 WHERE id = i; EXCEPTION WHEN division_by_zero THEN NULL; END;
  END LOOP;
END $$`

describe.each(matrix().map((s) => [s.major, s] as const))(
  'the second execution of a piece on PostgreSQL %i',
  (_m, server) => {
    async function inPiece<T>(
      label: string,
      change: TrustedSql,
      fn: (piece: TargetSession, app: TargetSession) => Promise<T>,
    ): Promise<T> {
      const db = await prepareDatabase(server, `probe_${label}_${server.major}`, undefined, [
        'CREATE TABLE public.t (id int4 PRIMARY KEY, total int4)',
        'INSERT INTO public.t SELECT i, NULL FROM generate_series(1, 20) i',
        'GRANT SELECT, INSERT, UPDATE ON public.t TO PUBLIC',
        'GRANT USAGE ON SCHEMA public TO PUBLIC',
      ])
      const piece = await open(server, db, 'migrator')
      const app = await open(server, db, 'operator')
      try {
        await piece.query(change)
        await piece.query(sql`BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE`)
        return await fn(piece, app)
      } finally {
        await piece.close()
        await app.close()
      }
    }
    const probe = (piece: TargetSession) => probePiece(piece, T, '0', '100', 5000)

    it('leaves the rows of somebody else as they were written, whoever wrote the others', async () => {
      await inPiece('others', FILL, async (piece, app) => {
        await piece.query(IN_BLOCKS)
        expect(await executePiece(piece, T, '0', '100', 5000)).toBe(14)
        await app.query(sql`INSERT INTO public.t SELECT i, NULL FROM generate_series(21, 40) i`)
        const limit = async () =>
          (await piece.reader().query(sql`SELECT current_setting('lock_timeout') AS v`)).map((x) =>
            x.text('v'),
          )
        const before = await limit()
        expect(await probe(piece)).toBe('done')
        expect(await limit()).toEqual(before)
        await piece.query(sql`COMMIT`)
        const rows = await app
          .reader()
          .query(
            sql`SELECT count(*) FILTER (WHERE total = 1) AS done, count(*) FILTER (WHERE total IS NULL) AS old FROM public.t`,
          )
        expect(rows.map((r) => [r.text('done'), r.text('old')])).toEqual([['20', '20']])
      })
    })

    it('finds a row that a subtransaction of the piece had written, beside rows of somebody else', async () => {
      await inPiece('blocks', AGAIN, async (piece, app) => {
        // The piece itself writes nothing: only what the blocks wrote is there to be changed again.
        await piece.query(IN_BLOCKS)
        await app.query(sql`INSERT INTO public.t SELECT i, NULL FROM generate_series(21, 40) i`)
        expect(await probe(piece)).toBe('changes_again')
      })
    })

    it('asks for another try when somebody else holds a row that is new', async () => {
      await inPiece('held', FILL, async (piece, app) => {
        await executePiece(piece, T, '0', '100', 5000)
        await app.query(sql`INSERT INTO public.t VALUES (21, NULL)`)
        await app.query(sql`BEGIN`)
        await app.query(sql`UPDATE public.t SET total = NULL WHERE id = 21`)
        expect(await probe(piece)).toBe('locked')
      })
    })

    it('takes a deadlock like a refused lock, and no other error', async () => {
      await inPiece('deadlock', FILL, async (piece) => {
        const failing = (sqlstate: string) =>
          new Proxy(piece, {
            get(real, name) {
              if (name === 'affected') {
                return () =>
                  Promise.reject(new TargetError('TARGET_SQL_ERROR', 'server_error', { sqlstate }))
              }
              const value = Reflect.get(real, name, real)
              return typeof value === 'function' ? value.bind(real) : value
            },
          })
        expect(await probe(failing('40P01'))).toBe('locked')
        await expect(probe(failing('57014'))).rejects.toMatchObject({ sqlstate: '57014' })
      })
    })
  },
)
