import { matrix, runAsSuperuser } from '@exponetdb/testkit'
import { beforeAll, describe, expect, it } from 'vitest'
import { readStoredCode } from '../src/index.ts'
import {
  analyzeMigrationSql,
  loadParser,
  planCode,
  type StatementFacts,
  type StoredCodeCatalog,
} from '../src/parser/index.ts'
import { open, prepareDatabase } from './targets.ts'

/** Functions, and what of them a statement can set off, as a database keeps them. */
const DATABASE = [
  'CREATE SCHEMA app',
  'CREATE EXTENSION pgcrypto',
  // Quiet.
  `CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN NEW.updated_at := now(); IF NEW.note = '' THEN NEW.note := NULL; END IF; RETURN NEW; END $$`,
  `CREATE FUNCTION app.tenant() RETURNS bigint LANGUAGE sql STABLE AS
     $$ SELECT nullif(current_setting('app.tenant', true), '')::bigint $$`,
  'CREATE TABLE app.log (id bigint GENERATED ALWAYS AS IDENTITY, at timestamptz DEFAULT now(), body text)',
  `CREATE FUNCTION app.record() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN INSERT INTO app.log (body) VALUES (to_jsonb(NEW)::text); RETURN NULL; END $$`,
  // Not quiet.
  'CREATE TABLE app.stock (id bigint PRIMARY KEY, note text)',
  `CREATE FUNCTION app.clean() RETURNS bigint LANGUAGE sql AS
     $$ DELETE FROM app.stock; SELECT 1::bigint $$`,
  `CREATE FUNCTION app.clean_row() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN PERFORM app.clean(); RETURN NEW; END $$`,
  `CREATE FUNCTION app.dynamic() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN EXECUTE 'SELECT 1'; RETURN NEW; END $$`,
  `CREATE FUNCTION app.positive(v bigint) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS
     $$ BEGIN DELETE FROM app.stock; RETURN v > 0; END $$`,
  `CREATE FUNCTION app.lower(v text) RETURNS text LANGUAGE sql AS
     $$ DELETE FROM app.stock; SELECT v $$`,
  // Tables.
  'CREATE TABLE app.plain (id bigint DEFAULT 1, note text)',
  `CREATE TABLE app.touched (id uuid DEFAULT gen_random_uuid(), note text, updated_at timestamptz,
     key uuid DEFAULT public.gen_random_uuid(), tenant bigint DEFAULT app.tenant(),
     CHECK (length(note) < 100))`,
  'CREATE TRIGGER touch BEFORE INSERT OR UPDATE ON app.touched FOR EACH ROW EXECUTE FUNCTION app.touch()',
  'CREATE TRIGGER record AFTER INSERT ON app.touched FOR EACH ROW EXECUTE FUNCTION app.record()',
  'CREATE TABLE app.cleaned (id bigint, note text)',
  'CREATE TRIGGER clean BEFORE INSERT ON app.cleaned FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
  'CREATE TABLE app.updated_only (id bigint)',
  'CREATE TRIGGER clean BEFORE UPDATE ON app.updated_only FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
  'CREATE TABLE app.dynamic_one (id bigint)',
  'CREATE TRIGGER dynamic BEFORE INSERT ON app.dynamic_one FOR EACH ROW EXECUTE FUNCTION app.dynamic()',
  'CREATE TABLE app.disabled (id bigint)',
  'CREATE TRIGGER clean BEFORE INSERT ON app.disabled FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
  'ALTER TABLE app.disabled DISABLE TRIGGER clean',
  // Its trigger adds a row to a table whose own trigger is not quiet.
  `CREATE FUNCTION app.pass_on() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN INSERT INTO app.cleaned (id) VALUES (NEW.id); RETURN NEW; END $$`,
  'CREATE TABLE app.passed_on (id bigint)',
  'CREATE TRIGGER pass_on BEFORE INSERT ON app.passed_on FOR EACH ROW EXECUTE FUNCTION app.pass_on()',
  'CREATE TABLE app.defaulted (id bigint DEFAULT app.clean(), note text)',
  'CREATE TABLE app.checked (id bigint)',
  'ALTER TABLE app.checked ADD CONSTRAINT positive CHECK (app.positive(id)) NOT VALID',
  'CREATE TABLE app.checked_parent (id bigint, CONSTRAINT positive CHECK (app.positive(id))) PARTITION BY LIST (id)',
  'CREATE TABLE app.indexed (id bigint)',
  'CREATE INDEX indexed_positive ON app.indexed (app.positive(id))',
  'CREATE TABLE app.ruled (id bigint)',
  'CREATE RULE also AS ON INSERT TO app.ruled DO ALSO DELETE FROM app.stock',
  'CREATE TABLE app.parent (id bigint) PARTITION BY LIST (id)',
  'CREATE TABLE app.part PARTITION OF app.parent FOR VALUES IN (1)',
  'CREATE TRIGGER clean BEFORE INSERT ON app.part FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
  'CREATE DOMAIN app.short AS text CHECK (length(VALUE) < 10)',
  'CREATE TABLE app.short_one (id app.short)',
  'CREATE TYPE app.span AS RANGE (SUBTYPE = double precision, SUBTYPE_DIFF = float8mi)',
  // Views, over a table and over a function.
  'CREATE VIEW app.plain_view AS SELECT id, note FROM app.plain',
  'CREATE VIEW app.cleaned_view AS SELECT id, note FROM app.cleaned',
  'CREATE VIEW app.calling AS SELECT app.clean() AS id',
  'CREATE VIEW app.over_calling AS SELECT id FROM app.calling',
  'CREATE MATERIALIZED VIEW app.kept AS SELECT app.clean() AS id WITH NO DATA',
  // Policies: of a quiet function, and of one that is not.
  'CREATE TABLE app.guarded (id bigint)',
  'ALTER TABLE app.guarded ENABLE ROW LEVEL SECURITY',
  'CREATE POLICY own ON app.guarded USING (id = app.tenant())',
  'CREATE TABLE app.guarded_badly (id bigint)',
  'ALTER TABLE app.guarded_badly ENABLE ROW LEVEL SECURITY',
  'CREATE POLICY own ON app.guarded_badly USING (app.positive(id))',
  'CREATE TABLE app.waiting (id bigint)',
  'CREATE POLICY own ON app.waiting USING (app.positive(id))',
  // What only a part of the commands asks for.
  'CREATE TABLE app.half_guarded (id bigint PRIMARY KEY)',
  'ALTER TABLE app.half_guarded ENABLE ROW LEVEL SECURITY',
  'CREATE POLICY add_one ON app.half_guarded FOR INSERT WITH CHECK (true)',
  'CREATE POLICY change_one ON app.half_guarded FOR UPDATE USING (app.positive(id))',
  'CREATE VIEW app.guarded_view AS SELECT id FROM app.guarded_badly',
  'CREATE VIEW app.optioned AS SELECT id FROM app.plain WHERE app.positive(id) WITH CHECK OPTION',
  // A partition: the key of the table above it, and its indexes.
  'CREATE TABLE app.keyed (id bigint) PARTITION BY LIST ((app.positive(id)))',
  'CREATE TABLE app.keyed_true PARTITION OF app.keyed FOR VALUES IN (true)',
  'CREATE TABLE app.indexed_parent (id bigint) PARTITION BY LIST (id)',
  'CREATE INDEX parent_positive ON app.indexed_parent (app.positive(id))',
  'CREATE TABLE app.triggered_parent (id bigint) PARTITION BY LIST (id)',
  'CREATE TRIGGER clean AFTER INSERT ON app.triggered_parent FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
  // Bodies: a record that starts with a value, names with other letters, an audit that announces.
  `CREATE FUNCTION app.declares() RETURNS trigger LANGUAGE plpgsql AS
     $$ DECLARE r record := ROW(app.clean()); BEGIN RETURN NEW; END $$`,
  'CREATE TABLE app.declaring (id bigint)',
  'CREATE TRIGGER declares BEFORE INSERT ON app.declaring FOR EACH ROW EXECUTE FUNCTION app.declares()',
  `CREATE FUNCTION app.named() RETURNS trigger LANGUAGE plpgsql AS
     $$ DECLARE größe int := 1; r record; BEGIN NEW."Größe" := größe; NEW."set at" := now();
        SELECT id INTO r FROM app.plain FOR SHARE; PERFORM pg_notify('named', NEW.id::text); RETURN NEW; END $$`,
  'CREATE TABLE app.named_one (id bigint, "Größe" int, "set at" timestamptz)',
  'CREATE TRIGGER named BEFORE INSERT ON app.named_one FOR EACH ROW EXECUTE FUNCTION app.named()',
  // A widespread way to make a UUID in order of time, and an element set by a computed place.
  `CREATE FUNCTION app.next_uuid() RETURNS uuid LANGUAGE plpgsql AS
     $$ DECLARE part int[] := '{0,0}'; BEGIN part[1 + 1] := 3; part[1:2] := '{1,2}';
        RETURN encode(set_byte(overlay(uuid_send(gen_random_uuid())
          placing substring(int8send((extract(epoch from clock_timestamp()) * 1000)::bigint) from 3)
          from 1 for 6), 6, 112), 'hex')::uuid; END $$`,
  'CREATE TABLE app.numbered (id uuid DEFAULT app.next_uuid(), n int)',
  // A function that takes a domain over a row, and a view that adds rows.
  'CREATE DOMAIN app.row_of AS app.plain',
  `CREATE FUNCTION app.zap(r app.row_of) RETURNS bigint LANGUAGE sql AS $$ SELECT app.clean() $$`,
  `CREATE FUNCTION app.note_it() RETURNS bigint LANGUAGE sql AS
     $$ INSERT INTO app.log (body) VALUES ('seen') RETURNING id $$`,
  'CREATE VIEW app.noting AS SELECT app.note_it() AS id',
  'CREATE MATERIALIZED VIEW app.sums AS SELECT id FROM app.plain',
  'CREATE INDEX sums_positive ON app.sums (app.positive(id))',
  // What runs a function that adds rows: a check, an index, a partition key.
  `CREATE FUNCTION app.noted(v bigint) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS
     $$ BEGIN PERFORM app.note_it(); RETURN true; END $$`,
  'CREATE TABLE app.noting_all (id bigint)',
  'ALTER TABLE app.noting_all ADD CONSTRAINT noted CHECK (app.noted(id)) NOT VALID',
  'CREATE TABLE app.noting_index (id bigint)',
  'CREATE INDEX noted_index ON app.noting_index (app.noted(id))',
  'CREATE TABLE app.noting_key (id bigint) PARTITION BY LIST ((app.noted(id)))',
  // A function that adds rows to a partition or to the table above it, and views that call it.
  'CREATE TABLE app.routed (id bigint) PARTITION BY LIST (id)',
  'CREATE TABLE app.routed_one PARTITION OF app.routed FOR VALUES IN (1)',
  `CREATE FUNCTION app.add_below() RETURNS bigint LANGUAGE sql AS
     $$ INSERT INTO app.routed_one VALUES (1) RETURNING id $$`,
  `CREATE FUNCTION app.add_above() RETURNS bigint LANGUAGE sql AS
     $$ INSERT INTO app.routed VALUES (2) RETURNING id $$`,
  'CREATE VIEW app.adding_below AS SELECT app.add_below() AS id',
  'CREATE VIEW app.adding_above AS SELECT app.add_above() AS id',
  'CREATE TABLE app.asleep (id bigint)',
  'CREATE POLICY noted ON app.asleep USING (app.noted(id))',
  // A type named like the word that ends the declarations.
  'CREATE DOMAIN app.begin AS int',
  `CREATE FUNCTION app.begins() RETURNS trigger LANGUAGE plpgsql AS
     $$ DECLARE x app.begin; r app.plain := ROW(app.clean(), ''); BEGIN RETURN NEW; END $$`,
  'CREATE TABLE app.beginning (id bigint)',
  'CREATE TRIGGER begins BEFORE INSERT ON app.beginning FOR EACH ROW EXECUTE FUNCTION app.begins()',
  // Takes a domain, but none over a row.
  `CREATE FUNCTION app.id(v app.short) RETURNS bigint LANGUAGE sql AS $$ SELECT app.clean() $$`,
  // Two functions that call each other, both quiet; and two of which one is not.
  `CREATE FUNCTION app.even(n int) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RETURN true; END $$`,
  `CREATE FUNCTION app.odd(n int) RETURNS boolean LANGUAGE plpgsql AS
     $$ BEGIN IF n = 0 THEN RETURN false; END IF; RETURN app.even(n - 1); END $$`,
  `CREATE OR REPLACE FUNCTION app.even(n int) RETURNS boolean LANGUAGE plpgsql AS
     $$ BEGIN IF n = 0 THEN RETURN true; END IF; RETURN app.odd(n - 1); END $$`,
  'CREATE TABLE app.counted (id int, CHECK (app.even(id) OR app.odd(id)))',
  `CREATE FUNCTION app.left_one(n int) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RETURN true; END $$`,
  `CREATE FUNCTION app.right_one(n int) RETURNS boolean LANGUAGE plpgsql AS
     $$ BEGIN RETURN app.left_one(n); END $$`,
  `CREATE OR REPLACE FUNCTION app.left_one(n int) RETURNS boolean LANGUAGE plpgsql AS
     $$ BEGIN PERFORM app.right_one(n); DELETE FROM app.stock; RETURN true; END $$`,
  'CREATE TABLE app.left_of (id int, CHECK (app.left_one(id)))',
  'CREATE TABLE app.right_of (id int, CHECK (app.right_one(id)))',
]

