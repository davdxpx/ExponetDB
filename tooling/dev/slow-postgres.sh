#!/usr/bin/env bash
# Runs a command while every PostgreSQL server it starts comes up later than
# usual, as on a loaded machine. It finds code and tests whose time limits are
# too short for that, or that go on beside a start that is still under way. The
# time is added before the server writes its lock file; from there to its first
# answer it is as fast as always. Only the server waits: initdb, --version, -C
# and the single-user modes run at once.
#
# The server program is replaced in a mount namespace of its own, so nothing
# outside the command sees it. Needs root; for development and CI only.
#
# Usage: sudo tooling/dev/slow-postgres.sh <seconds> <command...>
#        EXDB_SLOW_PG_ROOT   where the majors live (default /usr/lib/postgresql)
set -euo pipefail
if [ "$#" -lt 2 ] || ! [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "usage: slow-postgres.sh <seconds> <command...>" >&2
  exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "slow-postgres.sh: run as root (it mounts over the server programs)" >&2
  exit 1
fi
if [ -z "${EXDB_SLOW_PG_INNER:-}" ]; then
  EXDB_SLOW_PG_INNER=1 exec unshare --mount --propagation private bash "$0" "$@"
fi
unset EXDB_SLOW_PG_INNER
delay="$1"
shift
root="${EXDB_SLOW_PG_ROOT:-/usr/lib/postgresql}"
work="$(mktemp -d)"
# A filesystem of this namespace only; outside of it the directory stays empty.
trap 'umount -R -l "$work" 2>/dev/null || true; rmdir "$work"' EXIT
mount -t tmpfs -o mode=0755 tmpfs "$work"
found=0
for bin in "$root"/*/bin; do
  [ -x "$bin/postgres" ] || continue
  major="$(basename "$(dirname "$bin")")"
  real="$work/$major/real" slow="$work/$major/bin"
  mkdir -p "$real" "$slow"
  mount --bind "$bin" "$real"
  for program in "$real"/*; do
    ln -s "$program" "$slow/$(basename "$program")"
  done
  # pg_ctl looks for postgres beside its own real path, so it is a copy.
  rm "$slow/postgres" "$slow/pg_ctl"
  cp "$real/pg_ctl" "$slow/pg_ctl"
  cat >"$slow/postgres" <<SCRIPT
#!/bin/bash
case " \$* " in
  *" -V "* | *" --version "* | *" --boot "* | *" --check "* | *" --single "* | *" --describe-config "* | *" -C "*) ;;
  *) sleep $delay ;;
esac
exec $real/postgres "\$@"
SCRIPT
  chmod 0755 "$slow/postgres"
  mount --bind "$slow" "$bin"
  found=$((found + 1))
done
if [ "$found" -eq 0 ]; then
  echo "slow-postgres.sh: no PostgreSQL server under $root" >&2
  exit 1
fi
# For a command whose own time limits have to know.
export EXDB_SLOW_PG_SECONDS="$delay"
status=0
"$@" || status=$?
exit "$status"
