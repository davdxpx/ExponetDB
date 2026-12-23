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

const SETUP = `SET check_function_bodies = off;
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
CREATE FUNCTION counted() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM public.counted WHERE cents IS NOT NULL';
CREATE TABLE counted (LIKE plain); ALTER TABLE counted ADD PRIMARY KEY (id), ALTER cents SET DEFAULT public.counted();
CREATE TABLE cleared (LIKE plain); ALTER TABLE cleared ADD PRIMARY KEY (id), ALTER cents SET DEFAULT public.runs('x');
CREATE TABLE ptree (id bigint PRIMARY KEY, cents bigint, parent bigint REFERENCES ptree) PARTITION BY RANGE (id);
CREATE TABLE ptree_1 PARTITION OF ptree FOR VALUES FROM (0) TO (100);
CREATE TABLE sup (id bigint PRIMARY KEY, cents bigint);
CREATE TABLE sub (id bigint PRIMARY KEY, up bigint REFERENCES sup ON DELETE SET NULL, CHECK (public.runs('x') > 0));
CREATE TABLE ord (id bigint PRIMARY KEY, currency text, sum numeric);
CREATE TABLE ord_line (id bigint PRIMARY KEY, ord bigint, cents bigint, currency text);
CREATE FUNCTION totals() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.sum := (SELECT sum(cents) FROM public.ord_line WHERE ord = NEW.id); RETURN NEW; END $$;
CREATE TRIGGER total BEFORE INSERT OR UPDATE ON ord FOR EACH ROW EXECUTE FUNCTION totals();
CREATE SCHEMA arch; CREATE TABLE arch.plain (LIKE plain); GRANT USAGE ON SCHEMA arch TO ${OWNER}; GRANT SELECT ON arch.plain TO ${OWNER};
CREATE SCHEMA ${OWNER} AUTHORIZATION ${OWNER}; CREATE TABLE ${OWNER}.mine (LIKE plain); ALTER TABLE ${OWNER}.mine ADD PRIMARY KEY (id), OWNER TO ${OWNER};
CREATE RULE redirected AS ON UPDATE TO ${OWNER}.mine DO ALSO NOTHING;
CREATE TABLE mine (LIKE plain); ALTER TABLE mine ADD PRIMARY KEY (id);
CREATE TABLE computed (no bigint, cents bigint, id bigint GENERATED ALWAYS AS (no) STORED PRIMARY KEY);
CREATE SCHEMA closed; CREATE TABLE closed.t (id bigint PRIMARY KEY, cents bigint); ALTER TABLE closed.t OWNER TO ${OWNER};
CREATE TABLE trash (id bigint PRIMARY KEY);
CREATE TABLE slugs (id bigint PRIMARY KEY, cents bigint, slug text GENERATED ALWAYS AS (cents::text) STORED UNIQUE);
CREATE TRIGGER slug AFTER UPDATE OF slug ON slugs FOR EACH ROW EXECUTE FUNCTION clears();
CREATE TABLE hist (what bigint);
CREATE FUNCTION hist_counts() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.parent := (SELECT count(*) FROM public.hist); RETURN NEW; END $$;
CREATE FUNCTION hist_adds() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.hist SELECT count(*) FROM public.hist; RETURN NULL; END $$;
CREATE FUNCTION hist_adds_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.hist VALUES (1); RETURN NEW; END $$;
CREATE TABLE early (LIKE plain); ALTER TABLE early ADD PRIMARY KEY (id);
CREATE TRIGGER counts BEFORE UPDATE ON early FOR EACH ROW EXECUTE FUNCTION hist_counts();
CREATE TRIGGER adds AFTER UPDATE ON early FOR EACH ROW EXECUTE FUNCTION hist_adds();
CREATE TABLE late (LIKE plain); ALTER TABLE late ADD PRIMARY KEY (id);
CREATE TRIGGER adds AFTER UPDATE ON late FOR EACH ROW EXECUTE FUNCTION hist_adds();
CREATE TABLE mixed (LIKE plain); ALTER TABLE mixed ADD PRIMARY KEY (id);
CREATE TRIGGER first BEFORE UPDATE ON mixed FOR EACH ROW EXECUTE FUNCTION hist_adds_first();
CREATE TRIGGER adds AFTER UPDATE ON mixed FOR EACH ROW EXECUTE FUNCTION hist_adds();
CREATE TABLE versions (id bigint, n bigint);
CREATE FUNCTION keeps() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.versions SELECT OLD.id, coalesce(max(n), 0) + 1 FROM public.versions WHERE id = OLD.id; RETURN NEW; END $$;
CREATE TABLE kept (LIKE plain); ALTER TABLE kept ADD PRIMARY KEY (id);
CREATE TRIGGER keep BEFORE UPDATE ON kept FOR EACH ROW EXECUTE FUNCTION keeps();
CREATE TABLE later (LIKE plain); ALTER TABLE later ADD PRIMARY KEY (id);
CREATE TRIGGER adds AFTER UPDATE ON later FOR EACH ROW EXECUTE FUNCTION hist_adds();
CREATE CONSTRAINT TRIGGER ends AFTER UPDATE ON later DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hist_counts();
CREATE TABLE seeing (LIKE plain); ALTER TABLE seeing ADD PRIMARY KEY (id);
CREATE TRIGGER sees AFTER UPDATE ON seeing REFERENCING NEW TABLE AS rows FOR EACH ROW EXECUTE FUNCTION logs();
CREATE FUNCTION frozen() RETURNS trigger LANGUAGE plpgsql STABLE AS $$ BEGIN PERFORM count(*) FROM public.hist; RETURN NULL; END $$;
CREATE TABLE old (LIKE plain); ALTER TABLE old ADD PRIMARY KEY (id);
CREATE TRIGGER adds AFTER UPDATE ON old FOR EACH ROW EXECUTE FUNCTION hist_adds();
CREATE TRIGGER frozen AFTER UPDATE ON old FOR EACH ROW EXECUTE FUNCTION frozen();
CREATE FUNCTION numbers() RETURNS bigint LANGUAGE sql AS 'INSERT INTO public.hist VALUES (1) RETURNING what';
CREATE FUNCTION fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$ BEGIN NEW.state := (SELECT count(*) FROM plain); INSERT INTO plain VALUES (0); RETURN NEW; END $$;
ALTER TABLE arch.plain ADD PRIMARY KEY (id);
CREATE TRIGGER fixed BEFORE UPDATE ON arch.plain FOR EACH ROW EXECUTE FUNCTION fixed(); ALTER TABLE arch.plain OWNER TO ${OWNER};
CREATE TABLE walled (LIKE plain); ALTER TABLE walled ADD PRIMARY KEY (id), ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE TABLE fenced (LIKE plain); ALTER TABLE fenced ADD PRIMARY KEY (id), ENABLE ROW LEVEL SECURITY;
CREATE TABLE timed (LIKE plain); ALTER TABLE timed ADD PRIMARY KEY (id), ADD at timestamptz DEFAULT now();
CREATE EXTENSION moddatetime; CREATE TRIGGER touched BEFORE UPDATE ON timed FOR EACH ROW EXECUTE FUNCTION moddatetime(at);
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

async function plan(
  up: string,
  declared = 'destructive',
  searchPath?: string[],
  target: Target = t,
): Promise<PlanRecord> {
  return w.plan(target, {
    bundles: [
      w.bundle({
        name: 'in-pieces',
        transactional: false,
        declared,
        ...(searchPath === undefined ? {} : { searchPath }),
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
    expect(told[0]).toMatch(
      /at least about 7 for about 30,000 rows .* about 14 seconds; load, locks/,
    )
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
    [
      'a table whose trigger, not set off, reads this one',
      `PREPARE exponetdb_pieces (bigint, bigint) AS UPDATE ord_line SET currency = o.currency, cents = 1 FROM ord o WHERE ord_line.id > $1 AND ord_line.id <= $2 AND cents IS NULL AND o.id = ord_line.ord`,
    ],
    [
      'a table of the same name in another schema',
      `PREPARE exponetdb_pieces (bigint, bigint) AS UPDATE public.plain SET cents = a.cents FROM arch.plain a WHERE public.plain.id > $1 AND public.plain.id <= $2 AND public.plain.cents IS NULL AND a.id = public.plain.id`,
    ],
    ...[
      'id IN (SELECT id FROM trash)',
      'EXISTS (SELECT 1 FROM trash t WHERE t.id = plain.id)',
      'NOT EXISTS (SELECT 1 FROM trash t WHERE t.id = plain.id)',
    ].map((only): [string, string] => [
      `a DELETE with ${only}`,
      `PREPARE exponetdb_pieces (bigint, bigint) AS DELETE FROM plain WHERE id > $1 AND id <= $2 AND ${only}`,
    ]),
    [
      'a DELETE joined by the key',
      'PREPARE exponetdb_pieces (bigint, bigint) AS DELETE FROM plain USING trash t WHERE plain.id > $1 AND plain.id <= $2 AND t.id = plain.id',
    ],
    ['a trigger at the end that reads what it adds', update('late')],
    ['a trigger that numbers the versions of a row', update('kept')],
    ['a trigger whose fixed search path means another table', update('arch.plain')],
    ['row security that leaves the owner alone', update('fenced')],
    ['the trigger moddatetime', update('timed')],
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
    [
      'a default that reads the table',
      update('counted', 'bigint', 'cents = DEFAULT'),
      /"default cents of public.counted", which reads "public.counted"/,
    ],
    [
      'a default that can do anything',
      update('cleared', 'bigint', 'cents = DEFAULT'),
      /"default cents of public.cleared", and nothing proves/,
    ],
    [
      'a read table that a trigger fills',
      update('stamped', 'bigint', 'cents = (SELECT count(*) FROM log)'),
      /statement reads "public.log", which the change itself changes/,
    ],
    [
      'a read table that a foreign key empties',
      'PREPARE exponetdb_pieces (bigint, bigint) AS DELETE FROM head WHERE id > $1 AND id <= $2 AND EXISTS (SELECT FROM line WHERE line.head = head.id)',
      /statement reads "public.line"/,
    ],
    [
      'a partition of a table with a foreign key to itself',
      remove('ptree_1'),
      /foreign key to itself/,
    ],
    [
      'a check of a table behind a foreign key',
      remove('sup'),
      /"check sub_check of public.sub", and nothing proves/,
    ],
    ['a key computed from other columns', update('computed'), /is computed from other columns/],
    [
      'a trigger on a column computed from the one that is set',
      update('slugs'),
      /"trigger slug of public.slugs", and nothing proves/,
    ],
    [
      'a trigger before the change that reads what one after it adds',
      update('early'),
      /"trigger counts of public.early", which reads "public.hist"/,
    ],
    [
      'a trigger at the end that reads what one before the change adds',
      update('mixed'),
      /"trigger adds of public.mixed", which reads "public.hist"/,
    ],
    [
      'a trigger at the end of the transaction that reads what one before it adds',
      update('later'),
      /"trigger ends of public.later", which reads "public.hist"/,
    ],
    ['a trigger that sees all rows of a statement', update('seeing'), /sees all its rows at once/],
    [
      'a trigger that does not see what the statement did',
      update('old'),
      /"trigger frozen of public.old", which reads "public.hist"/,
    ],
    [
      'a function that adds to what the statement reads',
      update('plain', 'bigint', 'cents = public.numbers() + (SELECT count(*) FROM hist)'),
      /statement reads "public.hist", which the change itself changes/,
    ],
    ['row security that holds for the owner', update('walled'), /Row security of "public.walled"/],
    ['a schema the role may not use', update('closed.t'), /lacks USAGE on the whole/],
    ['too many rows', update('huge'), /about 300 million rows; one run covers at most 200 million/],
  ])('refuses %s', async (_, up, why) => {
    const p = await plan(up)
    const refused = lintOf(p).filter((l) => l.rule === 'pieces_refused')
    expect(p.decision).toBe('deny')
    expect(refused.map((l) => l.message).join('\n')).toMatch(why)
    // The head and its lines point at each other: that is told beside the read.
    expect(refused).toHaveLength(up.includes('EXISTS') ? 2 : 1)
    expect(refused[0]?.blocking).toBe(true)
  })

  it('tells of the current time in a default', async () => {
    const lint = lintOf(await plan(update('timed', 'bigint', 'cents = 1, at = DEFAULT')))
    expect(lint.some((l) => /It uses the current time/.test(l.message))).toBe(true)
  })

  it('looks at the table PostgreSQL would find for the role', async () => {
    const own = lintOf(await plan(update('mine'), 'destructive', ['$user', 'public']))
    expect(own.find((l) => l.rule === 'pieces_refused')?.message).toMatch(
      `A rule rewrites the statement: "redirected of ${OWNER}.mine"`,
    )
    const shared = lintOf(await plan(update('mine'), 'destructive', ['public']))
    expect(shared.some((l) => l.rule === 'pieces_refused')).toBe(false)
  })

  it('refuses quiet casts, operators and domains that read the table', async () => {
    const other = await w.registerTarget('pieces-values', 'nonprod')
    const admin = await superuserClient(pg, other.database)
    try {
      await admin.query(`CREATE TABLE plain (id bigint PRIMARY KEY, cents bigint);
        CREATE FUNCTION fits(n bigint) RETURNS boolean LANGUAGE sql STABLE AS 'SELECT count(*) < 5 FROM public.plain';
        CREATE DOMAIN small AS bigint CHECK (public.fits(VALUE)); ALTER TABLE plain OWNER TO ${OWNER}`)
    } finally {
      await admin.end()
    }
    const p = await plan(update('plain'), 'destructive', undefined, other)
    const refused = lintOf(p).filter((l) => l.rule === 'pieces_refused')
    expect(refused.map((l) => l.message)).toEqual([
      expect.stringMatching(
        /a cast, an operator or a domain of the database", which reads "public.plain"/,
      ),
    ])
  })
})