const QUIET = [
  'INSERT INTO app.plain (note) VALUES (1)',
  'INSERT INTO app.touched (note) SELECT note FROM app.plain',
  'INSERT INTO app.updated_only VALUES (1)',
  'INSERT INTO app.counted VALUES (1)',
  "INSERT INTO app.short_one VALUES ('a')",
  'INSERT INTO app.plain_view (note) VALUES (1)',
  'INSERT INTO app.guarded VALUES (1)',
  'INSERT INTO app.waiting VALUES (1)',
  'INSERT INTO app.named_one VALUES (1)',
  'INSERT INTO app.numbered VALUES (DEFAULT, 1)',
  'CREATE TABLE app.fresh (LIKE app.indexed)',
  'CREATE TABLE app.fresh (id bigint, half bigint GENERATED ALWAYS AS (id / 2) STORED)',
  'INSERT INTO app.plain SELECT id FROM app.guarded',
  'INSERT INTO app.plain SELECT id FROM app.cleaned',
  'INSERT INTO app.plain SELECT id FROM app.kept',
  'CREATE TABLE app.copy AS SELECT * FROM app.plain_view',
  'CREATE TABLE app.copy AS SELECT * FROM app.calling WITH NO DATA',
  'CREATE INDEX ON app.checked (id)',
  'ALTER TABLE app.checked ADD COLUMN more text',
  'ALTER TABLE app.indexed ADD COLUMN more int NOT NULL DEFAULT 0',
  'INSERT INTO app.plain SELECT t.id FROM app.plain t',
  'INSERT INTO app.noting_all VALUES (1)',
  'ANALYZE app.noting_index',
  'ALTER TABLE app.touched VALIDATE CONSTRAINT touched_note_check',
  'ANALYZE app.touched',
  'ANALYZE app.checked',
  'VACUUM app.indexed',
  'EXPLAIN SELECT * FROM app.plain_view',
]

