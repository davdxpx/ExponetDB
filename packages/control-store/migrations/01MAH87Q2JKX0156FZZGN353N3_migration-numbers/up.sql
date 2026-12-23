-- The numbers of a project's migrations: each is given out once, with the id of the migration it
-- is for. A number without a stored bundle is a gap, and the reservation says whose.
CREATE TABLE migrations.number_reservations (
  project_id    text        NOT NULL REFERENCES registry.projects (project_id) ON DELETE RESTRICT,
  number        integer     NOT NULL CHECK (number BETWEEN 1 AND 9999999),
  migration_id  text        NOT NULL CHECK (migration_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  name          text        NOT NULL CHECK (char_length(name) <= 64 AND name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  -- a caller's text: untrusted, shown as data
  note          text        CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 200),
  reserved_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  reserved_by   text        NOT NULL CHECK (reserved_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  PRIMARY KEY (project_id, number),
  UNIQUE (project_id, migration_id)
);

-- A reservation nobody needs any more; its number is not given out again.
CREATE TABLE migrations.number_releases (
  project_id    text        NOT NULL,
  number        integer     NOT NULL,
  released_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_by   text        NOT NULL CHECK (released_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  PRIMARY KEY (project_id, number),
  FOREIGN KEY (project_id, number)
    REFERENCES migrations.number_reservations (project_id, number) ON DELETE RESTRICT
);

CREATE TRIGGER number_reservations_append_only
  BEFORE UPDATE OR DELETE ON migrations.number_reservations
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();

CREATE TRIGGER number_releases_append_only
  BEFORE UPDATE OR DELETE ON migrations.number_releases
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON migrations.number_reservations, migrations.number_releases TO exdb_serve, exdb_worker;
GRANT INSERT ON migrations.number_reservations, migrations.number_releases TO exdb_serve;
