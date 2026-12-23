import { createHash } from 'node:crypto'

/**
 * The offline restore runbook of a repository (C-35, ADR-0038 §6): a plain
 * POSIX shell script generated from the repository's current record. It
 * needs no ExponetDB process and holds no secret: every key, passphrase and
 * storage credential is read at run time from a file the operator supplies
 * from the offline material. The same record revision always gives the
 * same bytes, so the digest tells whether a filed copy is current.
 *
 * Every value written into the script comes from the registry record and
 * was validated by its Control Store CHECK constraints (host names, bucket,
 * prefix, stanza, repository index: no quote, space, `$` or backslash can
 * occur); the generator checks the same patterns again and refuses
 * anything else rather than escaping it.
 */

export interface RunbookRepository {
  readonly repositoryId: string
  readonly revision: number
  readonly clusterId: string
  readonly engine: 'pgbackrest' | 'pg_dump' | 'restic'
  readonly provider: string
  readonly endpointHost: string | null
  readonly region: string | null
  readonly bucket: string | null
  readonly prefix: string
  readonly stanza: string | null
  readonly repoIndex: number | null
  readonly cipher: 'aes-256-cbc' | 'restic' | 'none' | 'unknown'
  readonly pinnedEngineVersion: string | null
  readonly postgresMajor: number | null
}

export interface Runbook {
  readonly filename: string
  readonly script: string
  readonly digest: string
  readonly placeholders: readonly { readonly name: string; readonly meaning: string }[]
}

export class RunbookRefused extends Error {
  override readonly name = 'RunbookRefused'
}

const SAFE = {
  host: /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/,
  region: /^[a-z0-9][a-z0-9-]{0,31}$/,
  bucket: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
  prefix: /^([A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*$/,
  stanza: /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/,
  version: /^[0-9]{1,3}\.[0-9]{1,3}(\.[0-9]{1,3})?$/,
  id: /^bkr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  cluster: /^cls_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
}

function checked(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value) || value.includes('..')) {
    throw new RunbookRefused(`${what} is not safe to write into a shell script`)
  }
  return value
}

const HEADER = (r: RunbookRepository) => `#!/bin/sh
# ExponetDB offline restore runbook (C-35). Generated from the repository record;
# it contains no secret and needs no ExponetDB process.
#
#   repository  ${r.repositoryId} (revision ${r.revision})
#   cluster     ${r.clusterId}
#   engine      ${r.engine}${r.pinnedEngineVersion === null ? '' : ` ${r.pinnedEngineVersion} (pinned)`}
#
# Run it on a disposable or recovery host as the PostgreSQL OS user. It never
# restores into an existing, non-empty directory and starts the restored
# cluster on a localhost-only port. Read the whole script before running it.${
  r.engine === 'pgbackrest'
    ? ''
    : `
#
# Loading a dump runs functions stored in it as the superuser of the new cluster, so with the
# rights of the OS user of this script. Use a host and a user that hold nothing else.`
}
set -eu
umask 077