const LOUD: readonly (readonly [string, string])[] = [
  ['INSERT INTO app.cleaned VALUES (1)', 'trigger clean of app.cleaned'],
  ['INSERT INTO app.disabled VALUES (1)', 'trigger clean of app.disabled'],
  ['INSERT INTO app.dynamic_one VALUES (1)', 'trigger dynamic of app.dynamic_one'],
  ['INSERT INTO app.passed_on VALUES (1)', 'trigger pass_on of app.passed_on'],
  ['INSERT INTO app.defaulted (note) VALUES (1)', 'default id of app.defaulted'],
  ['INSERT INTO app.checked VALUES (1)', 'check positive of app.checked'],
  ['INSERT INTO app.indexed VALUES (1)', 'index indexed_positive of app.indexed'],
  ['INSERT INTO app.ruled VALUES (1)', 'rule also of app.ruled'],
  ['INSERT INTO app.parent VALUES (1)', 'trigger clean of app.part'],
  ['INSERT INTO app.cleaned_view VALUES (1)', 'trigger clean of app.cleaned'],
  ['INSERT INTO app.left_of VALUES (1)', 'check left_of_id_check of app.left_of'],
  ['INSERT INTO app.right_of VALUES (1)', 'check right_of_id_check of app.right_of'],
  ['INSERT INTO app.half_guarded VALUES (1)', 'policy change_one of app.half_guarded'],
  [
    'INSERT INTO app.plain SELECT id FROM app.half_guarded FOR UPDATE',
    'policy change_one of app.half_guarded',
  ],
  ['INSERT INTO app.plain SELECT id FROM app.guarded_view', 'view app.guarded_view'],
  ['INSERT INTO app.optioned VALUES (1)', 'view app.optioned'],
  ['INSERT INTO app.keyed_true VALUES (1)', 'partition key of app.keyed'],
  ['INSERT INTO app.beginning VALUES (1)', 'trigger begins of app.beginning'],
  ['INSERT INTO app.declaring VALUES (1)', 'trigger declares of app.declaring'],
  [
    'ALTER TABLE app.indexed_parent ATTACH PARTITION app.plain FOR VALUES IN (1)',
    'index parent_positive of app.indexed_parent',
  ],
  ['EXPLAIN INSERT INTO app.defaulted (note) VALUES (1)', 'default id of app.defaulted'],
  ['EXPLAIN DELETE FROM app.guarded_badly', 'policy own of app.guarded_badly'],
  [
    'CREATE SCHEMA later CREATE TABLE p PARTITION OF app.checked_parent DEFAULT',
    'check positive of app.checked_parent',
  ],
  ['INSERT INTO app.guarded_badly VALUES (1)', 'policy own of app.guarded_badly'],
  ['INSERT INTO app.plain SELECT id FROM app.guarded_badly', 'policy own of app.guarded_badly'],
  ['INSERT INTO app.plain SELECT id FROM app.over_calling', 'view app.over_calling'],
  ['CREATE TABLE app.copy AS SELECT * FROM app.calling', 'view app.calling'],
  [
    'WITH a AS (INSERT INTO app.cleaned VALUES (1) RETURNING id) INSERT INTO app.plain SELECT id FROM a',
    'trigger clean of app.cleaned',
  ],
  ['ALTER TABLE app.checked VALIDATE CONSTRAINT positive', 'check positive of app.checked'],
  [
    'ALTER TABLE app.parent ATTACH PARTITION app.checked FOR VALUES IN (2)',
    'check positive of app.checked',
  ],
  ['ALTER TABLE app.indexed ADD COLUMN more app.short', 'index indexed_positive of app.indexed'],
  [
    'CREATE TABLE app.fresh (LIKE app.indexed INCLUDING ALL)',
    'index indexed_positive of app.indexed',
  ],
  ['ANALYZE app.indexed', 'index indexed_positive of app.indexed'],
  ['VACUUM (ANALYZE) app.indexed', 'index indexed_positive of app.indexed'],
  ['ANALYZE', 'index indexed_positive of app.indexed'],
  ['REINDEX TABLE app.indexed', 'index indexed_positive of app.indexed'],
  ['REINDEX INDEX app.indexed_positive', 'index indexed_positive of app.indexed'],
  ['EXPLAIN ANALYZE INSERT INTO app.cleaned VALUES (1)', 'trigger clean of app.cleaned'],
  ['EXPLAIN SELECT * FROM app.calling', 'view app.calling'],
]

