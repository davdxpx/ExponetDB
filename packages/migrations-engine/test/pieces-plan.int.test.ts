import type { PlanRecord } from '@exponetdb/operations'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationWorld, OWNER, type Target, type World } from './world.ts'

/**
 * The plan of a data change in pieces (ADR-0049 §2) against real tables: what the catalog says of
 * the table decides whether it can be cut, and nothing runs.
 */
const pg = serverFor(17)
let w: World
let t: Target

const SETUP = `
CREATE TABLE plain (id bigint PRIMARY KEY, total numeric, cents bigint, state text, parent bigint);
INSERT INTO plain SELECT g, g, NULL, 'a' FROM generate_series(1, 30000) g;
CREATE TABLE by_uuid (LIKE plain); ALTER TABLE by_uuid DROP id, ADD id uuid PRIMARY KEY;
CREATE TABLE by_text (LIKE plain); ALTER TABLE by_text DROP id, ADD id text PRIMARY KEY;
CREATE TABLE by_two (LIKE plain); ALTER TABLE by_two ADD PRIMARY KEY (id, parent);
CREATE TABLE no_key (LIKE plain);
CREATE TABLE named (LIKE plain); ALTER TABLE named ADD no bigint PRIMARY KEY;
CREATE TABLE parted (id bigint PRIMARY KEY, total numeric, cents bigint) PARTITION BY RANGE (id);
CREATE TABLE parted_1 PARTITION OF parted FOR VALUES FROM (0) TO (100);
CREATE TABLE elder (LIKE plain); ALTER TABLE elder ADD PRIMARY KEY (id);
CREATE TABLE heir () INHERITS (elder);
CREATE VIEW seen AS SELECT * FROM plain;
CREATE TABLE ruled (LIKE plain); ALTER TABLE ruled ADD PRIMARY KEY (id);
CREATE RULE redirected AS ON UPDATE TO ruled DO ALSO NOTHING;
CREATE TABLE tree (id bigint PRIMARY KEY, total numeric, cents bigint, state text, parent bigint REFERENCES tree);
CREATE TABLE head (id bigint PRIMARY KEY, total numeric, cents bigint, last bigint);
CREATE TABLE line (id bigint PRIMARY KEY, head bigint REFERENCES head ON DELETE CASCADE);
ALTER TABLE head ADD FOREIGN KEY (last) REFERENCES line ON DELETE CASCADE;
CREATE TABLE owner_of (id bigint PRIMARY KEY, total numeric, cents bigint);
CREATE TABLE owned (id bigint PRIMARY KEY, up bigint REFERENCES owner_of ON DELETE CASCADE);
CREATE TABLE log (what text);
CREATE FUNCTION stamps() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.state := 'x'; RETURN NEW; END $$;
CREATE FUNCTION logs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.log VALUES ('x'); RETURN NULL; END $$;
CREATE FUNCTION sums() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.state := (SELECT sum(id) FROM public.summed); RETURN NEW; END $$;
CREATE FUNCTION clears() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM public.log; RETURN NULL; END $$;
CREATE FUNCTION doubled(n numeric) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT (n * 2)::bigint';
CREATE FUNCTION highest() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT max(id) FROM public.seen';
CREATE FUNCTION runs(q text) RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN EXECUTE q; RETURN 1; END $$;
CREATE TABLE stamped (LIKE plain); ALTER TABLE stamped ADD PRIMARY KEY (id);
CREATE TRIGGER stamp BEFORE UPDATE ON stamped FOR EACH ROW EXECUTE FUNCTION stamps();
CREATE TRIGGER log AFTER UPDATE ON stamped FOR EACH ROW EXECUTE FUNCTION logs();
CREATE TRIGGER other AFTER UPDATE OF state ON stamped FOR EACH ROW EXECUTE FUNCTION clears();
CREATE TRIGGER gone AFTER DELETE ON stamped FOR EACH ROW EXECUTE FUNCTION clears();
CREATE TRIGGER off AFTER UPDATE ON stamped FOR EACH ROW EXECUTE FUNCTION clears();
ALTER TABLE stamped DISABLE TRIGGER off;
CREATE TABLE summed (LIKE plain); ALTER TABLE summed ADD PRIMARY KEY (id);
CREATE TRIGGER sum BEFORE UPDATE ON summed FOR EACH ROW EXECUTE FUNCTION sums();
CREATE TABLE once (LIKE plain); ALTER TABLE once ADD PRIMARY KEY (id);
CREATE TRIGGER once AFTER UPDATE ON once FOR EACH STATEMENT EXECUTE FUNCTION logs();
CREATE TRIGGER clear AFTER DELETE ON owned FOR EACH ROW EXECUTE FUNCTION clears();
CREATE TABLE huge (LIKE plain); ALTER TABLE huge ADD PRIMARY KEY (id);
CREATE TABLE foreign_owner (LIKE plain); ALTER TABLE foreign_owner ADD PRIMARY KEY (id);
CREATE SCHEMA "my.shop"; CREATE TABLE "my.shop"."Order ""1""" (id bigint PRIMARY KEY, cents bigint);
ANALYZE;
UPDATE pg_class SET reltuples = 3e8 WHERE relname = 'huge';
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.oid::regclass AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'my.shop') AND c.relkind IN ('r', 'p', 'v') AND c.relname <> 'foreign_owner'
  LOOP EXECUTE format('ALTER TABLE %s OWNER TO ${OWNER}', r.name); END LOOP; END $$;
GRANT SELECT ON foreign_owner TO ${OWNER};
GRANT UPDATE (cents) ON foreign_owner TO ${OWNER};
GRANT USAGE ON SCHEMA "my.shop" TO ${OWNER};`

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_pieces', pg)
  t = await w.registerTarget('pieces', 'nonprod')
  const admin = await superuserClient(pg, t.database)
  try {
    await admin.query(SETUP)
  } finally {
    await admin.end()
  }
}, 240_000)

