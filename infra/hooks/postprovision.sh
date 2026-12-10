#!/bin/sh
set -eu

registry=${AZURE_CONTAINER_REGISTRY_NAME:-}
if [ -z "$registry" ]; then
  registry=$(azd env get-value AZURE_CONTAINER_REGISTRY_NAME)
fi
registry=$(printf '%s' "$registry" | tr -d '\r')
[ -n "$registry" ] || { echo 'AZURE_CONTAINER_REGISTRY_NAME is empty. Provision infrastructure first.' >&2; exit 1; }
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"

tags=$(az acr repository show-tags -r "$registry" --repository spotforge-worker \
  --output tsv --only-show-errors 2>/dev/null) || tags=''
tags=$(printf '%s' "$tags" | tr -d '\r')
has_tag() {
  printf '%s\n' "$tags" | tr '\t' '\n' | grep -Fx "$1" >/dev/null
}

built_cpu=false
if [ "${SPOTFORGE_REBUILD_WORKER:-false}" = true ] || ! has_tag v1; then
  echo 'Building CPU worker images concurrently in ACR (amd64 + arm64)...'
  az acr build -r "$registry" --platform linux/amd64 -t spotforge-worker:v1-amd64 src/worker &
  amd64_pid=$!
  az acr build -r "$registry" --platform linux/arm64 -t spotforge-worker:v1-arm64 src/worker &
  arm64_pid=$!
  # Always wait for both builds, even if the first fails.
  status=0
  wait "$amd64_pid" || status=1
  wait "$arm64_pid" || status=1
  [ "$status" -eq 0 ] || { echo 'Worker architecture build failed; manifest not published.' >&2; exit 1; }
  echo 'Publishing the worker v1 multi-architecture manifest...'
  az acr run -r "$registry" --file multiarch-manifest.acr.yaml --set tag=v1 src/worker
  built_cpu=true
else
  echo 'Worker v1 already exists; skipping CPU builds. Set SPOTFORGE_REBUILD_WORKER=true to rebuild.'
fi

if [ "${SPOTFORGE_BUILD_CUDA:-false}" = true ]; then
  if [ "${SPOTFORGE_REBUILD_WORKER:-false}" = true ] || ! has_tag v1-cuda; then
    echo 'Building the optional CUDA worker (linux/amd64)...'
    az acr build -r "$registry" --platform linux/amd64 -t spotforge-worker:v1-cuda -f src/worker/Dockerfile.cuda src/worker
  else
    echo 'Worker v1-cuda already exists; set SPOTFORGE_REBUILD_WORKER=true to rebuild.'
  fi

fi

if [ "$built_cpu" = false ]; then
  echo 'Waiting 60 seconds for registry AcrPull role propagation before app deployment...'
  sleep 60
fi
