#!/usr/bin/env bash
# Asks an image what the bill of materials cannot read from the source: its
# distribution, architecture, node agent release (its manifest and the digest of
# every file it serves, ADR-0042 §3) and Debian packages, tab-separated
# (`imageContents` in sbom.ts reads it). Usage: image-contents.sh <image>
set -euo pipefail
image="${1:?usage: image-contents.sh <image>}"
# The variables in the script belong to the shell and to dpkg-query in the image.
# shellcheck disable=SC2016
docker run --rm --network none --entrypoint sh "$image" -euc '
  . /etc/os-release
  printf "distro\t%s-%s\n" "$ID" "$VERSION_ID"
  printf "architecture\t%s\n" "$(dpkg --print-architecture)"
  agent=/app/agent-package
  if [ -e "$agent" ]; then
    manifest="$(base64 -w 0 "$agent/manifest.json")"
    printf "agent-package\t%s\n" "$manifest"
    for file in "$agent"/files/*; do
      sum="$(sha256sum "$file")"
      printf "agent-file\t%s\t%s\n" "${file##*/}" "${sum%% *}"
    done
  else
    printf "agent-package\tnone\n"
  fi
  dpkg-query --show --showformat "\${Package}\t\${Version}\t\${Architecture}\n"
'