fail() { printf 'runbook: %s\\n' "$1" >&2; exit 1; }
`

const TARGET_CHECKS = `: "\${TARGET_DIR:?set TARGET_DIR (see the header)}"
: "\${PG_BIN:?set PG_BIN (see the header)}"
case "$TARGET_DIR" in /*) ;; *) fail "TARGET_DIR must be an absolute path" ;; esac
case "$TARGET_DIR" in *[!A-Za-z0-9_./-]*) fail "TARGET_DIR may hold only letters, digits and _ . / -" ;; esac
if [ -e "$TARGET_DIR" ] && [ -n "$(ls -A "$TARGET_DIR" 2>/dev/null)" ]; then
  fail "TARGET_DIR exists and is not empty: refusing to restore over it"
fi
PORT="\${PORT:-55432}"
case "$PORT" in *[!0-9]*|'') fail "PORT must be a number" ;; esac
RECOVERY_WAIT_SECONDS="\${RECOVERY_WAIT_SECONDS:-86400}"
case "$RECOVERY_WAIT_SECONDS" in *[!0-9]*|'') fail "RECOVERY_WAIT_SECONDS must be a number" ;; esac
[ -x "$PG_BIN/pg_ctl" ] || fail "PG_BIN does not contain pg_ctl"
[ -x "$PG_BIN/psql" ] || fail "PG_BIN does not contain psql"
# The restore's own configuration lives beside the cluster, never in a directory removed on
# exit: the restored server keeps reading it (pgBackRest's restore_command names it) until
# recovery has ended. Remove it only after the cluster was promoted and checked.
CONF_DIR="$TARGET_DIR.exponetdb"
if [ -e "$CONF_DIR" ] && [ -n "$(ls -A "$CONF_DIR" 2>/dev/null)" ]; then
  fail "$CONF_DIR exists and is not empty: refusing to reuse it"
fi
mkdir -p "$CONF_DIR"
chmod 700 "$CONF_DIR"
`

// The new history file names the timeline that was asked for, not the one the replay ended on;
// the checkpoint at the end of recovery names the latter, until the next checkpoint. So only another
// timeline that was really read is a reason to stop; not knowing is said and stops nothing.
const WHICH_HISTORY = `ENDED_ON="$("$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres -Atc 'SELECT prev_timeline_id FROM pg_control_checkpoint() WHERE prev_timeline_id <> timeline_id' || :)"
if [ -z "$ENDED_ON" ]; then
  printf 'the timeline the replay ended on could not be read: compare the position above\\n'
else
  printf 'the replay ended on timeline %s\\n' "$ENDED_ON"
fi
if [ "$RESTORE_TYPE" = default ] && [ -n "$ENDED_ON" ] && [ "$ENDED_ON" != "$TIMELINE" ]; then
  # It looks like a restore and is another history: it never keeps running.
  if "$PG_BIN/pg_ctl" -D "$TARGET_DIR" -m fast -w stop >/dev/null 2>&1; then
    STOPPED="The cluster was stopped"
  else
    STOPPED="The cluster could not be stopped, see $CONF_DIR/restore.log: never use it"
  fi
  fail "the replay ended on timeline $ENDED_ON and never reached timeline $TIMELINE: the archive lacks WAL before the change. $STOPPED; $TARGET_DIR holds the history only up to the position above. Restore from a later backup into another directory"
fi

cat <<NEXT
The cluster runs and its recovery has ended. Compare the replayed position above with the
newest archived WAL the engine listed at the start: a replay that stops well before it lost data.
`

/** Shell functions for every database of the restored cluster, with PG_BIN, PGHOST and PGPORT set. */
const DATABASES = `# By number: a database name may hold anything, also a line break or a connection string.
database_numbers() {
  "$PG_BIN/psql" -X -d postgres -Atc 'SELECT oid FROM pg_database WHERE datallowconn AND datconnlimit <> -2 ORDER BY oid'
}
# template0 never accepts connections; every other one that does not is worth a word.
closed_numbers() {
  "$PG_BIN/psql" -X -d postgres -Atc "SELECT oid FROM pg_database WHERE NOT (datallowconn AND datconnlimit <> -2) AND datname <> 'template0' ORDER BY oid"
}
use_database() {
  NAME="$("$PG_BIN/psql" -X -d postgres -Atc "SELECT datname::text || '.' FROM pg_database WHERE oid = $1")" || return 1
  NAME="\${NAME%.}"
  SHOWN="$(printf '%s' "$NAME" | tr '[:cntrl:]' '?')"
}
# Names the databases with an event trigger that session_replication_role=replica does not stop;
# fails when there is one, or when a database cannot be looked at.
name_event_triggers() {
  numbers="$(database_numbers)" || { printf 'runbook: warning: the databases cannot be listed\\n' >&2; return 1; }
  found=0
  for number in $numbers; do
    use_database "$number" || { printf 'runbook: warning: database number %s cannot be looked at\\n' "$number" >&2; found=1; continue; }
    count="$(PGDATABASE="$NAME" "$PG_BIN/psql" -X -Atc "SELECT count(*) FROM pg_event_trigger WHERE evtenabled IN ('A', 'R')")" || count='an unknown number of'
    [ "$count" != 0 ] || continue
    found=1
    printf 'runbook: warning: database %s has %s event trigger(s) that these settings do not stop\\n' "$SHOWN" "$count" >&2
  done
  return "$found"
}
`

/**
 * pg_amcheck calls the functions of an amcheck that is installed already by the name of its
 * schema. Where others can write to that schema, they can add a function that is taken instead,
 * so the extension moves to pg_catalog first.
 */
const CHECK_INDEXES = `# Usage: check-indexes.sh <directory of the PostgreSQL programs> <socket directory> <port>
set -eu
PG_BIN="$1"; PGHOST="$2"; PGPORT="$3"
export PGHOST PGPORT
. "$(dirname "$0")/databases.sh"
if [ "$MAJOR" -lt 17 ] && ! name_event_triggers; then
  printf 'runbook: nothing was checked: disable those event triggers first\\n' >&2
  exit 1
fi
numbers="$(database_numbers)"
closed="$(closed_numbers)"
for number in $numbers; do
  use_database "$number"
  changed="$(PGDATABASE="$NAME" "$PG_BIN/psql" -X -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT count(*) FROM pg_extension e
  LEFT JOIN pg_depend d ON d.refclassid = 'pg_extension'::regclass AND d.refobjid = e.oid
       AND d.deptype = 'e' AND d.classid = 'pg_proc'::regclass
  LEFT JOIN pg_proc p ON p.oid = d.objid
  LEFT JOIN pg_language l ON l.oid = p.prolang
 WHERE e.extname = 'amcheck'
   AND (NOT (SELECT rolsuper FROM pg_roles WHERE oid = e.extowner) OR p.oid IS NULL
        OR NOT (SELECT rolsuper FROM pg_roles WHERE oid = p.proowner)
        OR l.lanname <> 'c' OR p.probin IS DISTINCT FROM '$libdir/amcheck')
SQL
)"
  if [ "$changed" != 0 ]; then
    printf 'runbook: nothing was checked: the extension amcheck of database %s belongs to a role without superuser rights or was changed. Drop it there first (DROP EXTENSION amcheck)\\n' "$SHOWN" >&2
    exit 1
  fi
done
for number in $numbers; do
  use_database "$number"
  PGDATABASE="$NAME" "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -At >/dev/null <<'SQL'
SELECT 'ALTER EXTENSION amcheck SET SCHEMA pg_catalog'
  FROM pg_extension WHERE extname = 'amcheck' AND extnamespace <> 'pg_catalog'::regnamespace
\\gexec
SELECT 'ALTER EXTENSION amcheck UPDATE' FROM pg_extension WHERE extname = 'amcheck'
\\gexec
SQL
done
"$PG_BIN/pg_amcheck" --all --install-missing
printf 'runbook: pg_amcheck found nothing wrong in the tables and B-tree indexes of the databases it can reach\\n'
for number in $closed; do
  use_database "$number"
  printf 'runbook: not checked, because it accepts no connections: database %s\\n' "$SHOWN"
done
`

