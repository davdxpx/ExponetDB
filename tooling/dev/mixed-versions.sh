#!/usr/bin/env bash
# Makes a checkout in which the node agent and the server come from different
# releases, for the host scenarios (exponetdb-docs/14-roadmap/fault-drills.md §5):
#
#   old-agent [n]   this commit, with the agent of the n-th newest release node-agent@*
#   old-server [n]  the n-th newest release exponetdb@*, with the agent of this commit
#
# The scenarios are those of the server's side. The world they run in (host-world.ts and installed-agent.ts:
# they build the agent and know its shipped units; free-port.ts, which the first one imports) is always the one of
# this commit, because an old one does not know the units of a newer agent; the server stays the released
# one (tooling/test/mixed-versions.test.ts checks that the two fit). Needs the release tags
# (`git fetch --tags`). For development and CI: the checkout is a git worktree
# at <directory>, which must not exist; remove it with `git worktree remove --force`.
#
# Usage: tooling/dev/mixed-versions.sh <old-agent|old-server> <n> <directory>
# Prints for `eval`, with an old agent, `export EXDB_NODE_AGENT_RELEASE=<version>` and
# `export EXDB_NODE_AGENT_LACKS='<ability> …'`: what of agent-abilities.txt is not in that release.
# What was mixed goes to standard error.
set -euo pipefail
side="${1:-}" nth="${2:-}" dir="${3:-}"
case "$side" in
  old-agent) component=node-agent ;;
  old-server) component=exponetdb ;;
  *) component='' ;;
esac
if [ -z "$component" ] || ! [[ "$nth" =~ ^[1-9][0-9]?$ ]] || [ -z "$dir" ]; then
  echo "usage: mixed-versions.sh <old-agent|old-server> <n> <directory>" >&2
  exit 2
fi
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
# Prereleases are no releases a host gets by itself, and they would sort above their release.
tag="$(git tag --list "$component@*" --sort=-version:refname | { grep -E '@[0-9.]+$' || true; } | sed -n "${nth}p")"
if [ -z "$tag" ]; then
  echo "mixed-versions.sh: no release number $nth of $component; are the tags fetched?" >&2
  exit 1
fi
here="$(git rev-parse HEAD)"
if [ "$side" = old-agent ]; then server="$here" agent="$tag"; else server="$tag" agent="$here"; fi
# Asked of the history and not of a version number: a release has a commit or not. A history cut
# short, or a commit it does not know, would excuse a release that has it.
if [ "$(git rev-parse --is-shallow-repository)" != false ]; then
  echo "mixed-versions.sh: the history is not complete (git fetch --unshallow --tags)" >&2
  exit 1
fi
lacks=""
while read -r commit ability; do
  case "$commit" in '' | '#'*) continue ;; esac
  if ! git merge-base --is-ancestor "$commit" "$here"; then
    echo "mixed-versions.sh: $ability: this commit does not contain $commit" >&2
    exit 1
  fi
  has=0
  git merge-base --is-ancestor "$commit" "$agent" || has=$?
  case "$has" in
    0) ;;
    1) lacks="$lacks $ability" ;;
    *) exit "$has" ;;
  esac
done <tooling/dev/agent-abilities.txt
git worktree add --quiet --detach "$dir" "$server" >&2
rm -rf "$dir/agent/node"
git archive "$agent" agent/node | tar -x -C "$dir"
for world in host-world installed-agent free-port; do
  world="apps/server/test/support/$world.ts"
  git show "$here:$world" > "$dir/$world"
done
echo "server of $server, node agent of $agent" >&2
if [ "$side" = old-agent ]; then
  echo "export EXDB_NODE_AGENT_RELEASE=${tag#*@}"
  echo "export EXDB_NODE_AGENT_LACKS='${lacks# }'"
fi