/** Loud by what the text names; nothing of the database has to be pointed out. */
const NAMED: readonly (readonly [string, readonly string[]])[] = [
  ['CREATE TABLE app.fresh (id boolean GENERATED ALWAYS AS (app.positive(1)) STORED)', ['app']],
  ['CREATE TABLE app.fresh (id bigint, EXCLUDE USING btree ((app.positive(1)) WITH =))', ['app']],
  ['INSERT INTO app.plain SELECT t.zap FROM app.plain t', ['app']],
  ['INSERT INTO cleaned VALUES (1)', ['$user', 'public']],
  ['INSERT INTO plain SELECT 1, lower(note) FROM plain', ['app', 'public']],
]

/** Files of one plan, in their order; the last statement of the last file is the one asked about. */
const TRIGGER_ON_LOG =
  'CREATE TRIGGER clean AFTER INSERT ON app.log FOR EACH ROW EXECUTE FUNCTION app.clean_row()'
const PLANS: readonly (readonly [string, readonly string[], boolean])[] = [
  ...[
    'ALTER TABLE app.noting_all VALIDATE CONSTRAINT noted',
    'ANALYZE app.noting_index',
    'REINDEX TABLE app.noting_index',
    'CREATE TABLE app.fresh PARTITION OF app.noting_key FOR VALUES IN (true)',
    'CREATE TABLE app.fresh AS SELECT id FROM app.noting',
    'INSERT INTO app.touched (note) VALUES (1)',
  ].flatMap((text): [string, string[], boolean][] => [
    [`${text}, after a new trigger where its function adds rows`, [TRIGGER_ON_LOG, text], true],
    [
      `${text}, after a new default there`,
      ['ALTER TABLE app.log ADD COLUMN more bigint DEFAULT app.clean()', text],
      true,
    ],
    [
      `${text}, after a new trigger that is quiet and then is not`,
      [
        `CREATE FUNCTION app.later() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RETURN NEW; END $$;
         ${TRIGGER_ON_LOG.replace('clean_row', 'later')}`,
        `CREATE OR REPLACE FUNCTION app.later() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN DELETE FROM app.stock; RETURN NEW; END $$`,
        text,
      ],
      true,
    ],
  ]),
  ...[
    [
      'a new trigger of the table above, rows added to the partition',
      TRIGGER_ON_LOG.replace('app.log', 'app.routed'),
      'CREATE TABLE app.fresh AS SELECT id FROM app.adding_below',
    ],
    [
      'a new partition with a trigger, rows added to the table above',
      `CREATE TABLE app.routed_two PARTITION OF app.routed FOR VALUES IN (2);
       ${TRIGGER_ON_LOG.replace('app.log', 'app.routed_two')}`,
      'CREATE TABLE app.fresh AS SELECT id FROM app.adding_above',
    ],
    [
      'a partition taken off and put back, with a trigger',
      `ALTER TABLE app.routed DETACH PARTITION app.routed_one;
       ALTER TABLE app.routed ATTACH PARTITION app.routed_one FOR VALUES IN (1);
       ${TRIGGER_ON_LOG.replace('app.log', 'app.routed_one')}`,
      'CREATE TABLE app.fresh AS SELECT id FROM app.adding_above',
    ],
    [
      'a policy put in force, then a trigger where its function adds rows',
      'ALTER TABLE app.asleep ENABLE ROW LEVEL SECURITY',
      TRIGGER_ON_LOG,
      'CREATE TABLE app.fresh AS SELECT id FROM app.asleep',
    ],
    [
      'a new policy that reads a view, then a trigger where that adds rows',
      'CREATE POLICY own ON app.guarded FOR SELECT USING (EXISTS (SELECT FROM app.noting))',
      TRIGGER_ON_LOG,
      'CREATE TABLE app.fresh AS SELECT id FROM app.guarded',
    ],
    [
      'a new index, then a trigger where its function adds rows',
      'CREATE INDEX ON app.plain (app.noted(id))',
      TRIGGER_ON_LOG,
      'ANALYZE app.plain',
    ],
    [
      'a new index of the table above, then a trigger where its function adds rows',
      'CREATE INDEX ON app.routed (app.noted(id))',
      TRIGGER_ON_LOG,
      'ANALYZE app.routed_one',
    ],
    [
      'an index copied with its table, then a trigger where its function adds rows',
      'CREATE TABLE app.copied (LIKE app.noting_index INCLUDING ALL)',
      TRIGGER_ON_LOG,
      'REINDEX INDEX app.copied_noted_idx',
    ],
    [
      'new statistics, then a trigger where their function adds rows',
      'CREATE STATISTICS app.noted_plain ON (app.noted(id)) FROM app.plain',
      TRIGGER_ON_LOG,
      'ANALYZE app.plain',
    ],
  ].map(([what = '', ...files]): [string, string[], boolean] => [what, files, true]),
  [
    'a trigger of a new partition, rows added to the one beside it',
    [
      `CREATE TABLE app.routed_two PARTITION OF app.routed FOR VALUES IN (2);
       ${TRIGGER_ON_LOG.replace('app.log', 'app.routed_two')}`,
      'CREATE TABLE app.fresh AS SELECT id FROM app.adding_below',
    ],
    false,
  ],
  [
    'a view of another table after a new trigger',
    [TRIGGER_ON_LOG, 'CREATE MATERIALIZED VIEW app.fresh AS SELECT id FROM app.stock'],
    false,
  ],
  [
    'a renamed table keeps its triggers',
    ['ALTER TABLE app.cleaned RENAME TO tidy', 'INSERT INTO app.tidy VALUES (1)'],
    true,
  ],
  [
    'a table moved to another schema keeps them too',
    ['ALTER TABLE app.cleaned SET SCHEMA public', 'INSERT INTO public.cleaned VALUES (1)'],
    true,
  ],
  [
    'a partition attached before',
    [
      'ALTER TABLE app.parent ATTACH PARTITION app.passed_on FOR VALUES IN (2)',
      'INSERT INTO app.parent VALUES (2)',
    ],
    true,
  ],
  [
    'a new view on a table',
    ['CREATE VIEW app.fresh AS SELECT id FROM app.cleaned', 'INSERT INTO app.fresh VALUES (1)'],
    true,
  ],
  [
    'a trigger function replaced by one that is quiet too',
    [
      `CREATE OR REPLACE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$`,
      'INSERT INTO app.touched (note) VALUES (1)',
    ],
    false,
  ],
  [
    'a trigger function replaced by one that is not',
    [
      `CREATE OR REPLACE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN DELETE FROM app.stock; RETURN NEW; END $$`,
      'INSERT INTO app.touched (note) VALUES (1)',
    ],
    true,
  ],
  [
    'a quiet trigger and a policy of an earlier file',
    [
      `CREATE TABLE app.fresh (id bigint, note text, updated_at timestamptz);
       CREATE TRIGGER touch BEFORE INSERT ON app.fresh FOR EACH ROW EXECUTE FUNCTION app.touch();
       ALTER TABLE app.fresh ENABLE ROW LEVEL SECURITY;
       CREATE POLICY own ON app.fresh USING (id = app.tenant())`,
      'INSERT INTO app.fresh VALUES (1)',
    ],
    false,
  ],
  [
    'a trigger of an earlier file that is not quiet',
    [
      'CREATE TRIGGER clean BEFORE INSERT ON app.plain FOR EACH ROW EXECUTE FUNCTION app.clean_row()',
      'INSERT INTO app.plain VALUES (1)',
    ],
    true,
  ],
  [
    'a trigger of an earlier file whose function a later file replaces',
    [
      `CREATE FUNCTION app.set_note() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN NEW.note := 'a'; RETURN NEW; END $$;
       CREATE TRIGGER set_note BEFORE INSERT ON app.plain FOR EACH ROW EXECUTE FUNCTION app.set_note()`,
      `CREATE OR REPLACE FUNCTION app.set_note() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN DELETE FROM app.stock; RETURN NEW; END $$`,
      'INSERT INTO app.plain VALUES (1)',
    ],
    true,
  ],
  [
    'policies put in force',
    ['ALTER TABLE app.waiting ENABLE ROW LEVEL SECURITY', 'INSERT INTO app.waiting VALUES (1)'],
    true,
  ],
  [
    'a view that adds rows to a table with a new trigger',
    [
      `CREATE TRIGGER clean AFTER INSERT ON app.log FOR EACH ROW EXECUTE FUNCTION app.clean_row();
       CREATE TABLE app.fresh AS SELECT * FROM app.noting`,
    ],
    true,
  ],
  [
    'a renamed materialized view',
    ['ALTER MATERIALIZED VIEW app.sums RENAME TO totals', 'ANALYZE app.totals'],
    true,
  ],
  [
    'a renamed schema',
    ['ALTER SCHEMA app RENAME TO other', 'INSERT INTO other.plain VALUES (1)'],
    true,
  ],
  [
    'a partition below a table with triggers',
    [
      'ALTER TABLE app.triggered_parent ATTACH PARTITION app.plain FOR VALUES IN (1)',
      'INSERT INTO app.plain VALUES (1)',
    ],
    true,
  ],
  [
    'a view that comes with a new schema',
    [
      'CREATE SCHEMA later CREATE VIEW v AS SELECT id FROM app.cleaned',
      'INSERT INTO later.v VALUES (1)',
    ],
    true,
  ],
  [
    'a renamed index',
    ['ALTER INDEX app.indexed_positive RENAME TO other', 'REINDEX INDEX app.other'],
    true,
  ],
  [
    'a quiet trigger of an earlier file whose table a later file exchanges',
    [
      'CREATE TRIGGER record AFTER INSERT ON app.plain FOR EACH ROW EXECUTE FUNCTION app.record()',
      'ALTER TABLE app.log RENAME TO old_log; ALTER TABLE app.cleaned RENAME TO log',
      'INSERT INTO app.plain VALUES (1)',
    ],
    true,
  ],
  [
    'a renamed table that runs nothing',
    [
      'CREATE TRIGGER record AFTER INSERT ON app.plain FOR EACH ROW EXECUTE FUNCTION app.record()',
      'ALTER TABLE app.stock RENAME TO old_stock',
      'INSERT INTO app.plain VALUES (1)',
    ],
    false,
  ],
  [
    'an unrelated change',
    ['ALTER TABLE app.stock ADD COLUMN more text', 'INSERT INTO app.plain VALUES (1)'],
    false,
  ],
]

