#!/usr/bin/env bash
# Fetches container images before anything uses them, with a second chance:
#   pull-images.sh <image@sha256:digest | file that names such images> ...
#
# Why: on 2026-12-24 Docker Hub answered one request with a web page ("Just a moment...") in place
# of the image, and a pull request was red without a test having run. `docker run` and `docker build`
# ask once.
#
# Only the fetching is repeated, with pauses and an end: four tries for an image, 200 seconds for all
# of them together, so that a step with a limit of five minutes can still start a server. The start
# of a container and a test are never repeated: they come afterwards, with the image that is here
# (`docker run --pull=never`). When the registry stays away, this fails and says so.
#
# An image is named by its digest, so no try can bring another content. An image that is here
# already is not asked for again. A file gives every image it names by digest: a Dockerfile its base
# images, a program the ones it starts.
set -euo pipefail

pauses=(10 20 40)
total=200
per_try=90

name='([a-z0-9]([a-z0-9._-]*[a-z0-9])?(:[0-9]+)?/)*[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:[A-Za-z0-9_][A-Za-z0-9._-]*)?@sha256:[0-9a-f]{64}'
images=()
for argument in "$@"; do
  if [ -f "$argument" ]; then
    found="$(grep -oE "$name" "$argument" | sort -u)" || {
      echo "::error::pull-images.sh: $argument names no image by digest" >&2
      exit 2
    }
    mapfile -t -O "${#images[@]}" images <<<"$found"
  elif [[ "$argument" =~ ^$name$ ]]; then
    images+=("$argument")
  else
    echo "::error::pull-images.sh: neither a file nor an image with a digest: $argument" >&2
    exit 2
  fi
done
if [ "${#images[@]}" = 0 ]; then
  echo "usage: pull-images.sh <image@sha256:digest | file that names such images> ..." >&2
  exit 2
fi

fetch() { # <image>
  local image="$1" try=0 left output status
  while true; do
    try=$((try + 1))
    left=$((total - SECONDS))
    # `timeout 0` would be no limit at all.
    if [ "$left" -lt 1 ]; then
      echo "::error::no time was left to fetch $image, no test has run: $total s are over" >&2
      exit 1
    fi
    status=0
    output="$(timeout --kill-after=5 "$((left < per_try ? left : per_try))" docker pull --quiet "$image" 2>&1)" || status=$?
    if [ "$status" = 0 ]; then
      echo "fetched $image" >&2
      return
    fi
    # The answer can be a whole web page.
    output="$(printf '%s' "$output" | tr -s '[:space:]' ' ' | cut -c1-300)"
    if [ "$status" = 124 ] || [ "$status" = 137 ]; then output="not done in time. $output"; fi
    if [ "$try" -gt "${#pauses[@]}" ] || [ $((SECONDS + pauses[try - 1])) -ge "$total" ]; then
      echo "::error::$image could not be fetched in $try tries, no test has run: $output" >&2
      exit 1
    fi
    echo "::warning::try $try to fetch $image failed, again in ${pauses[try - 1]} s: $output" >&2
    sleep "${pauses[try - 1]}"
  done
}

for image in "${images[@]}"; do
  if docker image inspect "$image" >/dev/null 2>&1; then continue; fi
  fetch "$image"
done
