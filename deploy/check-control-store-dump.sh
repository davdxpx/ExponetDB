#!/usr/bin/env bash
# Proves that a complete export (pg_dumpall, plain or gzip) of the Control Store can be restored, on
# any machine with Docker and without a running ExponetDB
# (exponetdb-docs/12-operations/control-store-runbook.md §3a):
#
#   deploy/check-control-store-dump.sh --image <exponetdb image> --dump <file> --keyring <file> \
#     [--max-age-hours <n>] [--database <name>]
#
# It loads the export into a throwaway PostgreSQL, counts every table against the export, verifies
# the audit chain, opens every stored secret with the keyring, and compares all roles, grants and
# definitions with a second throwaway store built from the image's own migrations. Both servers sit
# on a network without a way out and are removed with their data at the end, also after a failure.
#
# The report goes to standard output as JSON, progress and findings to standard error. No row, no
# role verifier and no key material is printed. Exit codes: 0 proven, 1 not proven, 2 wrong use.
set -euo pipefail

postgres_image="postgres:17.11@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f"
image="" dump="" keyring="" max_age_hours=26 database=exponetdb_control

usage() {
  sed -n '6,7s/^# *//p' "$0" >&2
  exit 2
}
say() { echo "== $*" >&2; }
fail() {
  echo "not proven: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --image) image="$2" ;;
    --dump) dump="$2" ;;
    --keyring) keyring="$2" ;;
    --max-age-hours) max_age_hours="$2" ;;
    --database) database="$2" ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$image" ] && [ -f "$dump" ] && [ -f "$keyring" ] || usage
dump="$(realpath "$dump")"

run_id="exdb-restore-check-$$-$RANDOM"
label="exponetdb.restore-check=$run_id"
work="$(mktemp -d)"
chmod 0700 "$work"

cleanup() {
  local status=$?
  trap - EXIT
  docker ps -aq --filter "label=$label" | xargs -r docker rm -fv >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$work"
  if [ -n "$(docker ps -aq --filter "label=$label")" ] || docker network inspect "$run_id" >/dev/null 2>&1; then
    echo "could not remove everything: docker ps -a --filter label=$label" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A copy of its own with the mode the image insists on; it leaves with the work directory.
install -m 0600 "$keyring" "$work/keyring.json"
program=(docker run --rm --label "$label" --user "$(id -u):$(id -g)" -v "$work:/work")

say "reading the export"
"${program[@]}" --network none -v "$dump:/in/dump:ro" "$image" control-store inspect-dump \
  --input /in/dump --output /work/dump.json --database "$database" || fail "the export is not usable"

password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
printf 'POSTGRES_USER=exdb_restore_check\nPOSTGRES_DB=postgres\nPOSTGRES_PASSWORD=%s\n' "$password" > "$work/postgres.env"
docker network create --internal --label "$label" "$run_id" >/dev/null
for server in restored reference; do
  # Durability is worthless here: the data lives for minutes.
  docker run -d --name "$run_id-$server" --label "$label" --network "$run_id" --shm-size 256m \
    --env-file "$work/postgres.env" "$postgres_image" \
    -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_wal_size=4GB >/dev/null
done
for server in restored reference; do
  ready=""
  for _ in $(seq 1 90); do
    # Over TCP: the first server of the image's setup answers on its socket only.
    if docker exec "$run_id-$server" pg_isready -q -h 127.0.0.1 -U exdb_restore_check; then
      ready=1
      break
    fi
    sleep 1
  done
  [ -n "$ready" ] || fail "the throwaway PostgreSQL did not start"
done

say "restoring it into a throwaway PostgreSQL"
# Only the line number and the SQLSTATE of an error are shown: its text can carry stored values.
docker exec -i "$run_id-restored" bash -c \
  'set -o pipefail; gzip -dcf | psql -X -q -U exdb_restore_check -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -o /dev/null' \
  < "$dump" 2> "$work/load.log" || {
  grep -E '^psql:<stdin>:[0-9]+: (ERROR|FATAL): +[0-9A-Z]{5}$' "$work/load.log" >&2 || true
  fail "the export does not load"
}

say "checking the restored store"
url() { echo "postgres://exdb_restore_check:$password@$run_id-$1:5432/postgres"; }
printf 'EXPONETDB_RESTORED_STORE_URL=%s\nEXPONETDB_REFERENCE_STORE_URL=%s\nEXPONETDB_KEYRING_FILE=/work/keyring.json\n' \
  "$(url restored)" "$(url reference)" > "$work/check.env"
"${program[@]}" --network "$run_id" --env-file "$work/check.env" "$image" control-store check-restore \
  --dump-report /work/dump.json --max-age-hours "$max_age_hours" || fail "see the findings above"
say "proven: this export restores completely"
