#!/usr/bin/env bash
# Starts the walkthrough lab: a complete local ExponetDB installation for
# browser-driven tests (README.md in this directory). Idempotent: a running
# lab is left as it is, a stopped one is started, a missing one is created.
#
#   tooling/dev/walkthrough/up.sh             start or resume, then seed (idempotent)
#   tooling/dev/walkthrough/up.sh --rebuild   rebuild the image from the working tree and
#                                             recreate the lab from nothing (data is lost)
#   tooling/dev/walkthrough/up.sh --no-seed   only the stack: no owner, targets or identities
#
# Development only: every container is a disposable lab container on this
# machine's Docker (`exponetdb dev up`), every address is @example.test, and
# nothing here reaches a real host.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
state="${EXDB_WALK_STATE:-$repo/.exdb-walkthrough}"
lab="${EXDB_WALK_LAB:-walk}"
port="${EXDB_WALK_PORT:-8480}"
export EXPONETDB_CONFIG_DIR="$state/cli"
export EXDB_WALK_STATE="$state" EXDB_WALK_LAB="$lab"

rebuild=0
seed=1
for a in "$@"; do
  case "$a" in
    --rebuild) rebuild=1 ;;
    --no-seed) seed=0 ;;
    *) echo "unknown option $a (see the header of $0)" >&2; exit 2 ;;
  esac
done

exdb() { bun --conditions=@exponetdb/source "$repo/apps/cli/src/main.ts" "$@"; }
say() { echo "walkthrough: $*" >&2; }

umask 077
mkdir -p "$state"
docker version --format '{{.Server.Version}}' >/dev/null

if [ "$rebuild" = 1 ] && [ -f "$state/cli/labs/$lab/lab.json" ]; then
  say "--rebuild: destroying lab $lab first"
  exdb dev destroy --lab "$lab" --yes --interrupt >/dev/null
  rm -f "$state/identities.json" "$state/stack.json" "$state"/totp-*.step
  rm -rf "$state/tokens"
fi

if [ ! -f "$state/cli/labs/$lab/lab.json" ]; then
  commit="$(git -C "$repo" rev-parse HEAD)"
  tag="exponetdb-walkthrough:${commit:0:12}"
  if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
    tag="${tag}-dirty"
  fi
  if [ "$rebuild" = 1 ] || [[ "$tag" == *-dirty ]] || ! docker image inspect "$tag" >/dev/null 2>&1; then
    say "building $tag from $repo (web build, server bundle, runtime image)"
    (cd "$repo" && bun run --cwd apps/web build) >"$state/build.log" 2>&1 ||
      { say "web build failed; see $state/build.log"; exit 1; }
    (cd "$repo" && EXPONETDB_BUILD_COMMIT="$commit" bun run --cwd apps/server bundle) >>"$state/build.log" 2>&1 ||
      { say "server bundle failed; see $state/build.log"; exit 1; }
    rm -rf "$state/image-context"
    cp -r "$repo/apps/server/dist/bundle" "$state/image-context"
    docker build --quiet -f "$here/Dockerfile.runtime" --build-arg "EXPONETDB_BUILD_COMMIT=$commit" \
      -t "$tag" "$state/image-context" >>"$state/build.log" 2>&1 ||
      { say "docker build failed; see $state/build.log"; exit 1; }
    rm -rf "$state/image-context"
  fi
  say "creating lab $lab from $tag on port $port"
  exdb dev up --lab "$lab" --image "$tag" --port "$port" >"$state/dev-up.log" 2>&1 ||
    { say "dev up failed; see $state/dev-up.log"; exit 1; }
else
  exdb dev up --lab "$lab" >"$state/dev-up.log" 2>&1 ||
    { say "dev up failed; see $state/dev-up.log"; exit 1; }
fi

server="$(exdb dev status --lab "$lab" --json | bun -e 'const s = JSON.parse(await Bun.stdin.text()); console.log(s.data.server)')"
if [ "$seed" = 1 ]; then
  say "seeding (owner, staging and production targets, test identities)"
  bun --conditions=@exponetdb/source "$here/seed.ts"
fi

cat <<EOF
ExponetDB walkthrough lab "$lab" is running.
  Web App      $server
  REST API     $server/api/v1
  MCP          $server/mcp
  Identities   $state/identities.json (0600; passwords, TOTP secrets, passkeys)
  Stack facts  $state/stack.json
  CLI          EXPONETDB_CONFIG_DIR=$state/cli bun --conditions=@exponetdb/source apps/cli/src/main.ts dev status --lab $lab
  Sign in      import { signIn } from './tooling/dev/walkthrough/login.ts'  (README.md)
  Stop/remove  tooling/dev/walkthrough/down.sh [--destroy]
EOF