const START_AND_CHECK = `
# Start the restored cluster with a configuration of its own: localhost only, its own socket,
# client authentication by the OS user only, no archiving. A restored data directory may hold
# no postgresql.conf at all (Debian keeps it in /etc/postgresql). The fixed -c settings below
# override what the restored postgresql.auto.conf says (it is read after the configuration file,
# so only the command line wins over it): no preloaded library and no logical
# replication worker runs restored code, so a restored subscription never connects to its
# publisher and never moves its replication slot. From PostgreSQL 17 on no event trigger runs
# either, until you start the cluster with a configuration of your own. No timed checkpoint
# either: the next one overwrites which timeline the replay ended on.
mkdir -p "$CONF_DIR/socket"
printf 'local all all peer\\n' > "$CONF_DIR/pg_hba.conf"
: > "$CONF_DIR/pg_ident.conf"
cat > "$CONF_DIR/postgresql.conf" <<CONF
port = $PORT
listen_addresses = 'localhost'
unix_socket_directories = '$CONF_DIR/socket'
hba_file = '$CONF_DIR/pg_hba.conf'
ident_file = '$CONF_DIR/pg_ident.conf'
archive_mode = off
CONF
# What the owner of a restored database stored can run with the rights of whoever connects: the
# settings of the database choose which operators a query uses, and an event trigger runs its
# function as the user of the session. So every session of this script brings its own settings.
MAJOR="$(cat "$TARGET_DIR/PG_VERSION")"
case "$MAJOR" in ''|*[!0-9]*) fail "the PostgreSQL version of $TARGET_DIR cannot be read" ;; esac
FROM_17=''
if [ "$MAJOR" -ge 17 ]; then FROM_17=' -c event_triggers=off -c transaction_timeout=0'; fi
PGOPTIONS="-c search_path=pg_catalog -c role=none -c session_preload_libraries= -c local_preload_libraries= -c statement_timeout=0 -c lock_timeout=0 -c idle_session_timeout=0 -c idle_in_transaction_session_timeout=0$FROM_17"
export PGOPTIONS
"$PG_BIN/pg_ctl" -D "$TARGET_DIR" -l "$CONF_DIR/restore.log" -w -t "$RECOVERY_WAIT_SECONDS" \\
  -o "-c config_file=$CONF_DIR/postgresql.conf -c port=$PORT -c listen_addresses=localhost -c unix_socket_directories=$CONF_DIR/socket -c hba_file=$CONF_DIR/pg_hba.conf -c ident_file=$CONF_DIR/pg_ident.conf -c archive_mode=off -c hot_standby=off -c checkpoint_timeout=86400 -c shared_preload_libraries= -c session_preload_libraries= -c local_preload_libraries= -c max_logical_replication_workers=0 -c max_wal_senders=0$FROM_17" start

# Without hot standby the server accepts no connection before recovery has ended (and PostgreSQL
# does not compare these settings with the source's). Wait until it is promoted, so nothing this
# script set up is gone while it still needs it.
waited=0
until [ "$("$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ]; do
  waited=$((waited + 1))
  [ "$waited" -le "$RECOVERY_WAIT_SECONDS" ] || fail "recovery has not ended after $RECOVERY_WAIT_SECONDS seconds; the cluster still runs, see $CONF_DIR/restore.log"
  sleep 1
done
"$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres -Atc "SELECT 'recovery ended; replayed to ' || coalesce(pg_last_wal_replay_lsn()::text, 'no WAL')"

# For the commands that change something. PostgreSQL 16 cannot turn event triggers off for a
# session: those of the usual kind stay quiet with session_replication_role=replica, one that is
# enabled ALWAYS or for a replica does not and is named here.
CHANGING="$PGOPTIONS -c session_replication_role=replica -c default_transaction_read_only=off"
cat > "$CONF_DIR/databases.sh" <<'DATABASES'
${DATABASES}DATABASES
printf 'MAJOR=%s\\nPGOPTIONS="%s"\\nexport PGOPTIONS\\n' "$MAJOR" "$CHANGING" >> "$CONF_DIR/databases.sh"
cat > "$CONF_DIR/check-indexes.sh" <<'CHECK'
${CHECK_INDEXES}CHECK
warn_event_triggers() {
  [ "$MAJOR" -lt 17 ] || return 0
  ( PGHOST="$CONF_DIR/socket"; PGPORT="$PORT"; export PGHOST PGPORT; . "$CONF_DIR/databases.sh"; name_event_triggers ) ||
    printf 'runbook: warning: with these event triggers enabled, their functions run with your rights in every command that changes something\\n' >&2
}

warn_event_triggers
cat <<NEXT
The cluster runs.
Code stored in the restored databases can run with your rights. Until you trust what you restored,
connect only with the settings given here. They do not stop everything: a SELECT still runs the
functions behind a view or an index of the table it reads.
Check it before you trust it (restore.md §3):
  1. index integrity (installs the extension amcheck in every database, templates too, or moves it
                       to pg_catalog):
                       sh "$CONF_DIR/check-indexes.sh" "$PG_BIN" "$CONF_DIR/socket" "$PORT"
  2. data:             the rows of the tables you know, and your application's own checks. This counts
                       without calling functions of the table and refuses a view; of a partitioned
                       table, or one that others inherit from, name each:
                       PGOPTIONS="$PGOPTIONS -c default_transaction_read_only=on" "$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d <database> -c '\\copy <schema>.<table> TO /dev/null'
  3. subscriptions:    the restored catalog keeps its subscriptions; disable or drop them before the
                       cluster serves anything:
                       PGOPTIONS="$CHANGING" "$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d <database> -c 'ALTER SUBSCRIPTION <name> DISABLE'
  4. PostgreSQL 16:    where a database was named above, list its event triggers with \\dy, and before
                       steps 1 and 3 run ALTER EVENT TRIGGER <name> DISABLE there. Before the cluster
                       serves anything, give each its state back (ENABLE ALWAYS or ENABLE REPLICA):
                       PGOPTIONS="$CHANGING" "$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d <database>
To look (read only; write table names with their schema):
  PGOPTIONS="$PGOPTIONS -c default_transaction_read_only=on" "$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres
Record the result afterwards in ExponetDB (POST /clusters/{id}/drills/offline): it is an attestation.
Stop it with: "$PG_BIN/pg_ctl" -D "$TARGET_DIR" stop
Remove $CONF_DIR only after the cluster is stopped or reconfigured.
NEXT
`

