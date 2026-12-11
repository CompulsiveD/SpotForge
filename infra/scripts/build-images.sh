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

login_server=$(az acr show -n "$ACR_NAME" -g "$RESOURCE_GROUP" --query loginServer -o tsv --only-show-errors)

# queue_run <name> <az acr build|run args...>: queues with --no-wait (retrying RBAC errors) and prints the run ID.
# Runs are polled instead of log-streamed: a long stream can drop (AuthenticationFailed) while the run continues.
queue_run() {
  local name=$1
  shift
  # No --only-show-errors here: az prints "Queued a build with ID: <id>" as a warning.
  run_logged "$name-queue" "$@" --no-wait >/dev/null || return 1
  local run_id
  run_id=$(sed -n 's/.*Queued a [a-z]* with ID: *\([A-Za-z0-9]*\).*/\1/p' "$log_dir/$name-queue.log" | tail -n 1)
  [ -n "$run_id" ] || { echo "[$name] could not read the queued run ID:" >&2; cat "$log_dir/$name-queue.log" >&2; return 1; }
  echo "$run_id"
}

# wait_run <name> <run-id>: prints the run's terminal status; returns 0 only on Succeeded.
wait_run() {
  local name=$1 run_id=$2 status
  while :; do
    status=$(az acr task show-run -r "$ACR_NAME" -g "$RESOURCE_GROUP" --run-id "$run_id" --query status -o tsv --only-show-errors 2>/dev/null || echo Unknown)
    case "$status" in
      Succeeded) echo "[$name] run $run_id succeeded"; return 0 ;;
      Failed|Canceled|Error|Timeout)
        echo "[$name] run $run_id ended with status $status. Last log lines:" >&2
        az acr task logs -r "$ACR_NAME" -g "$RESOURCE_GROUP" --run-id "$run_id" --only-show-errors 2>&1 | tail -n 80 >&2 || true
        echo "$status" >"$log_dir/$name.status"
        return 1 ;;
    esac
    sleep 15
  done
}

# build <name> <az acr build args...>: one retry when the run times out or hits an agent error (not on Dockerfile failures).
build() {
  local name=$1
  shift
  local attempt run_id
  for attempt in 1 2; do
    rm -f "$log_dir/$name.status"
    run_id=$(queue_run "$name" az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --timeout 3600 "$@") || return 1
    echo "[$name] queued run $run_id (attempt $attempt)"
    wait_run "$name" "$run_id" && return 0
    case "$(cat "$log_dir/$name.status" 2>/dev/null)" in
      Timeout|Error|Canceled) [ "$attempt" -eq 1 ] && { echo "[$name] retrying once..."; continue; } ;;
    esac
    return 1
  done
  return 1
}

# 2. Build the images the deployment needs, concurrently from the Git context.
names=()
pids=()
start() {
  local name=$1
  shift
  build "$name" "$@" &
  names+=("$name")
  pids+=("$!")
}

start api --platform linux/amd64 -t "spotforge-api:$IMAGE_TAG" "$(ctx src/api)"
start web --platform linux/amd64 -t "spotforge-web:$IMAGE_TAG" "$(ctx src/web)"
start worker-amd64 --platform linux/amd64 -t spotforge-worker:v1-amd64 "$(ctx src/worker)"
if [ "$BUILD_CUDA" = true ]; then
  start worker-cuda --platform linux/amd64 -t spotforge-worker:v1-cuda -f Dockerfile.cuda "$(ctx src/worker)"
fi

# Always wait for every build, even after one fails.
status=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "Build '${names[$i]}' failed." >&2
    status=1
  fi
done
[ "$status" -eq 0 ] || { echo 'One or more image builds failed.' >&2; exit 1; }

# The worker tag the API uses starts as amd64-only, so x64 jobs work as soon as the deployment finishes.
echo 'Publishing spotforge-worker:v1 (amd64 for now)...'
run_logged worker-v1 az acr import -n "$ACR_NAME" -g "$RESOURCE_GROUP" \
  --source "$login_server/spotforge-worker:v1-amd64" --image spotforge-worker:v1 --force --only-show-errors

# arm64 runs in the background because ACR arm64 agents can queue for a long time. It must be a quick
# build: multi-step `az acr run` build steps use an amd64 daemon even with --platform linux/arm64.
# A second (amd64) run waits for this deployment's marker tag and then republishes v1 as an
# amd64 + arm64 manifest list. Track both with: az acr task list-runs -r <acr> -o table
arm64_marker="arm64-$IMAGE_TAG"
arm64_run=''
if arm64_run=$(queue_run worker-arm64 az acr build -r "$ACR_NAME" -g "$RESOURCE_GROUP" --platform linux/arm64 \
    --timeout 10800 -t spotforge-worker:v1-arm64 -t "spotforge-worker:$arm64_marker" "$(ctx src/worker)"); then
  echo "arm64 worker build queued in the background as ACR run $arm64_run."
  if stitch_run=$(queue_run worker-arm64-stitch az acr run -r "$ACR_NAME" -g "$RESOURCE_GROUP" --timeout 28800 \
      --file arm64-stitch.acr.yaml --set tag=v1 --set "marker=$arm64_marker" "$(ctx src/worker)"); then
    echo "Multi-arch publish of spotforge-worker:v1 queued as ACR run $stitch_run."
  else
    echo 'WARNING: could not queue the multi-arch publish of spotforge-worker:v1 (see activity-1 troubleshooting).' >&2
  fi
else
  echo 'WARNING: could not queue the background arm64 worker build; arm64 jobs need it (see activity-1 troubleshooting).' >&2
fi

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
cuda_image=''
if [ "$BUILD_CUDA" = true ]; then
  cuda_image="$login_server/spotforge-worker:v1-cuda"
fi
jq -n \
  --arg api "$login_server/spotforge-api:$IMAGE_TAG" \
  --arg web "$login_server/spotforge-web:$IMAGE_TAG" \
  --arg worker "$login_server/spotforge-worker:v1" \
  --arg cuda "$cuda_image" \
  --arg arm64 "$arm64_run" \
  '{apiImage: $api, webImage: $web, workerImage: $worker, cudaWorkerImage: $cuda, workerArm64RunId: $arm64}' >"$AZ_SCRIPTS_OUTPUT_PATH"
echo 'SpotForge images built successfully (arm64 worker continues in the background).'