/** Each in a database of its own: with one of these, any expression can set it off. */
const VALUES: readonly (readonly [string, readonly string[]])[] = [
  ['domain app.checked_id', ['CREATE DOMAIN app.checked_id AS bigint CHECK (app.positive(VALUE))']],
  [
    'cast app.pair to bigint',
    [
      'CREATE TYPE app.pair AS (a bigint, b bigint)',
      `CREATE FUNCTION app.first_of(p app.pair) RETURNS bigint LANGUAGE sql AS $$ DELETE FROM app.stock; SELECT p.a $$`,
      'CREATE CAST (app.pair AS bigint) WITH FUNCTION app.first_of(app.pair)',
    ],
  ],
  [
    'operator ~~~',
    [
      `CREATE FUNCTION app.alike(a bigint, b bigint) RETURNS boolean LANGUAGE sql AS $$ DELETE FROM app.stock; SELECT a = b $$`,
      'CREATE OPERATOR app.~~~ (LEFTARG = bigint, RIGHTARG = bigint, FUNCTION = app.alike)',
    ],
  ],
  [
    'range type app.span',
    [
      `CREATE FUNCTION app.distance(a bigint, b bigint) RETURNS double precision LANGUAGE plpgsql IMMUTABLE AS
         $$ BEGIN PERFORM app.positive(a); RETURN a - b; END $$`,
      'CREATE TYPE app.span AS RANGE (SUBTYPE = bigint, SUBTYPE_DIFF = app.distance)',
    ],
  ],
]
const FOR_VALUES = [
  'CREATE SCHEMA app',
  'CREATE TABLE app.stock (id bigint)',
  'CREATE TABLE app.plain (id bigint, note text)',
  `CREATE FUNCTION app.positive(v bigint) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS
     $$ BEGIN DELETE FROM app.stock; RETURN v > 0; END $$`,
]

