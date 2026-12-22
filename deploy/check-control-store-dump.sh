#!/usr/bin/env bash
# Proves that a complete export (pg_dumpall, plain or gzip) of the Control Store can be restored, on
# any machine with Docker and without a running ExponetDB
# (exponetdb-docs/12-operations/control-store-runbook.md §3a):
#
#   deploy/check-control-store-dump.sh --image <exponetdb image> --dump <file> --keyring <file> \
#     [--sha256 <checksum of the dump>] [--max-age-hours <n>] [--database <name>]
#
# It loads the export into a throwaway PostgreSQL, counts every table against the export, verifies
# the audit chain, opens every stored secret with the keyring, and compares all roles, grants and
# definitions with a second throwaway store built from the image's own migrations. Both servers sit
# on a network without a way out and are removed with their data at the end, also after a failure.
#
# The report goes to standard output as JSON, progress and findings to standard error. No row, no
# role verifier and no key material is printed. Exit codes: 0 proven, 1 not proven,
# 2 wrong use, or the check itself could not run.
set -euo pipefail

postgres_image="postgres:17.11@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f"
image="" dump="" keyring="" sha256="" max_age_hours=26 database=exponetdb_control

usage() {
  sed -n '6,7s/^# *//p' "$0" >&2
  exit 2
}
say() { echo "== $*" >&2; }
fail() {
  echo "not proven: $*" >&2
  exit 1
}
broken() {
  echo "the check could not run: $*" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --image) image="$2" ;;
    --dump) dump="$2" ;;
    --keyring) keyring="$2" ;;
    --sha256)
      # Never skipped by an empty value; a whole line of sha256sum is fine.
      sha256="$(printf '%s' "${2%% *}" | tr 'A-F' 'a-f')"
      [[ "$sha256" =~ ^[0-9a-f]{64}$ ]] || { echo "--sha256 needs 64 hexadecimal digits" >&2; exit 2; }
      ;;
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
  # Nothing interrupts the cleanup, and the keyring goes first.
  trap '' INT TERM HUP
  trap - EXIT
  rm -rf "$work"
  # Several times: a Ctrl-C also reaches the docker commands of the cleanup itself, and a container or
  # network that was just being created appears a moment later.
  local left=1 found
  for _ in $(seq 1 20); do
    docker ps -aq --filter "label=$label" | xargs -r docker rm -fv >/dev/null 2>&1 || true
    docker network ls -q --filter "label=$label" | xargs -r docker network rm >/dev/null 2>&1 || true
    # A docker command that failed is no answer.
    if found="$(docker ps -aq --filter "label=$label" && docker network ls -q --filter "label=$label")" && [ -z "$found" ]; then
      left=0
      break
    fi
    sleep 0.5
  done
  if [ -e "$work" ] || [ "$left" -ne 0 ]; then
    echo "could not remove everything: $work, docker ps -a and docker network ls --filter label=$label" >&2
    [ "$status" -ne 0 ] || status=2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# A copy of its own with the mode the image insists on; it leaves with the work directory.
install -m 0600 "$keyring" "$work/keyring.json"
program=(docker run --rm --label "$label" --user "$(id -u):$(id -g)" -v "$work:/work")

say "reading the export"
if [ -n "$sha256" ]; then
  actual="$(docker run --rm -i --label "$label" --network none --log-driver none --entrypoint sha256sum "$postgres_image" < "$dump")" \
    || broken "the checksum could not be computed"
  [ "${actual%% *}" = "$sha256" ] || fail "the file does not have this checksum"
fi
status=0
# --mount with the quotes of its CSV form: the name of a dump may contain ":" (a time) or ",".
"${program[@]}" --network none --mount "type=bind,\"source=${dump//\"/\"\"}\",target=/in/dump,readonly" "$image" \
  control-store inspect-dump --input /in/dump --output /work/dump.json --database "$database" || status=$?
case "$status" in
  0) ;;
  1) fail "the export is not usable" ;;
  *) broken "the image could not read the export" ;;
esac

password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
printf 'POSTGRES_USER=exdb_restore_check\nPOSTGRES_DB=postgres\nPOSTGRES_PASSWORD=%s\n' "$password" > "$work/postgres.env"
docker network create --internal --label "$label" "$run_id" >/dev/null
for server in restored reference; do
  # Durability is worthless here: the data lives for minutes.
  # It keeps no log: PostgreSQL would write the failing line of the export, with its values, into it.
  docker run -d --log-driver none --name "$run_id-$server" --label "$label" --network "$run_id" --shm-size 256m \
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
  [ -n "$ready" ] || broken "the throwaway PostgreSQL did not start"
done

say "restoring it into a throwaway PostgreSQL"
# Only the line number and the SQLSTATE of an error are shown: its text can carry stored values.
docker exec -i "$run_id-restored" bash -c \
  'set -o pipefail; gzip -dcf | psql -X -q -U exdb_restore_check -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -o /dev/null -f -' \
  < "$dump" 2> "$work/load.log" || {
  grep -E '^psql:<stdin>:[0-9]+: (ERROR|FATAL): +[0-9A-Z]{5}$' "$work/load.log" >&2 || true
  fail "the export does not load"
}

say "checking the restored store"
url() { printf 'postgres://%s:%s@%s:5432/postgres' exdb_restore_check "$password" "$run_id-$1"; }
printf 'EXPONETDB_RESTORED_STORE_URL=%s\nEXPONETDB_REFERENCE_STORE_URL=%s\nEXPONETDB_KEYRING_FILE=/work/keyring.json\n' \
  "$(url restored)" "$(url reference)" > "$work/check.env"
"${program[@]}" --network "$run_id" --env-file "$work/check.env" "$image" control-store check-restore \
  --dump-report /work/dump.json --max-age-hours "$max_age_hours" || status=$?
case "$status" in
  0) ;;
  1) fail "see the findings above" ;;
  *) broken "the image refused the check" ;;
esac
say "proven: this export restores completely"
