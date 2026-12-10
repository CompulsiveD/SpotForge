#!/bin/bash
# SpotForge portal-path image build (runs inside Microsoft.Resources/deploymentScripts, AzureCLI).
# Builds API, web and worker images in ACR from a Git context, mirroring infra/hooks/postprovision.sh.
set -euo pipefail

: "${ACR_NAME:?ACR_NAME is required}"
: "${RESOURCE_GROUP:?RESOURCE_GROUP is required}"
: "${SOURCE_REPO:?SOURCE_REPO is required}"
: "${SOURCE_REF:?SOURCE_REF is required}"
: "${IMAGE_TAG:?IMAGE_TAG is required}"
BUILD_CUDA=${BUILD_CUDA:-false}
SUBSCRIPTION_ID=${SUBSCRIPTION_ID:-}
PROVIDER_NAMESPACES=${PROVIDER_NAMESPACES:-Microsoft.ContainerService Microsoft.Compute Microsoft.Insights Microsoft.OperationsManagement Microsoft.ContainerInstance Microsoft.Network}
RBAC_ATTEMPTS=${RBAC_ATTEMPTS:-20}
RBAC_DELAY_SECONDS=${RBAC_DELAY_SECONDS:-30}
PROVIDER_WAIT_SECONDS=${PROVIDER_WAIT_SECONDS:-900}

log_dir="$PWD/spotforge-build-logs"
mkdir -p "$log_dir"

if [ -n "$SUBSCRIPTION_ID" ]; then
  az account set --subscription "$SUBSCRIPTION_ID" --only-show-errors || true
fi

# Git context "<repo>#<ref>:<folder>": the folder is the build context, so -f/--file are relative to it.
ctx() {
  printf '%s#%s:%s' "$SOURCE_REPO" "$SOURCE_REF" "$1"
}

is_rbac_error() {
  grep -Eqi 'AuthorizationFailed|does not have authorization|AuthorizationPermissionMismatch|InvalidAuthenticationToken' "$1"
}

# run_logged <name> <command...>: logs to a file, retries only on RBAC-propagation errors.
run_logged() {
  local name=$1
  shift
  local log="$log_dir/$name.log"
  local attempt=1
  while :; do
    if "$@" >"$log" 2>&1; then
      echo "[$name] succeeded"
      return 0
    fi
    if [ "$attempt" -lt "$RBAC_ATTEMPTS" ] && is_rbac_error "$log"; then
      echo "[$name] permission not effective yet (attempt $attempt/$RBAC_ATTEMPTS); retrying in ${RBAC_DELAY_SECONDS}s..."
      attempt=$((attempt + 1))
      sleep "$RBAC_DELAY_SECONDS"
      continue
    fi
    echo "[$name] FAILED. Log follows:" >&2
    cat "$log" >&2
    return 1
  done
}

echo "Source: $SOURCE_REPO (ref $SOURCE_REF); registry: $ACR_NAME; image tag: $IMAGE_TAG; CUDA: $BUILD_CUDA"

# 1. Request runtime provider registration (asynchronous; polled in step 3).
for ns in $PROVIDER_NAMESPACES; do
  run_logged "register-$ns" az provider register --namespace "$ns" --only-show-errors
done

# Wait until the ACR-scoped Contributor assignment is effective before starting builds.
run_logged acr-access az acr show -n "$ACR_NAME" -g "$RESOURCE_GROUP" --query loginServer -o tsv --only-show-errors

# 2. Build every image concurrently from the Git context.
names=()
pids=()
start() {
  local name=$1
  shift
  run_logged "$name" "$@" &
  names+=("$name")
  pids+=("$!")
}

start api az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/amd64 \
  -t "spotforge-api:$IMAGE_TAG" --only-show-errors "$(ctx src/api)"
start web az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/amd64 \
  -t "spotforge-web:$IMAGE_TAG" --only-show-errors "$(ctx src/web)"
start worker-amd64 az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/amd64 \
  -t spotforge-worker:v1-amd64 --only-show-errors "$(ctx src/worker)"
start worker-arm64 az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/arm64 \
  -t spotforge-worker:v1-arm64 --only-show-errors "$(ctx src/worker)"
if [ "$BUILD_CUDA" = true ]; then
  start worker-cuda az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/amd64 \
    -t spotforge-worker:v1-cuda -f Dockerfile.cuda --only-show-errors "$(ctx src/worker)"
fi

# Always wait for every build, even after one fails.
status=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "Build '${names[$i]}' failed." >&2
    status=1
  fi
done
[ "$status" -eq 0 ] || { echo 'One or more image builds failed; worker manifest not published.' >&2; exit 1; }

echo 'Publishing the worker v1 multi-architecture manifest...'
run_logged worker-manifest az acr run -r "$ACR_NAME" -g "$RESOURCE_GROUP" \
  --file multiarch-manifest.acr.yaml --set tag=v1 --only-show-errors "$(ctx src/worker)"

for f in "$log_dir"/*.log; do
  echo "===== $(basename "$f") ====="
  tail -n 40 "$f"
done

# 3. Bounded wait for provider registration; registration continues in Azure if this times out.
deadline=$(( $(date +%s) + PROVIDER_WAIT_SECONDS ))
for ns in $PROVIDER_NAMESPACES; do
  while :; do
    state=$(az provider show --namespace "$ns" --query registrationState -o tsv --only-show-errors 2>/dev/null || echo Unknown)
    if [ "$state" = Registered ]; then
      echo "$ns: Registered"
      break
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "WARNING: $ns is still '$state'; registration continues in the background." >&2
      break
    fi
    sleep 15
  done
done

# 4. Deployment outputs.
login_server=$(az acr show -n "$ACR_NAME" -g "$RESOURCE_GROUP" --query loginServer -o tsv --only-show-errors)
cuda_image=''
if [ "$BUILD_CUDA" = true ]; then
  cuda_image="$login_server/spotforge-worker:v1-cuda"
fi
jq -n \
  --arg api "$login_server/spotforge-api:$IMAGE_TAG" \
  --arg web "$login_server/spotforge-web:$IMAGE_TAG" \
  --arg worker "$login_server/spotforge-worker:v1" \
  --arg cuda "$cuda_image" \
  '{apiImage: $api, webImage: $web, workerImage: $worker, cudaWorkerImage: $cuda}' >"$AZ_SCRIPTS_OUTPUT_PATH"
echo 'SpotForge images built successfully.'
