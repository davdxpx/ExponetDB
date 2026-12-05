#!/usr/bin/env bash
# Stops or removes the walkthrough lab (README.md in this directory).
#
#   tooling/dev/walkthrough/down.sh             stop the containers; data and identities stay
#                                               (up.sh starts them again)
#   tooling/dev/walkthrough/down.sh --destroy   remove every lab container, volume and network
#                                               and the walkthrough state (identities, tokens);
#                                               the built image stays for the next up.sh
#
# Acts only on the objects the lab recorded (`exponetdb dev stop|destroy`); the
# integration-test containers (exdb-control, exdb-target-*) are never touched.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
state="${EXDB_WALK_STATE:-$repo/.exdb-walkthrough}"
lab="${EXDB_WALK_LAB:-walk}"
export EXPONETDB_CONFIG_DIR="$state/cli"
exdb() { bun --conditions=@exponetdb/source "$repo/apps/cli/src/main.ts" "$@"; }

if [ ! -f "$state/cli/labs/$lab/lab.json" ]; then
  echo "walkthrough: there is no lab $lab" >&2
  exit 0
fi
case "${1:-}" in
  --destroy)
    exdb dev destroy --lab "$lab" --yes --interrupt
    rm -rf "$state/cli/labs/$lab" "$state/tokens" "$state/screenshots" "$state/walk"
    rm -f "$state/identities.json" "$state/stack.json" "$state/cluster-passwords.json" \
      "$state"/totp-*.step "$state"/totp-*.lock
    ;;
  "") exdb dev stop --lab "$lab" --interrupt ;;
  *) echo "unknown option $1 (see the header of $0)" >&2; exit 2 ;;
esac
