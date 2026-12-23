#!/usr/bin/env bash
# Moves every point in time (timestamptz) of a plain PostgreSQL export back by the same number
# of whole days, so that all distances between them stay: rows keep their order
# across midnight and stay inside their partitions, whose bounds move along.
# Left alone: plain dates, infinity and times inside JSON (ISO 8601 with a T). Usage: tooling/smoke/move-days.sh <days> < dump.sql > older.sql
set -euo pipefail
days="${1:?usage: move-days.sh <days>}"
[[ "$days" =~ ^[1-9][0-9]*$ ]] || { echo "move-days.sh: the days are a whole number above 0" >&2; exit 2; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/dump"

# The clock time and its offset stay as they are: only the date changes, which is a multiple of 24 hours.
clock=' [0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?[+-][0-9]{2}(:[0-9]{2})*'
{ grep -aoE "\b[0-9]{4}-[0-9]{2}-[0-9]{2}$clock" "$work/dump" || true; } | cut -d ' ' -f 1 | sort -u > "$work/dates"
[ -s "$work/dates" ] || { echo "move-days.sh: the export has no point in time" >&2; exit 1; }
sed "s/\$/ $days days ago/" "$work/dates" | date -u -f - +%F > "$work/moved"
# Oldest date first: a moved date is earlier than every rule still to come, so none moves it again.
paste -d ' ' "$work/dates" "$work/moved" |
  while read -r from to; do echo "s/\\b$from($clock)/$to\\1/g"; done > "$work/rules"
sed -E -f "$work/rules" "$work/dump"
