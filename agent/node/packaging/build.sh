#!/usr/bin/env bash
# Builds the release binaries of the node agent (Wave 5 Phase 6): the agent
# `exponetdb-node` and the root helper `exponetdb-node-helper`, statically
# linked for linux/amd64 and linux/arm64, with the version and the commit
# set, reproducible (-trimpath, no build ID, the exact Go version of go.mod);
# next to them the systemd units, the sysusers.d and tmpfiles.d files, the
# installation runbook, the licenses, the bill of materials (CycloneDX) and a
# SHA256SUMS file over all of it. <output directory>/release/ holds what a
# GitHub release carries: one archive per architecture, the bill of materials,
# the manifest an agent checks before it updates itself (ADR-0042 §2; signed
# later, by the release workflow) and the checksums of these four files.
#
# Never the e2e test seams: the release build has no build tags. The
# binaries carry no key, certificate or installation identity; a node gets
# those only at enrollment.
#
# Usage: agent/node/packaging/build.sh [<version> [output directory]]
#        (an explicit version must equal agent/node/VERSION or be a
#        pre-release such as 0.0.0-ci.42)
#        (version: semantic version without build metadata, e.g. 1.0.0;
#        default: agent/node/VERSION, the version the release train wrote,
#        exponetdb-docs/12-operations/versioning.md)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
declared="$(tr -d '[:space:]' < "$here/VERSION")"
version="${1:-$declared}"
# A release build carries the version of agent/node/VERSION (the release
# train's tag); only a pre-release build (e.g. 0.0.0-ci.42) may name another.
case "$version" in
  "$declared"|*-*) ;;
  *)
    echo "build.sh: $version is neither agent/node/VERSION ($declared) nor a pre-release version" >&2
    exit 2 ;;
esac
runbook="$here/../../exponetdb-docs/12-operations/node-runbook.md"
license="$here/../../LICENSE"
out="${2:-$here/dist}"
if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  echo "build.sh: $version is not a semantic version without build metadata" >&2
  exit 2
fi
commit="$(git -C "$here" rev-parse HEAD)"
if [ -n "$(git -C "$here" status --porcelain -- . "$runbook" "$license")" ]; then
  echo "build.sh: agent/node, the runbook or the license has uncommitted changes; a release is built from a commit" >&2
  exit 2
fi
commit_time="$(git -C "$here" show -s --format=%ct HEAD)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$here"
# Exactly the Go version of go.mod, whatever is installed: another version
# would give other binaries for the same commit.
GOTOOLCHAIN="go$(sed -n 's/^go //p' go.mod)"
export GOTOOLCHAIN
# Nothing of the caller's Go settings reaches the binaries (nor `go env -w`).
export GOENV=off GOWORK=off GOFLAGS='' GOEXPERIMENT='' GOFIPS140=off GOAMD64=v1 GOARM64=v8.0
for arch in amd64 arm64; do
  for cmd in exponetdb-node exponetdb-node-helper; do
    # No inherited flags and no build tags: the e2e seams can never be
    # compiled into a release, whatever GOFLAGS or `go env -w` say.
    CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -tags= -trimpath -buildvcs=false \
      -ldflags "-s -w -buildid= -X main.version=$version -X main.commit=$commit" \
      -o "$out/$cmd-$version-linux-$arch" "./cmd/$cmd"
    if go version -m "$out/$cmd-$version-linux-$arch" | grep -Eq '^[[:space:]]+build[[:space:]]+-tags='; then
      echo "build.sh: $cmd for $arch was built with tags" >&2
      exit 1
    fi
  done
done
mkdir -p "$out/systemd" "$out/sysusers.d" "$out/tmpfiles.d" "$out/doc"
install -m 0644 packaging/systemd/exponetdb-node.service packaging/systemd/exponetdb-node-helper.service \
  packaging/systemd/exponetdb-node-helper.socket packaging/systemd/exponetdb-node-update-settle.service \
  packaging/systemd/exponetdb-node-update-guard.service "$out/systemd/"
install -m 0644 packaging/sysusers.d/exponetdb-node.conf "$out/sysusers.d/"
install -m 0644 packaging/tmpfiles.d/exponetdb-node.conf packaging/tmpfiles.d/exponetdb-node-engine.conf "$out/tmpfiles.d/"
install -m 0644 "$runbook" "$out/doc/node-runbook.md"
install -m 0644 "$license" "$out/doc/LICENSE"
install -m 0644 "$(go env GOROOT)/LICENSE" "$out/doc/LICENSE-go"

common=(systemd/exponetdb-node.service systemd/exponetdb-node-helper.service
  systemd/exponetdb-node-helper.socket systemd/exponetdb-node-update-settle.service
  systemd/exponetdb-node-update-guard.service sysusers.d/exponetdb-node.conf
  tmpfiles.d/exponetdb-node.conf tmpfiles.d/exponetdb-node-engine.conf
  doc/node-runbook.md doc/LICENSE doc/LICENSE-go)
binaries=()
for arch in amd64 arm64; do
  binaries+=("exponetdb-node-$version-linux-$arch" "exponetdb-node-helper-$version-linux-$arch")
done
sbom="exponetdb-node-$version.cdx.json"
env -u GOOS -u GOARCH go run ./packaging/sbom -version "$version" -commit "$commit" -time "$commit_time" \
  -dir "$out" "${binaries[@]}" "${common[@]}" > "$out/$sbom"
(cd "$out" && sha256sum -- "${binaries[@]}" "${common[@]}" "$sbom" > "SHA256SUMS-$version")

# The archives: the same layout per architecture, with checksums of exactly
# its own files. Order, owner and times are fixed, so they are reproducible.
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
rm -rf "$out/release"
mkdir "$out/release"
for arch in amd64 arm64; do
  name="exponetdb-node-$version-linux-$arch"
  files=("exponetdb-node-$version-linux-$arch" "exponetdb-node-helper-$version-linux-$arch" "${common[@]}" "$sbom")
  mkdir "$staging/$name"
  (
    cd "$out"
    cp --parents -- "${files[@]}" "$staging/$name/"
    cd "$staging/$name"
    sha256sum -- "${files[@]}" > "SHA256SUMS-$version"
    find . -type d -exec chmod 0755 {} +
    find . -type f -exec chmod 0644 {} +
    chmod 0755 -- "${files[@]:0:2}"
  )
  tar --create --format=ustar --sort=name --mtime="@$commit_time" --owner=0 --group=0 --numeric-owner \
    --directory "$staging" "$name" | gzip --no-name --best > "$out/release/$name.tar.gz"
done
install -m 0644 "$out/$sbom" "$out/release/$sbom"
manifest="exponetdb-node-$version.manifest.json"
env -u GOOS -u GOARCH go run ./packaging/manifest -version "$version" -commit "$commit" \
  -archives "$out/release" -unpacked "$staging" > "$staging/$manifest"
install -m 0644 "$staging/$manifest" "$out/release/$manifest"
(cd "$out/release" && sha256sum -- "exponetdb-node-$version-linux-amd64.tar.gz" \
  "exponetdb-node-$version-linux-arm64.tar.gz" "$sbom" "$manifest" > "exponetdb-node-$version.SHA256SUMS")
cat "$out/SHA256SUMS-$version" "$out/release/exponetdb-node-$version.SHA256SUMS"
