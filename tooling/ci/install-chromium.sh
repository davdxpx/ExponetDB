#!/usr/bin/env bash
# The Chromium build that belongs to the pinned playwright-core (apps/server devDependency), from
# the Playwright download service, with the system packages and fonts it needs from Ubuntu's mirror.
# It is `playwright install --with-deps chromium` in its two halves, each with its time limits: the
# packages need root, the browser belongs to the user who runs the tests.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

playwright=apps/server/node_modules/playwright-core/cli.js
sudo env "PATH=$PATH" bash tooling/ci/download.sh "120 600" node "$playwright" install-deps chromium
bash tooling/ci/download.sh "90 240" node "$playwright" install chromium
