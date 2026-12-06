-- Maturation F-10: a pending bundle that will never be applied is discarded by a record; its
-- revisions stay (they are history and plans may name them). The record covers the revisions up
-- to `revision`; a newer revision of the same id is pending again.
CREATE TABLE migrations.bundle_discards (
  project_id    text        NOT NULL REFERENCES registry.projects (project_id) ON DELETE RESTRICT,
  migration_id  text        NOT NULL CHECK (migration_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  revision      integer     NOT NULL CHECK (revision >= 1),
  discarded_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  discarded_by  text        NOT NULL CHECK (discarded_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  -- a person's text: untrusted, shown as data
  reason        text        CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
  PRIMARY KEY (project_id, migration_id, revision)
);

CREATE TRIGGER bundle_discards_append_only BEFORE UPDATE OR DELETE ON migrations.bundle_discards
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON migrations.bundle_discards TO exdb_serve, exdb_worker;
GRANT INSERT ON migrations.bundle_discards TO exdb_serve;
