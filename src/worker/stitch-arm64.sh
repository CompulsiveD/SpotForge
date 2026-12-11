#!/bin/sh
# Used by arm64-stitch.acr.yaml (runs in the `docker` CLI image inside ACR Tasks).
# Usage: stitch-arm64.sh <registry> <tag> <arm64-marker-tag> [max-wait-minutes]
set -eu
registry=$1
tag=$2
marker=$3
max_minutes=${4:-420}
image="$registry/spotforge-worker"

echo "Waiting up to ${max_minutes} minutes for $image:$marker..."
elapsed=0
until docker manifest inspect -v "$image:$marker" >/tmp/arm64.json 2>/dev/null; do
  if [ "$elapsed" -ge "$max_minutes" ]; then
    echo "ERROR: $image:$marker did not appear; the arm64 build probably failed." >&2
    exit 1
  fi
  sleep 60
  elapsed=$((elapsed + 1))
done

if ! grep -Eq '"architecture": *"arm64"' /tmp/arm64.json; then
  echo "ERROR: $image:$marker is not an arm64 image:" >&2
  cat /tmp/arm64.json >&2
  exit 1
fi

docker manifest create "$image:$tag" "$image:$tag-amd64" "$image:$marker"
docker manifest push --purge "$image:$tag"
docker manifest inspect "$image:$tag"
