#!/usr/bin/env bash
# Runs a command that only downloads and installs, with a time limit per try:
#   download.sh "<seconds of try 1> <seconds of try 2>" <command> [argument ...]
#
# Why: a package mirror sometimes delivers a few kilobytes per second and never fails. On
# 2026-12-22 the fonts for Chromium kept a CI job for 20 minutes, until a person canceled it; only
# the job's own limit of 45 minutes would have ended it. A new try opens a new connection, and apt
# goes on with the files it already has, so the time of the first try is not lost.
#
# Only a try that ran out of time is repeated. A command that fails is not: its error is the result.
# Never use this for a test: repeating one would hide what it found.
#
# A command that needs root is run as `sudo bash download.sh ...`, never as `download.sh ... sudo`:
# without root the time limit could not end the apt that sudo started.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: download.sh \"<seconds> [<seconds> ...]\" <command> [argument ...]" >&2
  exit 2
fi
mirrors=${APT_MIRRORS:-/etc/apt/apt-mirrors.txt}
read -ra limits <<<"$1"
shift

try=0
for limit in "${limits[@]}"; do
  try=$((try + 1))
  if [ "$try" -gt 1 ] && [ "$(id -u)" = 0 ] && command -v dpkg >/dev/null; then
    # The limit may have fallen into the installation. apt gives dpkg a session of its own, so dpkg
    # is still running then and holds its lock: wait for it, and finish what apt had begun.
    for wait in $(seq 60); do
      if dpkg --configure -a; then break; fi
      if [ "$wait" = 60 ]; then echo "::warning::dpkg is still not ready, trying anyway"; fi
      sleep 1
    done
  fi
  # GitHub's runners list the mirrors that apt asks for Ubuntu's packages, the one of Azure first.
  # When it takes no connection, apt goes to the next one for the first files and then stands still,
  # for minutes, as on 2026-12-24. So the first mirror becomes the last one.
  if [ "$try" -gt 1 ] && [ -w "$mirrors" ] && grep -qE 'priority:1$' "$mirrors"; then
    echo "apt now asks this mirror last: $(grep -E 'priority:1$' "$mirrors")"
    sed -i -E 's/priority:1$/priority:9/' "$mirrors" || true
  fi
  status=0
  started=$SECONDS
  timeout --kill-after=10 "$limit" "$@" || status=$?
  # 124: ended by the limit; 137: it had to be killed. Before the limit both are the command's own.
  if [ "$status" != 124 ] && [ "$status" != 137 ]; then exit "$status"; fi
  if [ $((SECONDS - started)) -lt "$limit" ]; then exit "$status"; fi
  echo "::warning::try $try of ${#limits[@]} was not done after $limit s: $*"
done
echo "::error::the download was not done in ${#limits[@]} tries: $*"
exit 1
