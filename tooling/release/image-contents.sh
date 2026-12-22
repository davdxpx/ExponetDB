#!/usr/bin/env bash
# Asks an image what the bill of materials cannot read from the source: its
# distribution, architecture and Debian packages, tab-separated
# (`imageContents` in sbom.ts reads it). Usage: image-contents.sh <image>
set -euo pipefail
image="${1:?usage: image-contents.sh <image>}"
# The variables in the script belong to the shell and to dpkg-query in the image.
# shellcheck disable=SC2016
docker run --rm --network none --entrypoint sh "$image" -euc '
  . /etc/os-release
  printf "distro\t%s-%s\n" "$ID" "$VERSION_ID"
  printf "architecture\t%s\n" "$(dpkg --print-architecture)"
  dpkg-query --show --showformat "\${Package}\t\${Version}\t\${Architecture}\n"
'