afterAll(async () => {
  await w?.close()
})

interface Lint {
  rule: string
  blocking: boolean
  message: string
}
const lintOf = (p: PlanRecord) =>
  (p.body['analysis'] as unknown as { perMigration: { lint: Lint[] }[] }).perMigration.flatMap(
    (m) => m.lint,
  )

async function plan(up: string, declared = 'destructive'): Promise<PlanRecord> {
  return w.plan(t, {
    bundles: [
      w.bundle({
        name: 'in-pieces',
        transactional: false,
        declared,
        up: `${up};\n`,
        verify: '-- covers: 0\nSELECT count(*) >= 0 AS ok FROM public.plain WHERE cents <> 1;\n',
      }),
    ],
  })
}
const update = (table: string, type = 'bigint', set = 'cents = 1', key = 'id') =>
  `PREPARE exponetdb_pieces (${type}, ${type}) AS UPDATE ${table} SET ${set} WHERE ${key} > $1 AND ${key} <= $2 AND cents IS NULL`
const remove = (table: string) =>
  `PREPARE exponetdb_pieces (bigint, bigint) AS DELETE FROM ${table} WHERE id > $1 AND id <= $2 AND cents = 1`

describe('the plan of a data change in pieces', () => {
  it('is denied only because nothing runs it yet, and says how many pieces it takes', async () => {
    const p = await plan(update('public.plain'), 'data_rewrite')
    const lint = lintOf(p)
    expect(p.decision).toBe('deny')
    expect(lint.filter((l) => l.blocking).map((l) => l.rule)).toEqual(['pieces_not_built'])
    const told = lint.filter((l) => l.rule === 'pieces_effect').map((l) => l.message)
    expect(told[0]).toMatch(/about 3 for about 30,000 rows .* up to about 6 seconds/)
    expect(p.body['analysis']).toMatchObject({
      perMigration: [
        {
          statements: [{ kind: 'UPDATE in pieces' }],
          compatibility: { observed: 'data_rewrite' },
          rowWork: { items: [{ relation: 'public.plain', work: 'change', rows: 30_000 }] },
        },
      ],
    })
  })

  it.each([
    ['a table found by the search path', update('plain')],
    ['a key of type uuid', update('by_uuid', 'uuid')],
    ['a partition', update('parted_1')],
    ['a quoted name', update('"my.shop"."Order ""1"""')],
    ['row triggers that only set, or add rows elsewhere', update('stamped')],
    ['a function that only computes', update('plain', 'bigint', 'cents = public.doubled(total)')],
    ['an update beside a foreign key to itself', update('tree')],
    ['a cascade that ends elsewhere', update('owner_of')],
  ])('accepts %s', async (_, up) => {
    const lint = lintOf(await plan(up))
    expect(lint.filter((l) => l.blocking).map((l) => [l.rule, l.message])).toEqual([
      ['pieces_not_built', expect.any(String)],
    ])
  })

  it.each([
    ['no such table', update('nowhere'), /no table "nowhere" in the search path/],
    ['a view', update('seen'), /not an ordinary table/],
    ['a partitioned table', update('parted'), /partitioned, or other tables inherit/],
    ['a table with heirs', update('elder'), /partitioned, or other tables inherit/],
    ['a key of text', update('by_text'), /no primary key of one column/],
    ['a key of two columns', update('by_two'), /no primary key of one column/],
    ['no key', update('no_key'), /no primary key of one column/],
    ['another column than the key', update('named'), /compare "id", but the primary key is "no"/],
    [
      'another type than the key',
      update('plain', 'integer'),
      /are integer, but the primary key is bigint/,
    ],
    ['a right on a column only', update('foreign_owner'), /lacks UPDATE on the whole/],
    ['a rule', update('ruled'), /A rule rewrites the statement: "redirected of public.ruled"/],
    ['a trigger for each statement', update('once'), /once for each statement.*"once"/],
    [
      'a trigger that reads the table',
      update('summed'),
      /"trigger sum of public.summed", which reads/,
    ],
    [
      'a trigger that deletes',
      update('stamped', 'bigint', "cents = 1, state = 'a'"),
      /"trigger other of public.stamped", and nothing proves/,
    ],
    [
      'a trigger of a DELETE',
      remove('stamped'),
      /"trigger gone of public.stamped", and nothing proves/,
    ],
    [
      'a trigger behind a cascade',
      remove('owner_of'),
      /"trigger clear of public.owned", and nothing proves/,
    ],
    [
      'a function that reads the table through a view',
      update('plain', 'bigint', 'cents = public.highest()'),
      /a function or a view in the statement", which reads/,
    ],
    [
      'a view of the table',
      update('plain', 'bigint', 'cents = (SELECT max(id) FROM seen)'),
      /a function or a view in the statement", which reads/,
    ],
    [
      'a function that can do anything',
      update('plain', 'bigint', "cents = public.runs('x')"),
      /a function in the statement", and nothing proves/,
    ],
    ['a DELETE and a foreign key to itself', remove('tree'), /foreign key to itself/],
    ['a cascade that comes back', remove('head'), /carries the change back/],
    ['too many rows', update('huge'), /about 300 million rows; one run covers at most 200 million/],
  ])('refuses %s', async (_, up, why) => {
    const p = await plan(up)
    const refused = lintOf(p).filter((l) => l.rule === 'pieces_refused')
    expect(p.decision).toBe('deny')
    expect(refused.map((l) => l.message).join('\n')).toMatch(why)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.blocking).toBe(true)
  })
})
