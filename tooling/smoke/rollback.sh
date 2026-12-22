#!/usr/bin/env bash
# Rehearsal of the way back after a Control Store migration (upgrades.md §1.2): the old image runs,
# its store is dumped, the new image migrates it and runs, the old image refuses to start, the dump
# is restored into a new PostgreSQL and the old image runs again. Every table is counted before the
# dump and after the restore. Everything runs on a private Docker network with generated secrets.
# Usage: tooling/smoke/rollback.sh <old image> <new image> [postgres image]
set -euo pipefail
old="${1:?usage: rollback.sh <old image> <new image> [postgres image]}"
new="${2:?usage: rollback.sh <old image> <new image> [postgres image]}"
pg_image="${3:-postgres:17.11@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f}"
run_id="exdb-rollback-$$"
work="$(mktemp -d)"
chmod 0700 "$work"
cleanup() {
  docker ps -aq --filter "label=$run_id" | xargs -r docker rm -fv >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() {
  echo "$*" >&2
  exit 1
}
docker network create "$run_id" >/dev/null

# The store the roles use now: `first`, later `restored`.
store=first
start_store() {
  docker run -d --name "$run_id-$1" --label "$run_id" --network "$run_id" -e POSTGRES_USER="$2" -e POSTGRES_DB=postgres \
    -e POSTGRES_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')" "$pg_image" >/dev/null
  for _ in $(seq 1 60); do
    # Over TCP: the server that initializes the data directory listens on the socket only.
    docker exec "$run_id-$1" pg_isready -h 127.0.0.1 -U "$2" >/dev/null 2>&1 && return
    sleep 1
  done
  fail "the PostgreSQL $1 did not start"
}
url() { echo "postgres://$1:$(sed -n "s/^$1=//p" "$work/credentials")@$run_id-$store:5432/exponetdb_control"; }
cli() {
  local image="$1" login="$2"
  shift 2
  local settings=(-e EXPONETDB_CONTROL_STORE_TLS=disable -e EXPONETDB_LOG_LEVEL=warn)
  # A command refuses settings it does not use.
  case "$1" in
    keyring) settings+=(-e EXPONETDB_KEYRING="$keyring") ;;
    bootstrap) settings+=(-e EXPONETDB_PUBLIC_URL=http://localhost:8080) ;;
  esac
  docker run --rm --network "$run_id" "${settings[@]}" -e EXPONETDB_CONTROL_STORE_URL="$(url "$login")" "$image" "$@"
}
start_role() {
  local address=()
  [ "$2" = serve ] && address=(-e EXPONETDB_PUBLIC_URL=http://localhost:8080)
  docker run -d --name "$run_id-$2" --label "$run_id" --network "$run_id" -e EXPONETDB_CONTROL_STORE_TLS=disable \
    -e EXPONETDB_CONTROL_STORE_URL="$(url "exdb_$2")" -e EXPONETDB_INSTALLATION_ID="$installation" \
    -e EXPONETDB_KEYRING="$keyring" "${address[@]}" "$1" "$2" >/dev/null
}
start_roles() {
  local image="$1" role status
  shift
  for role in "$@"; do start_role "$image" "$role"; done
  for role in "$@"; do
    status=starting
    for _ in $(seq 1 60); do
      status="$(docker inspect -f '{{.State.Health.Status}}' "$run_id-$role")"
      [ "$status" = healthy ] && break
      [ "$(docker inspect -f '{{.State.Running}}' "$run_id-$role")" = true ] || break
      sleep 2
    done
    [ "$status" = healthy ] || fail "$role of $image is $status: $(docker logs "$run_id-$role" 2>&1 | tail -5)"
  done
  echo "healthy: $*"
}
stop_roles() {
  local role
  for role in serve gateway worker; do
    docker stop -t 30 "$run_id-$role" >/dev/null
    docker rm "$run_id-$role" >/dev/null
  done
}
# Every table with its exact number of rows.
count_rows() {
  docker exec -i "$run_id-$1" psql -XAt -F ' ' -U "$2" -d exponetdb_control -v ON_ERROR_STOP=1 <<'SQL'
SELECT table_schema || '.' || table_name,
       (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
  FROM information_schema.tables
 WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1;
SQL
}
sum() { awk '{ rows += $2 } END { print NR " tables, " rows " rows" }' "$1"; }

echo "== the old release runs"
start_store first postgres
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$old" control-store bootstrap-sql \
  --credentials-file /work/credentials --output /work/bootstrap.sql >/dev/null
docker exec -i "$run_id-first" psql -q -U postgres -v ON_ERROR_STOP=1 -d postgres <"$work/bootstrap.sql"
cli "$old" exdb_migrate control-store migrate >"$work/migrate-old.json"
installation="$(sed -n 's/.*"installationId": "\(ins_[0-9A-Z]*\)".*/\1/p' "$work/migrate-old.json" | head -1)"
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" "$old" keyring generate --key-id rehearsal1 --output /work/keyring.json >/dev/null
keyring="$(cat "$work/keyring.json")"
start_roles "$old" worker serve gateway
cli "$old" exdb_serve bootstrap owner --email owner@example.test >/dev/null
sleep 20

echo "== stop the roles, dump, check the dump"
stop_roles
count_rows first postgres >"$work/before"
sum "$work/before"
docker exec "$run_id-first" pg_dumpall -U postgres | gzip >"$work/dump.sql.gz"
gzip -t "$work/dump.sql.gz"

echo "== the new release migrates and runs"
cli "$new" exdb_migrate control-store migrate >"$work/migrate-new.json"
grep -q '"status": "current"' "$work/migrate-new.json" || fail "the new release did not migrate"
start_roles "$new" worker serve gateway
sleep 20
count_rows first postgres >"$work/upgraded"
sum "$work/upgraded"
cmp -s "$work/before" "$work/upgraded" && fail "the new release wrote nothing: this rehearsal would prove nothing"

echo "== the old release refuses the migrated store"
stop_roles
start_role "$old" serve
code="$(timeout 60 docker wait "$run_id-serve")" || fail "the old release did not refuse the migrated store"
docker logs "$run_id-serve" 2>&1 | grep -q schema_newer || fail "the old release stopped with $code, but not for schema_newer"
docker rm "$run_id-serve" >/dev/null
echo "refused with schema_newer, exit code $code"

echo "== restore the dump into a new PostgreSQL"
admin="restore_admin_$(date -u +%Y%m%d_%H%M)"
start_store restored "$admin"
begin="$(date +%s)"
gunzip -c "$work/dump.sql.gz" | docker exec -i "$run_id-restored" psql -q -U "$admin" -d postgres -v ON_ERROR_STOP=1 >/dev/null
echo "restored in $(($(date +%s) - begin)) s"
count_rows restored "$admin" >"$work/after"
sum "$work/after"
diff "$work/before" "$work/after" || fail "the restored store differs from the one that was dumped"
echo "every table holds as many rows as before the migration"

echo "== the old release runs on the restored store"
store=restored
cli "$old" exdb_serve control-store status | grep -q '"status": "current"' || fail "the restored store is not current"
cli "$old" exdb_serve audit verify >/dev/null || fail "the audit chain of the restored store does not verify"
cli "$old" exdb_serve keyring status >/dev/null || fail "the keyring does not fit the restored store"
start_roles "$old" serve
start_roles "$old" worker gateway
docker exec -i "$run_id-restored" psql -q -U "$admin" -d postgres -c "ALTER ROLE $admin NOLOGIN" >/dev/null
stop_roles
echo "rehearsal passed: from $new back to $old"