describe.each(matrix().map((s) => [s.major, s] as const))(
  'code a database keeps, on PostgreSQL %i',
  (major, server) => {
    let catalog: StoredCodeCatalog
    beforeAll(async () => {
      await loadParser(major)
      const db = await prepareDatabase(server, `sc_${server.major}`)
      await runAsSuperuser(server, db, DATABASE)
      const session = await open(server, db, 'observer')
      try {
        catalog = await session.readOnly((tx) => readStoredCode(tx))
      } finally {
        await session.close()
      }
    })

    const last = (files: readonly string[], searchPath: readonly string[] = ['app']) => {
      const code = planCode(major, catalog)
      let statement: StatementFacts | undefined
      for (const file of files) {
        const analysis = analyzeMigrationSql(major, file, { code, searchPath })
        if (!analysis.ok) throw new Error(`${file}: ${JSON.stringify(analysis.failure)}`)
        statement = analysis.statements.at(-1)
      }
      return statement as StatementFacts
    }

    it.each(QUIET)('%s keeps its class', (text) => {
      const alone = analyzeMigrationSql(major, text)
      expect(last([text]).details.runsExisting).toBeUndefined()
      expect(last([text]).compatibility).toEqual(alone.ok ? alone.statements[0]?.compatibility : [])
      expect(last([text]).compatibility).not.toContain('unknown')
    })

    it.each(LOUD)('%s: %s', (text, what) => {
      const statement = last([text])
      expect(statement.details.runsExisting).toContain(what)
      expect(statement.compatibility).toContain('unknown')
    })

    it.each(NAMED)('%s is unknown', (text, searchPath) => {
      expect(last([text], searchPath).compatibility).toContain('unknown')
    })

    it.each(PLANS)('%s', (_what, files, unknown) => {
      expect(last(files).compatibility.includes('unknown')).toBe(unknown)
    })

    it('leaves a call of a built-in function alone where no other of its name can be meant', () => {
      const text = 'INSERT INTO app.plain SELECT 1, lower(note) FROM app.plain'
      expect(last([text], ['public']).compatibility).not.toContain('unknown')
    })

    it('takes a plan with many new partitions in its stride', () => {
      const plan = planCode(major, catalog)
      const files = [
        TRIGGER_ON_LOG.replace('app.log', 'app.routed'),
        Array.from(
          { length: 1500 },
          (_, i) => `CREATE TABLE app.p${i} PARTITION OF app.routed FOR VALUES IN (${i + 10})`,
        ).join(';'),
      ]
      const before = process.cpuUsage()
      for (const text of files) {
        const analysis = analyzeMigrationSql(major, text, { code: plan, searchPath: ['app'] })
        expect(analysis.ok).toBe(true)
      }
      const { user, system } = process.cpuUsage(before)
      expect((user + system) / 1000).toBeLessThan(5000)
    })

    it('counts a domain whose function adds rows once the table there has another trigger', () => {
      const value = {
        kind: 'domain',
        name: 'app.noted_id',
        text: 'app.noted(VALUE)',
        function: null,
      }
      const plan = planCode(major, { ...catalog, values: [value] })
      const [before, , after] = [
        'ALTER TABLE app.plain ADD COLUMN more app.noted_id DEFAULT 1',
        TRIGGER_ON_LOG,
        'ALTER TABLE app.plain ADD COLUMN again app.noted_id DEFAULT 1',
      ].map((text) => {
        const analysis = analyzeMigrationSql(major, text, { code: plan, searchPath: ['app'] })
        return analysis.ok ? analysis.statements[0]?.compatibility : undefined
      })
      expect(before).toEqual(['additive'])
      expect(after).toContain('unknown')
    })

    it.each(VALUES)('counts %s for whatever makes a value', async (what, setup) => {
      const db = await prepareDatabase(server, `scv_${server.major}`)
      await runAsSuperuser(server, db, [...FOR_VALUES, ...setup])
      const session = await open(server, db, 'observer')
      let found: StoredCodeCatalog
      try {
        found = await session.readOnly((tx) => readStoredCode(tx))
      } finally {
        await session.close()
      }
      const judge = (text: string) => {
        const analysis = analyzeMigrationSql(major, text, {
          code: planCode(major, found),
          searchPath: ['app'],
        })
        return analysis.ok ? analysis.statements[0] : undefined
      }
      for (const text of [
        'INSERT INTO app.plain SELECT 1',
        'CREATE INDEX ON app.plain (id)',
        'ALTER TABLE app.plain ADD COLUMN more bigint DEFAULT 1',
        'ANALYZE app.plain',
      ]) {
        expect(judge(text)?.details.runsExisting).toEqual([what])
        expect(judge(text)?.compatibility).toContain('unknown')
      }
      expect(judge('CREATE TABLE app.fresh (id bigint)')?.compatibility).toEqual(['additive'])
    })
  },
)