function pgbackrest(r: RunbookRepository): {
  script: string
  placeholders: Runbook['placeholders']
} {
  const stanza = checked(r.stanza ?? '', SAFE.stanza, 'stanza')
  const repo = r.repoIndex
  if (repo === null || !Number.isInteger(repo) || repo < 1 || repo > 4) {
    throw new RunbookRefused('repository index is not 1 to 4')
  }
  const placeholders: { name: string; meaning: string }[] = [
    {
      name: 'TARGET_DIR',
      meaning: 'An absolute path of a new, empty directory for the restored cluster.',
    },
    { name: 'PG_BIN', meaning: 'The bin directory of the PostgreSQL major that wrote the backup.' },
    {
      name: 'PORT',
      meaning: 'Optional: the localhost port of the restored cluster (default 55432).',
    },
    {
      name: 'RESTORE_TYPE',
      meaning: 'Optional: default (to the end of the archive), time, lsn or immediate.',
    },
    {
      name: 'RESTORE_TARGET',
      meaning: 'With time or lsn: the target ("2026-10-26 09:30:00+00" or an LSN).',
    },
    {
      name: 'BACKUP_SET',
      meaning:
        'Optional: a backup label to restore instead of the newest. Required with time or lsn when the backups are of several timelines or database versions.',
    },
    {
      name: 'TIMELINE',
      meaning:
        "Only for a backup older than a change of timeline (a promotion, a switch to a restored copy): the history to restore, from the backup's own timeline (before the change) to the highest in the archive.",
    },
  ]
  let lines = `${TARGET_CHECKS}`
  lines += `
command -v pgbackrest >/dev/null 2>&1 || fail "pgbackrest is not installed"
`
  if (r.pinnedEngineVersion !== null) {
    const v = checked(r.pinnedEngineVersion, SAFE.version, 'engine version')
    lines += `pgbackrest version | grep -q 'pgBackRest ${v}' || printf 'runbook: warning: the installed pgBackRest is not the pinned %s\\n' '${v}' >&2
`
  }
  lines += `CONF="$CONF_DIR/pgbackrest.conf"
# Until the restore begins, whatever stops the script leaves nothing behind: answer and run it again.
trap 'rm -f "$CONF"; rmdir "$CONF_DIR" 2>/dev/null || :' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
{
  printf '[global]\\n'
`
  if (r.provider === 'posix') {
    const path = checked(
      `/${r.prefix}`.replace(/\/+$/, '') || '/',
      /^\/([A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*$/,
      'path',
    )
    lines += `  printf 'repo${repo}-path=%s\\n' '${path}'
`
  } else {
    const host = checked(r.endpointHost ?? '', SAFE.host, 'endpoint host')
    const bucket = checked(r.bucket ?? '', SAFE.bucket, 'bucket')
    const region = r.region === null ? 'auto' : checked(r.region, SAFE.region, 'region')
    const path = `/${checked(r.prefix, SAFE.prefix, 'prefix')}`.replace(/\/+$/, '') || '/'
    placeholders.push(
      {
        name: 'S3_KEY_FILE',
        meaning: 'A file holding the storage access key id (offline material).',
      },
      {
        name: 'S3_SECRET_FILE',
        meaning: 'A file holding the storage secret key (offline material).',
      },
      {
        name: 'S3_URI_STYLE',
        meaning: 'Optional: host (default) or path, as the provider requires.',
      },
    )
    lines += `  printf 'repo${repo}-type=s3\\n'
  printf 'repo${repo}-s3-endpoint=%s\\n' '${host}'
  printf 'repo${repo}-s3-bucket=%s\\n' '${bucket}'
  printf 'repo${repo}-s3-region=%s\\n' '${region}'
  printf 'repo${repo}-s3-uri-style=%s\\n' "\${S3_URI_STYLE:-host}"
  printf 'repo${repo}-path=%s\\n' '${path}'
`
  }
  if (r.cipher === 'aes-256-cbc' || r.cipher === 'unknown') {
    placeholders.push({
      name: 'CIPHER_PASS_FILE',
      meaning:
        'A file holding the repository cipher passphrase (offline material; required when the repository is encrypted).',
    })
    lines += `  printf 'repo${repo}-cipher-type=aes-256-cbc\\n'
`
  }
  lines += `  printf '[${stanza}]\\npg1-path=%s\\n' "$TARGET_DIR"
} > "$CONF"
`
  if (r.provider !== 'posix') {
    lines += `: "\${S3_KEY_FILE:?set S3_KEY_FILE (see the header)}"
: "\${S3_SECRET_FILE:?set S3_SECRET_FILE (see the header)}"
PGBACKREST_REPO${repo}_S3_KEY="$(cat "$S3_KEY_FILE")"; export PGBACKREST_REPO${repo}_S3_KEY
PGBACKREST_REPO${repo}_S3_KEY_SECRET="$(cat "$S3_SECRET_FILE")"; export PGBACKREST_REPO${repo}_S3_KEY_SECRET
`
  }
  if (r.cipher === 'aes-256-cbc' || r.cipher === 'unknown') {
    lines += `: "\${CIPHER_PASS_FILE:?set CIPHER_PASS_FILE (see the header)}"
PGBACKREST_REPO${repo}_CIPHER_PASS="$(cat "$CIPHER_PASS_FILE")"; export PGBACKREST_REPO${repo}_CIPHER_PASS
`
  }
  lines += `
pgbackrest --config="$CONF" --stanza=${stanza} --repo=${repo} info
RESTORE_TYPE="\${RESTORE_TYPE:-default}"
case "$RESTORE_TYPE" in
  default|immediate) ;;
  time|lsn) : "\${RESTORE_TARGET:?set RESTORE_TARGET (see the header)}" ;;
  *) fail "RESTORE_TYPE must be default, time, lsn or immediate" ;;
esac
case "\${TIMELINE:-}" in *[!0-9]*|0*|??????????*) fail "TIMELINE must be a number" ;; esac

# Which history: every promotion, also of a restored copy, starts a new timeline. A backup older
# than such a change can bring back rows that were given up, or miss the newer ones, and neither
# pgBackRest nor PostgreSQL reports an error. So it is compared here, and a person decides.
JSON="$(pgbackrest --config="$CONF" --stanza=${stanza} --repo=${repo} --output=json info)"
# One line per backup, the oldest first: label, timeline (hexadecimal), database id.
SETS="$(printf '%s\\n' "$JSON" | tr ',{}[]' '\\n\\n\\n\\n\\n' | awk -F'"' '
  $2 == "start" && length($4) == 24 { tl = substr($4, 1, 8) }
  $2 == "id" && $4 == "" { db = substr($3, 2) }
  $2 == "label" { print $4, (tl == "" ? "unknown" : tl), db; tl = "" }')"
[ -n "$SETS" ] || fail "the repository lists no backup"
if [ "\${BACKUP_SET:-latest}" = latest ]; then BACKUP_SET=''; fi
if [ -n "$BACKUP_SET" ]; then
  CHOSEN="$(printf '%s\\n' "$SETS" | awk -v l="$BACKUP_SET" '$1 == l')"
  [ -n "$CHOSEN" ] || fail "the repository lists no backup named by BACKUP_SET"
else
  CHOSEN="$(printf '%s\\n' "$SETS" | tail -n 1)"
fi
CHECK_BRANCH=no
if [ "$RESTORE_TYPE" = immediate ]; then
  [ -z "\${TIMELINE:-}" ] || fail "TIMELINE does not go with RESTORE_TYPE=immediate: it stops at the end of the backup"
else
  DB_ID="\${CHOSEN##* }"
  SET_TL="\${CHOSEN#* }"; SET_TL="\${SET_TL%% *}"
  ARCHIVE_ID="$(printf '%s\\n' "$JSON" | tr ',{}[]' '\\n\\n\\n\\n\\n' | awk -F'"' -v e="-$DB_ID" '
    $2 == "id" && length($4) > length(e) && substr($4, length($4) - length(e) + 1) == e { print $4; exit }')"
  { [ "$SET_TL" != unknown ] && [ -n "$ARCHIVE_ID" ]; } || fail "the timeline of the backup cannot be read; RESTORE_TYPE=immediate restores the backup alone"
  NAMES="$(pgbackrest --config="$CONF" --stanza=${stanza} --repo=${repo} repo-ls "archive/${stanza}/$ARCHIVE_ID")"
  TOP_TL="$( { printf '%s\\n' "$SETS" | awk -v d="$DB_ID" '$3 == d && $2 != "unknown" { print $2 }'
    printf '%s\\n' "$NAMES" | awk '/^[0-9A-F]+$/ && length($0) == 16 || /^[0-9A-F]+\\.history$/ && length($0) == 16 { print substr($0, 1, 8) }'
  } | sort | tail -n 1)"
  SET_NO=$((0x$SET_TL)); TOP_NO=$((0x$TOP_TL))
  list_sets() {
    printf 'runbook: backups (label, timeline in hexadecimal, database id):\\n' >&2
    printf '%s\\n' "$SETS" | sed 's/^/  /' >&2
  }
  if [ "$RESTORE_TYPE" != default ] && [ -z "$BACKUP_SET" ] && [ "$(printf '%s\\n' "$SETS" | awk '{ print $2, $3 }' | sort -u | wc -l)" -gt 1 ]; then
    list_sets
    fail "the backups are of several timelines or database versions: name the one to start from with BACKUP_SET, the last one before the point you want"
  fi
  if [ -z "\${TIMELINE:-}" ] && [ "$SET_NO" -lt "$TOP_NO" ]; then
    list_sets
    printf '%s\\n' \\
      "runbook: the backup is of timeline $SET_NO, and the archive also holds timeline $TOP_NO, which began after it." \\
      "  A server was promoted, or somebody switched to a restored copy: use a backup of the timeline the" \\
      "    server went on with (BACKUP_SET). Without one, or for a point before that backup, set" \\
      "    TIMELINE=$TOP_NO (or one between); the script then checks that the archive holds the change." \\
      "  You want what was there before the change, or the server never left timeline $SET_NO and somebody" \\
      "    only opened a copy that archived too: set TIMELINE=$SET_NO." >&2
    fail "say which history you mean with TIMELINE or BACKUP_SET, then run it again"
  fi
  TIMELINE="\${TIMELINE:-$SET_NO}"
  if [ "$TIMELINE" -lt "$SET_NO" ] || [ "$TIMELINE" -gt "$TOP_NO" ]; then
    fail "TIMELINE must be from $SET_NO, the timeline of the backup, to $TOP_NO, the highest in the archive"
  fi
  # What can be known before hours of restoring.
  if [ "$TIMELINE" -gt "$SET_NO" ]; then
    CHECK_BRANCH=yes
    WANT_TL="$(printf '%08X' "$TIMELINE")"
    OWN="or TIMELINE=$SET_NO for the end of the history before the change"
    [ -x "$PG_BIN/pg_controldata" ] || fail "PG_BIN does not contain pg_controldata"
    printf '%s\\n' "$NAMES" | grep -qxF "$WANT_TL.history" || fail "the archive has no history file of timeline $TIMELINE, so it cannot be reached from this backup. Use a backup of timeline $TIMELINE, $OWN"
  fi
fi
trap - EXIT HUP INT TERM
mkdir -p "$TARGET_DIR"
set -- --config="$CONF" --stanza=${stanza} --repo=${repo} --pg1-path="$TARGET_DIR"
case "$RESTORE_TYPE" in
  immediate) set -- "$@" --type=immediate --target-action=promote ;;
  time|lsn) set -- "$@" --type="$RESTORE_TYPE" --target="$RESTORE_TARGET" --target-action=promote --target-timeline="$TIMELINE" ;;
  *) set -- "$@" --type=default --target-timeline="$TIMELINE" ;;
esac
if [ -n "$BACKUP_SET" ]; then set -- "$@" --set="$BACKUP_SET"; fi
pgbackrest "$@" restore

# Following a newer timeline: PostgreSQL branches off only where the archive holds the segment of the
# change on the new timeline. Without it, it goes on with the old history and says nothing.
wal() { pgbackrest --config="$CONF" --stanza=${stanza} --repo=${repo} --pg1-path="$TARGET_DIR" archive-get "$1" "$CONF_DIR/branch" >/dev/null; }
if [ "$CHECK_BRANCH" = yes ]; then
  END="Nothing was started. With a new TARGET_DIR, use a backup of timeline $TIMELINE, $OWN"
  SEGMENT_BYTES="$(LC_ALL=C "$PG_BIN/pg_controldata" "$TARGET_DIR" | sed -n 's/^Bytes per WAL segment: *//p')"
  case "$SEGMENT_BYTES" in ''|*[!0-9]*) fail "the WAL segment size cannot be read. $END" ;; esac
  wal "$WANT_TL.history" || fail "the history file of timeline $TIMELINE cannot be read. $END"
  mv "$CONF_DIR/branch" "$CONF_DIR/history"
  # Each line names a timeline and where it was left; the next line, or the wanted one, goes on
  # there. Of several changes in one segment only the last timeline archives it whole, and
  # PostgreSQL reads that one, so a later step replaces an earlier one of the same segment.
  STEPS=''; LEFT=''; FOUND=no; HELD=''; HELD_SEGMENT=''
  step() {
    SEGMENT="$(printf '%08X%08X' "$((0x\${2%/*}))" "$((0x\${2#*/} / SEGMENT_BYTES))")"
    if [ -n "$HELD" ] && [ "$SEGMENT" != "$HELD_SEGMENT" ]; then STEPS="$STEPS $HELD"; fi
    HELD_SEGMENT="$SEGMENT"; HELD="$(printf '%08X' "$1")$SEGMENT"
  }
  while read -r PARENT LSN REST || [ -n "$PARENT" ]; do
    case "$PARENT" in ''|*[!0-9]*) continue ;; esac
    if [ -n "$LEFT" ]; then step "$PARENT" "$LEFT"; fi
    if [ "$PARENT" -eq "$SET_NO" ]; then FOUND=yes; fi
    if [ "$FOUND" = yes ]; then LEFT="$LSN"; fi
  done < "$CONF_DIR/history"
  [ -n "$LEFT" ] || fail "timeline $TIMELINE does not come from timeline $SET_NO. $END"
  step "$TIMELINE" "$LEFT"
  for NAME in $STEPS "$HELD"; do
    wal "$NAME" || fail "the archive lacks $NAME, the WAL of the change to another timeline: the restore would go on with the old history without an error. $END"
    rm -f "$CONF_DIR/branch"
  done
fi
`
  lines += START_AND_CHECK.replace('cat <<NEXT\nThe cluster runs.\n', () => WHICH_HISTORY)
  return { script: lines, placeholders }
}

function restic(r: RunbookRepository): { script: string; placeholders: Runbook['placeholders'] } {
  const placeholders: { name: string; meaning: string }[] = [
    {
      name: 'TARGET_DIR',
      meaning: 'An absolute path of a new, empty directory for the restored cluster.',
    },
    {
      name: 'PG_BIN',
      meaning:
        'The bin directory of the PostgreSQL major to restore into (pg_ctl, initdb, pg_restore, psql).',
    },
    { name: 'PORT', meaning: 'Optional: the localhost port of the new cluster (default 55432).' },
    {
      name: 'RESTIC_PASSWORD_FILE',
      meaning: 'A file holding the restic repository password (offline material).',
    },
    {
      name: 'SNAPSHOT',
      meaning: 'Optional: the restic snapshot id; default the newest snapshot tagged exponetdb.',
    },
    {
      name: 'GLOBALS_FILE',
      meaning:
        "Optional: the roles to create (pg_dumpall --globals-only) when the snapshot holds no globals*.sql; the dumps' grants need them.",
    },
  ]
  let repository: string
  if (r.provider === 'posix') {
    repository = `/${checked(r.prefix, SAFE.prefix, 'prefix')}`.replace(/\/+$/, '') || '/'
  } else {
    const host = checked(r.endpointHost ?? '', SAFE.host, 'endpoint host')
    const bucket = checked(r.bucket ?? '', SAFE.bucket, 'bucket')
    const prefix = checked(r.prefix, SAFE.prefix, 'prefix').replace(/\/+$/, '')
    repository = `s3:https://${host}/${bucket}${prefix === '' ? '' : `/${prefix}`}`
    placeholders.push(
      {
        name: 'AWS_ACCESS_KEY_ID_FILE',
        meaning: 'A file holding the storage access key id (offline material).',
      },
      {
        name: 'AWS_SECRET_ACCESS_KEY_FILE',
        meaning: 'A file holding the storage secret key (offline material).',
      },
    )
  }
  let lines = TARGET_CHECKS
  lines += `
command -v restic >/dev/null 2>&1 || fail "restic is not installed"
: "\${RESTIC_PASSWORD_FILE:?set RESTIC_PASSWORD_FILE (see the header)}"
export RESTIC_PASSWORD_FILE
RESTIC_REPOSITORY='${repository}'; export RESTIC_REPOSITORY
`
  if (r.provider !== 'posix') {
    lines += `: "\${AWS_ACCESS_KEY_ID_FILE:?set AWS_ACCESS_KEY_ID_FILE (see the header)}"
: "\${AWS_SECRET_ACCESS_KEY_FILE:?set AWS_SECRET_ACCESS_KEY_FILE (see the header)}"
AWS_ACCESS_KEY_ID="$(cat "$AWS_ACCESS_KEY_ID_FILE")"; export AWS_ACCESS_KEY_ID
AWS_SECRET_ACCESS_KEY="$(cat "$AWS_SECRET_ACCESS_KEY_FILE")"; export AWS_SECRET_ACCESS_KEY
`
  }
  lines += `WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
restic snapshots --tag exponetdb
restic restore "\${SNAPSHOT:-latest}" --tag exponetdb --target "$WORK/dump"
ls "$WORK/dump" >/dev/null

# The dumps own and grant to roles only the globals file creates (VC-059): without it every
# restore stops at the first GRANT, so the script stops here, before any cluster is created.
if [ -n "\${GLOBALS_FILE:-}" ]; then
  [ -f "$GLOBALS_FILE" ] || fail "GLOBALS_FILE is not a file: $GLOBALS_FILE"
  globals="$GLOBALS_FILE"
else
  set -- $(find "$WORK/dump" -name 'globals*.sql' -type f)
  [ "$#" -le 1 ] || fail "the snapshot holds more than one globals file: name the one to apply with GLOBALS_FILE"
  [ "$#" -eq 1 ] || fail "the snapshot holds no globals file (globals*.sql of pg_dumpall --globals-only): its roles cannot be created. Dump them from the source (pg_dumpall --globals-only --no-role-passwords) or write the CREATE ROLE statements, and run again with GLOBALS_FILE=<that file>"
  globals="$1"
fi
if grep -q '^CREATE TABLESPACE' "$globals"; then
  fail "$globals creates tablespaces, whose directories this host does not have: remove those lines (the restore puts every table in the default tablespace) and run again with GLOBALS_FILE=<the edited file>"
fi
# psql runs the file as the cluster's superuser: a meta-command such as \\! would run on this host,
# also in the middle of a line. pg_dumpall writes only \\connect and \\restrict / \\unrestrict
# lines; any other backslash is refused (VC-059 review).
if grep -v -E '^\\\\(connect|restrict|unrestrict) ' "$globals" | grep -q '\\\\'; then
  fail "$globals holds a psql meta-command pg_dumpall does not write: read it, remove the line and run again with GLOBALS_FILE=<the edited file>"
fi
# Every dump is read before anything is created: a damaged one later must not leave a partial restore.
for dump in $(find "$WORK/dump" -name '*.dump' -type f); do
  "$PG_BIN/pg_restore" --list "$dump" >/dev/null || fail "unreadable dump: $dump; nothing was restored"
done

# A new, empty cluster for the logical dumps.
mkdir -p "$TARGET_DIR"
"$PG_BIN/initdb" -D "$TARGET_DIR" --auth=peer >/dev/null
`
  lines += START_AND_CHECK.replace(
    'warn_event_triggers\ncat <<NEXT',
    `# The roles first. A role that exists already (the OS user's own) is reported and skipped; a
# role that could not be created makes the restore below fail, which stops the cluster.
printf 'runbook: creating the roles of %s\\n' "$globals" >&2
"$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres -q -f "$globals" >"$CONF_DIR/globals.log" 2>&1 || true
grep 'ERROR' "$CONF_DIR/globals.log" >&2 || true
for dump in $(find "$WORK/dump" -name '*.dump' -type f); do
  name="$(basename "$dump" .dump)"
  "$PG_BIN/psql" -X -h "$CONF_DIR/socket" -p "$PORT" -d postgres -c "CREATE DATABASE \\"$name\\"" || true
  if ! "$PG_BIN/pg_restore" -h "$CONF_DIR/socket" -p "$PORT" -d "$name" --no-owner --exit-on-error "$dump"; then
    # A half-restored cluster never keeps running (VC-059): it would look like a restore.
    "$PG_BIN/pg_ctl" -D "$TARGET_DIR" -m fast -w stop >/dev/null 2>&1 || true
    fail "pg_restore failed for database $name (see above); the cluster was stopped: it holds a partial restore, never use it"
  fi
done
warn_event_triggers
cat <<NEXT
Every dump was restored, after the roles of $globals. The node dumps roles without passwords
(--no-role-passwords): set them before any client connects.`,
  )
  return { script: lines, placeholders }
}

/** Generates the runbook; deterministic for one record revision. */
export function generateRunbook(r: RunbookRepository): Runbook {
  checked(r.repositoryId, SAFE.id, 'repository id')
  checked(r.clusterId, SAFE.cluster, 'cluster id')
  if (!Number.isInteger(r.revision) || r.revision < 1) {
    throw new RunbookRefused('revision is not a positive integer')
  }
  const body =
    r.engine === 'pgbackrest'
      ? pgbackrest(r)
      : r.engine === 'restic' || r.engine === 'pg_dump'
        ? restic(r)
        : null
  if (body === null) {
    throw new RunbookRefused('no runbook for this engine')
  }
  const script = `${HEADER(r)}${body.script}`
  const digest = `sha256:${createHash('sha256').update(script, 'utf8').digest('hex')}`
  return {
    filename: `exponetdb-restore-${r.repositoryId.toLowerCase()}.sh`,
    script,
    digest,
    placeholders: body.placeholders,
  }
}
