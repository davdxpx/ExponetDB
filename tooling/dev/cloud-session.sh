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
say() { printf 'cloud-session: %s\n' "$*" >&2; }

# 1. Node.js as pinned by package.json "engines" (bun run toolchain checks it).
if [ "$(node --version 2>/dev/null || true)" != "v${node_version}" ]; then
  if [ ! -x "/opt/node${node_version%%.*}/bin/node" ]; then
    say "installing Node.js ${node_version}"
    tmp="$(mktemp -d)"
    curl -fsSLo "$tmp/node.tar.xz" "https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz"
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
  (nohup dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || { say "dockerd did not start; see /tmp/dockerd.log"; exit 1; }
fi

# 3. Dependencies.
bun install >/dev/null
say "dependencies installed"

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
