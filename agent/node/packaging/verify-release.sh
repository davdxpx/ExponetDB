#!/usr/bin/env bash
# Checks a release built by build.sh the way an operator receives it: the
# checksums of the release files, then each archive on its own (unpacked,
# complete, its checksums, no other files), the binaries' version, and the
# bill of materials against the shipped files. With a second directory, both
# builds must be byte-identical.
#
# Usage: verify-release.sh <version> <release directory> [second release directory]
set -euo pipefail
version="$1"
release="$(cd "$2" && pwd)"
second=""
if [ $# -ge 3 ]; then second="$(cd "$3" && pwd)"; fi
fail() { echo "verify-release.sh: $1" >&2; exit 1; }

(cd "$release" && sha256sum --check --strict --quiet "exponetdb-node-$version.SHA256SUMS")
[ "$(find "$release" -type f | wc -l)" -eq 5 ] || fail "the release has not exactly 5 files"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
for arch in amd64 arm64; do
  name="exponetdb-node-$version-linux-$arch"
  tar --extract --gzip --file "$release/$name.tar.gz" --directory "$scratch"
  cd "$scratch/$name"
  sums="SHA256SUMS-$version"
  sha256sum --check --strict --quiet "$sums"
  diff <(find . -type f ! -name "$sums" | sed 's|^\./||' | LC_ALL=C sort) \
    <(sed 's/^[0-9a-f]\{64\}  //' "$sums" | LC_ALL=C sort) || fail "$name: files and checksums differ"
  cmp "exponetdb-node-$version.cdx.json" "$release/exponetdb-node-$version.cdx.json"
  # The manifest names exactly this archive and exactly these files.
  manifest="$release/exponetdb-node-$version.manifest.json"
  jq -e --arg a "$arch" --arg n "$name.tar.gz" --arg s "$(sha256sum < "$release/$name.tar.gz" | cut -d' ' -f1)" \
    --arg v "$version" --argjson z "$(stat -c %s "$release/$name.tar.gz")" \
    '.version == $v and (.architectures[$a] | .name == $n and .sha256 == $s and .size == $z)' \
    "$manifest" > /dev/null || fail "the manifest does not name $name.tar.gz"
  diff <(jq -r --arg a "$arch" '.architectures[$a].files[] | "\(.sha256)  \(.size) \(.executable) \(.path)"' "$manifest" | LC_ALL=C sort) \
    <(find . -type f | sed 's|^\./||' | while read -r f; do
      x=false
      if [ -x "$f" ]; then x=true; fi
      echo "$(sha256sum < "$f" | cut -d' ' -f1)  $(stat -c %s "$f") $x $f"
    done | LC_ALL=C sort) || fail "$name: the manifest names other files"
  # Every shipped file is in the bill of materials with its checksum.
  while read -r sum file; do
    [ "$file" = "exponetdb-node-$version.cdx.json" ] && continue
    jq -e --arg f "$file" --arg s "$sum" \
      '.components[] | select(.name == $f) | .hashes[0].content == $s' \
      "exponetdb-node-$version.cdx.json" > /dev/null || fail "$file is not in the bill of materials"
  done < "$sums"
done
[ "$(find "$scratch" -mindepth 1 -maxdepth 1 | wc -l)" -eq 2 ] || fail "an archive holds files outside its directory"
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) fail "no binary for $(uname -m) to run" ;;
esac
for cmd in exponetdb-node exponetdb-node-helper; do
  out="$("$scratch/exponetdb-node-$version-linux-$arch/$cmd-$version-linux-$arch" version)"
  case "$out" in *"$version"*) echo "$out" ;; *) fail "$cmd reports: $out" ;; esac
done
if [ -n "$second" ]; then
  diff --recursive "$release" "$second" || fail "two builds of one commit differ"
  echo "reproducible: both builds are identical"
fi
echo "release $version verified"
