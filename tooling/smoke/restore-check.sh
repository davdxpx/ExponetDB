#!/usr/bin/env bash
# Rehearses "the Control Store is gone" with the image
# (exponetdb-docs/12-operations/control-store-runbook.md §3a and §4): builds a
# store with the image (bootstrap, migrations, first owner, node PKI, a running
# worker), exports it with pg_dumpall, removes the server with its data, proves
# the export with deploy/check-control-store-dump.sh, and brings the store back
# on a new server from nothing but the export, the keyring and the passwords.
# Every damaged variant of the export and every wrong keyring must be refused
# with the reason. Needs Docker only. Usage: tooling/smoke/restore-check.sh <image>
set -euo pipefail
image="${1:?usage: restore-check.sh <image>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
check="$root/deploy/check-control-store-dump.sh"
pg_image="postgres:17.11@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f"
run_id="exdb-rehearsal-$$"
work="$(mktemp -d)"
chmod 0700 "$work"
cleanup() {
  docker rm -fv "$run_id-pg" "$run_id-new" "$run_id-worker" >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
bad() { echo "FAILED: $*" >&2; exit 1; }

bash "$root/tooling/ci/pull-images.sh" "$pg_image"
docker network create "$run_id" >/dev/null
start_postgres() { # <name> <superuser>
  docker run -d --pull=never --name "$run_id-$1" --network "$run_id" -e POSTGRES_USER="$2" -e POSTGRES_DB=postgres \
    -e POSTGRES_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')" "$pg_image" >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$run_id-$1" pg_isready -q -h 127.0.0.1 -U "$2" && return
    sleep 1
  done
  bad "PostgreSQL $1 did not start"
}
server=pg
url() { echo "postgres://$1:$(sed -n "s/^$1=//p" "$work/credentials")@$run_id-$server:5432/exponetdb_control"; }
program() { # <login> <arguments...>
  local login="$1"
  shift
  docker run --rm --network "$run_id" --user "$(id -u):$(id -g)" -v "$work:/work" \
    -e EXPONETDB_CONTROL_STORE_TLS=disable -e EXPONETDB_CONTROL_STORE_URL="$(url "$login")" \
    -e EXPONETDB_LOG_LEVEL=warn "${extra[@]}" "$image" "$@"
}
extra=()
keyring=(-e EXPONETDB_KEYRING_FILE=/work/keyring.json)

echo "== a store with an owner, secrets, audit events and a running worker"
start_postgres pg postgres
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$image" control-store bootstrap-sql \
  --credentials-file /work/credentials --output /work/bootstrap.sql
docker exec -i "$run_id-pg" psql -X -q -U postgres -v ON_ERROR_STOP=1 -d postgres < "$work/bootstrap.sql"
program exdb_migrate control-store migrate > "$work/migrate.json"
installation="$(sed -n 's/.*"installationId": "\(ins_[0-9A-Z]*\)".*/\1/p' "$work/migrate.json" | head -1)"
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$image" keyring generate --key-id k1 --output /work/keyring.json
extra=("${keyring[@]}")
program exdb_worker node-pki init --gateway-url https://nodes.example.test:8443 --server-name nodes.example.test \
  --root-key-out /work/root.key >/dev/null
extra=(-e EXPONETDB_PUBLIC_URL=http://localhost:18080)
program exdb_serve bootstrap owner --email owner@example.test >/dev/null
docker run -d --name "$run_id-worker" --network "$run_id" -e EXPONETDB_CONTROL_STORE_TLS=disable \
  -e EXPONETDB_CONTROL_STORE_URL="$(url exdb_worker)" -e EXPONETDB_INSTALLATION_ID="$installation" \
  -e EXPONETDB_KEYRING="$(cat "$work/keyring.json")" "$image" worker >/dev/null
status=starting
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$run_id-worker")"
  [ "$status" = healthy ] && break
  sleep 2
done
[ "$status" = healthy ] || { docker logs "$run_id-worker" >&2; bad "the worker is $status"; }

echo "== as after weeks of work: later partitions exist, the first ones expired, the platform has a role of its own"
docker exec -i "$run_id-pg" psql -X -q -U postgres -v ON_ERROR_STOP=1 -d exponetdb_control -o /dev/null <<'SQL'
SELECT audit.ensure_partitions(6), observation.ensure_sample_partitions(12), observation.ensure_statement_partitions(12);
DO $$
DECLARE
  history text := pg_get_functiondef('observation.ensure_history_partitions()'::regprocedure);
  part text;
BEGIN
  -- This function takes no number of days: it runs once with a later clock, which also reaches later months.
  EXECUTE replace(history, 'clock_timestamp()', 'clock_timestamp() + interval ''70 days''');
  PERFORM observation.ensure_history_partitions();
  EXECUTE history;
  -- Every partition the migrations created, not only today's: only later ones are left.
  -- A name ends with its day or its month; a month counts from its first day.
  FOR part IN SELECT c.oid::regclass::text FROM pg_class c
    WHERE c.relispartition AND c.relkind = 'r' AND c.relnamespace = 'observation'::regnamespace
      AND rpad(substring(c.relname FROM '[0-9]+$'), 8, '01') < to_char(now() AT TIME ZONE 'UTC' + interval '10 days', 'YYYYMMDD')
  LOOP
    EXECUTE 'DROP TABLE ' || part;
  END LOOP;
END $$;
CREATE ROLE monitoring LOGIN;
ALTER ROLE postgres SET statement_timeout = '1h';
SQL
bare="$(docker exec "$run_id-pg" psql -X -U postgres -d exponetdb_control -tAc \
  "SELECT p.oid::regclass FROM pg_class p WHERE p.relkind = 'p' AND p.relnamespace = 'observation'::regnamespace
      AND NOT EXISTS (SELECT FROM pg_inherits i WHERE i.inhparent = p.oid)")"
[ -z "$bare" ] || bad "no later partition is left of: $bare"

echo "== export it, then lose the server with its data"
docker exec "$run_id-pg" pg_dumpall -U postgres > "$work/dump.sql"
docker stop -t 30 "$run_id-worker" >/dev/null
docker rm -fv "$run_id-worker" "$run_id-pg" >/dev/null

# refuses <name> <finding> <dump> <keyring> [option value]: the check fails and names the finding.
refuses() {
  local name="$1" finding="$2" dump="$3" keys="$4"
  shift 4
  if "$check" --image "$image" --dump "$dump" --keyring "$keys" "$@" > "$work/$name.out" 2> "$work/$name.err"; then
    echo "$name: accepted" >> "$work/wrong"
  elif ! grep -qF -- "$finding" "$work/$name.err" "$work/$name.out"; then
    { echo "$name: refused without \"$finding\":"; cat "$work/$name.err" "$work/$name.out"; } >> "$work/wrong"
  else
    echo "$name: refused ($finding)"
  fi
}
# altered <name> <sed program>: a copy of the export with one change, which must have changed it.
altered() {
  sed -E "$2" "$work/dump.sql" > "$work/$1.sql"
  ! cmp -s "$work/dump.sql" "$work/$1.sql" || bad "the variant $1 is the export itself"
}
batch() { wait; [ ! -e "$work/wrong" ] || { cat "$work/wrong" >&2; exit 1; }; }

echo "== the export is proven, plain and compressed"
packed="$work/dump of 03:00,1.gz"
gzip -c "$work/dump.sql" > "$packed"
"$check" --image "$image" --dump "$packed" --sha256 "$(openssl dgst -sha256 -r < "$packed" | cut -d ' ' -f 1)" \
  --keyring "$work/keyring.json" > "$work/report.json" \
  || { cat "$work/report.json" >&2; bad "a good export was refused"; }
grep -q '"result": "passed"' "$work/report.json" || bad "no passed report"
grep -qE '"secretVersions": [1-9]' "$work/report.json" || bad "no secret was opened"
grep -qE '"auditEvents": [1-9]' "$work/report.json" || bad "no audit event was verified"
grep -q "\"installationId\": \"$installation\"" "$work/report.json" || bad "another installation"
if grep -qE 'SCRAM-SHA-256\$|"key":|postgres://' "$work/report.json"; then bad "the report carries secret material"; fi

echo "== cut-off, damaged and incomplete exports"
size="$(stat -c %s "$work/dump.sql")"
gz_size="$(stat -c %s "$packed")"
head -c $((size / 2)) "$work/dump.sql" > "$work/half.sql"
head -c $((size - 60)) "$work/dump.sql" > "$work/tail.sql"
head -c $((gz_size - 200)) "$packed" > "$work/half.sql.gz"
: > "$work/empty.sql"
refuses half dump_incomplete "$work/half.sql" "$work/keyring.json" &
refuses tail dump_incomplete "$work/tail.sql" "$work/keyring.json" &
refuses half-gzip dump_incomplete "$work/half.sql.gz" "$work/keyring.json" &
refuses checksum 'the file does not have this checksum' "$work/dump.sql" "$work/keyring.json" --sha256 "$(printf '0%.0s' {1..64})" &
refuses empty dump_incomplete "$work/empty.sql" "$work/keyring.json" &
batch

for wrong in '' abc; do
  status=0
  "$check" --image "$image" --dump "$work/dump.sql" --keyring "$work/keyring.json" --sha256 "$wrong" >/dev/null 2>&1 || status=$?
  [ "$status" = 2 ] || bad "the checksum \"$wrong\" ended with $status"
done

echo "== an old export"
"$root/tooling/smoke/move-days.sh" 3 < "$work/dump.sql" > "$work/old.sql"
! cmp -s "$work/dump.sql" "$work/old.sql" || bad "the variant old is the export itself"
refuses old dump_too_old "$work/old.sql" "$work/keyring.json" &

echo "== the wrong keyring"
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$image" keyring generate --key-id other --output /work/other.json
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$image" keyring generate --key-id k1 --output /work/same-name.json
refuses missing-key 'The keyring lacks the key "k1"' "$work/dump.sql" "$work/other.json" &
refuses wrong-key 'key_mismatched' "$work/dump.sql" "$work/same-name.json" &
batch

echo "== an export that lost something"
altered lost-grant '/^GRANT SELECT.* ON TABLE audit\.audit_chain_checkpoints TO exdb_worker;$/d'
altered lost-attribute 's/^(ALTER ROLE exdb_serve WITH .*)NOBYPASSRLS/\1BYPASSRLS/'
altered broken-row '/^COPY control\.maintenance_tasks /,/^\\\.$/s/^([a-z_.]+)\t[^\t]+/\1\tsecret-value-in-a-row/'
refuses broken-row 'ERROR:  22007' "$work/broken-row.sql" "$work/keyring.json" &
altered reach "s/^(-- PostgreSQL database cluster dump complete)$/GRANT pg_read_all_data TO monitoring;\n\1/"
refuses reach 'definition_differs' "$work/reach.sql" "$work/keyring.json" &
altered parameter "s/^(-- PostgreSQL database cluster dump complete)$/GRANT SET ON PARAMETER session_replication_role TO exdb_worker;\n\1/"
refuses parameter 'definition_differs' "$work/parameter.sql" "$work/keyring.json" &
altered server-setting "s/^(-- PostgreSQL database cluster dump complete)$/ALTER SYSTEM SET session_replication_role = 'replica';\n\1/"
refuses server-setting 'stored with ALTER SYSTEM' "$work/server-setting.sql" "$work/keyring.json" &
altered server-reset "s/^(-- PostgreSQL database cluster dump complete)$/ALTER SYSTEM SET session_replication_role = 'replica';\nSELECT pg_reload_conf();\nSELECT pg_sleep(1);\nALTER SYSTEM RESET ALL;\n\1/"
refuses server-reset 'stored with ALTER SYSTEM' "$work/server-reset.sql" "$work/keyring.json" &
altered login-setting "s/^(-- PostgreSQL database cluster dump complete)$/ALTER ROLE monitoring SET session_replication_role = 'replica';\n\1/"
refuses login-setting 'logs in with session_replication_role' "$work/login-setting.sql" "$work/keyring.json" &
batch
grep -qE '^psql:<stdin>:[0-9]+: ERROR' "$work/broken-row.err" || bad "the failing line is not named"
if grep -q secret-value "$work/broken-row.err" "$work/broken-row.out"; then bad "a value of the export was printed"; fi
altered lost-trigger '/^CREATE TRIGGER master_keys_append_only /d'
altered lost-event '/^COPY audit\.audit_events_y/,/^\\\.$/{/"control_store\.migrated"/d}'
altered lost-row 's/^(-- PostgreSQL database cluster dump complete)$/\\connect exponetdb_control\nDELETE FROM control.process_heartbeats;\n\1/'
refuses lost-grant definition_differs "$work/lost-grant.sql" "$work/keyring.json" &
refuses lost-attribute definition_differs "$work/lost-attribute.sql" "$work/keyring.json" &
batch
refuses lost-trigger definition_differs "$work/lost-trigger.sql" "$work/keyring.json" &
refuses lost-event audit_chain_broken "$work/lost-event.sql" "$work/keyring.json" &
altered lost-tail '/^COPY audit\.audit_events_y/,/^\\\.$/{/"control_store\.migrated"/!{/^[0-9]+\t/d}}'
refuses lost-tail audit_events_missing "$work/lost-tail.sql" "$work/keyring.json" &
refuses lost-row 'The table control.process_heartbeats has 0 rows, the export has 1.' "$work/lost-row.sql" "$work/keyring.json" &
batch

echo "== interrupted, more than once: nothing stays, the copy of the keyring least of all"
mkdir "$work/tmp"
TMPDIR="$work/tmp" setsid "$check" --image "$image" --dump "$work/dump.sql" --keyring "$work/keyring.json" >/dev/null 2>&1 &
check_pid=$!
for _ in $(seq 1 100); do
  [ -n "$(ls "$work/tmp"/*/check.env "$work/tmp"/*/postgres.env 2>/dev/null)" ] && break
  sleep 0.2
done
[ -n "$(ls "$work/tmp")" ] || bad "the check never started"
for _ in $(seq 1 20); do
  kill -TERM -- "-$check_pid" 2>/dev/null || break
  sleep 0.3
done
wait "$check_pid" 2>/dev/null || true
[ -z "$(ls -A "$work/tmp")" ] || bad "an interrupted check left files behind"
[ -z "$(docker ps -aq --filter label=exponetdb.restore-check)" ] || bad "a check left containers behind"
[ -z "$(docker network ls -q --filter label=exponetdb.restore-check)" ] || bad "a check left a network behind"

echo "== back from nothing: a new server, the export, the keyring and the passwords"
server=new
start_postgres new restore_admin_rehearsal
docker exec -i "$run_id-new" psql -X -q -U restore_admin_rehearsal -d postgres -v ON_ERROR_STOP=1 -o /dev/null < "$work/dump.sql"
docker exec "$run_id-new" psql -X -q -U restore_admin_rehearsal -d exponetdb_control -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public'
extra=()
program exdb_serve control-store status | grep -q '"status": "current"' || bad "the restored store is not current"
program exdb_serve audit verify | grep -q '"ok": true' || bad "the restored audit chain does not verify"
extra=("${keyring[@]}")
program exdb_worker keyring status > /dev/null || bad "the keyring does not fit"
docker run -d --name "$run_id-worker" --network "$run_id" -e EXPONETDB_CONTROL_STORE_TLS=disable \
  -e EXPONETDB_CONTROL_STORE_URL="$(url exdb_worker)" -e EXPONETDB_INSTALLATION_ID="$installation" \
  -e EXPONETDB_KEYRING="$(cat "$work/keyring.json")" "$image" worker >/dev/null
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$run_id-worker")"
  [ "$status" = healthy ] && break
  sleep 2
done
[ "$status" = healthy ] || { docker logs "$run_id-worker" >&2; bad "the worker is $status after the restore"; }
echo "rehearsal passed: the Control Store came back from its export"
