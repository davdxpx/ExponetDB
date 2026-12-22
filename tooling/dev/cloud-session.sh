#!/usr/bin/env bash
# Prepares a fresh Linux cloud container (a coding-agent session) for the
# full ExponetDB test matrix: the pinned Node.js of package.json "engines",
# a running Docker daemon, `bun install`, the Control Store and S3 containers
# (tooling/dev/control-store.sh), the managed-target containers
# (tooling/dev/targets.sh), and an environment file with the EXDB_TEST_*
# variables. Idempotent: a second run only checks.
#
# Development only, like every script in tooling/dev: it never points at a
# real host, and everything it starts is a disposable local container.
#
# Usage (from the repository root):  bash tooling/dev/cloud-session.sh
# Then, in every shell that runs integration tests:  source /root/exdb-testenv.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
node_version="24.22.1"
# From https://nodejs.org/dist/v24.22.1/SHASUMS256.txt; change it together with the version.
node_sha256="6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6"
say() { printf 'cloud-session: %s\n' "$*" >&2; }

# 1. Node.js as pinned by package.json "engines" (bun run toolchain checks it).
if [ "$(node --version 2>/dev/null || true)" != "v${node_version}" ]; then
  if [ ! -x "/opt/node${node_version%%.*}/bin/node" ]; then
    say "installing Node.js ${node_version}"
    tmp="$(mktemp -d)"
    curl -fsSLo "$tmp/node.tar.xz" "https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz"
    echo "${node_sha256}  $tmp/node.tar.xz" | sha256sum --check --quiet
    mkdir -p "/opt/node${node_version%%.*}"
    tar -xJf "$tmp/node.tar.xz" -C "/opt/node${node_version%%.*}" --strip-components=1
    rm -rf "$tmp"
  fi
  # The container image puts an older Node directory first on PATH; point it at the pinned one.
  current="$(dirname "$(dirname "$(command -v node)")")"
  if [ -n "$current" ] && [ "$current" != "/opt/node${node_version%%.*}" ] && [ ! -L "$current" ]; then
    mv "$current" "${current}.orig"
    ln -s "/opt/node${node_version%%.*}" "$current"
  fi
  hash -r
fi
say "node $(node --version), bun $(bun --version)"

# 2. Docker daemon.
if ! docker info >/dev/null 2>&1; then
  say "starting dockerd"
  # setsid: the daemon must outlive this script and any timeout around it.
  setsid nohup dockerd >/tmp/dockerd.log 2>&1 </dev/null &
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || { say "dockerd did not start; see /tmp/dockerd.log"; exit 1; }
fi

# 3. Dependencies.
bun install --frozen-lockfile >/dev/null
say "dependencies installed"

# 3b. Chromium for the pinned Playwright. Cloud containers ship a preinstalled
# Chromium under $PLAYWRIGHT_BROWSERS_PATH whose build can differ from the one
# the repository's playwright-core pins, and the Playwright download host is
# not reachable from every network. Map the pinned headless-shell path to the
# preinstalled binary (development only; CI installs the pinned build).
browsers="${PLAYWRIGHT_BROWSERS_PATH:-}"
pinned_json="$(find node_modules/.bun -path '*playwright-core/browsers.json' 2>/dev/null | head -n 1)"
if [ -n "$browsers" ] && [ -n "$pinned_json" ] && [ -d "$browsers" ]; then
  rev="$(bun -e "const b=require('./${pinned_json}').browsers.find(x=>x.name==='chromium-headless-shell');console.log(b?b.revision:'')")"
  want="$browsers/chromium_headless_shell-${rev}/chrome-linux/headless_shell"
  have="$(find "$browsers" -maxdepth 3 -type f -name chrome-headless-shell -path '*chromium_headless_shell-*' 2>/dev/null | head -n 1)"
  if [ -n "$rev" ] && [ ! -e "$want" ] && [ -n "$have" ]; then
    mkdir -p "$(dirname "$want")"
    ln -sfn "$have" "$want"
    touch "$browsers/chromium_headless_shell-${rev}/INSTALLATION_COMPLETE"
    say "mapped Playwright headless shell ${rev} to the preinstalled $(basename "$(dirname "$(dirname "$have")")")"
  fi
fi

# 4. Containers for the integration tests.
bash tooling/dev/control-store.sh >/dev/null
bash tooling/dev/targets.sh >/dev/null

# 5. The environment file every integration-test shell sources.
cat >/root/exdb-testenv.sh <<VARS
# Written by tooling/dev/cloud-session.sh: local, disposable test containers only.
export EXDB_TEST_PG_URL="postgres://postgres:\$(cat ${root}/.exdb-dev-superuser)@127.0.0.1:${EXDB_DEV_PG_PORT:-55432}/postgres"
export EXDB_TEST_S3_ENDPOINT="http://127.0.0.1:${EXDB_DEV_S3_PORT:-57070}"
export EXDB_TEST_S3_ACCESS_KEY="exdbtest"
export EXDB_TEST_S3_SECRET_KEY="\$(cat ${root}/.exdb-dev-s3-secret)"
export EXDB_TEST_TARGETS=${root}/.exdb-dev-targets/targets.json
VARS
bun run toolchain >/dev/null
say "ready: source /root/exdb-testenv.sh before integration tests"
