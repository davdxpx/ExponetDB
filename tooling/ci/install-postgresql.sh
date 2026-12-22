#!/usr/bin/env bash
# Installs packages with the PostgreSQL project's own repository (PGDG) enabled. Runs as root,
# through download.sh: it only downloads and installs, and a second run goes on where it stopped.
#   sudo bash tooling/ci/download.sh "90 300" bash tooling/ci/install-postgresql.sh postgresql-17
set -euo pipefail

apt-get update -q
apt-get install -y -q postgresql-common
/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
apt-get install -y -q "$@"
