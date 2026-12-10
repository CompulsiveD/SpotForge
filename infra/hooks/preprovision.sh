#!/bin/sh
set -eu

command -v az >/dev/null 2>&1 || {
  echo 'Azure CLI is required. Install az and run az login before azd up.' >&2
  exit 1
}
if ! az account show --output none --only-show-errors >/dev/null 2>&1; then
  echo 'Azure CLI is not logged in. Run az login (azd auth login alone is not sufficient), then retry azd up.' >&2
  exit 1
fi
subscription=${AZURE_SUBSCRIPTION_ID:-}
if [ -z "$subscription" ]; then
  subscription=$(azd env get-value AZURE_SUBSCRIPTION_ID) || {
    echo 'Set AZURE_SUBSCRIPTION_ID in your azd environment before provisioning.' >&2
    exit 1
  }
fi
subscription=$(printf '%s' "$subscription" | tr -d '\r')
if ! az account set --subscription "$subscription" --only-show-errors; then
  echo "Azure CLI cannot access subscription $subscription. Run az login with an account that can access this subscription." >&2
  exit 1
fi

for name in LAB_PIN AUTH_SECRET PROXY_SHARED_SECRET; do
  existing=$(azd env get-value "$name" 2>/dev/null) || existing=''
  existing=$(printf '%s' "$existing" | tr -d '\r')
  [ -z "$existing" ] || continue
  if [ "$name" = LAB_PIN ]; then
    random=$(od -An -N4 -tu4 /dev/urandom | tr -d '[:space:]')
    [ -n "$random" ] || { echo 'Could not generate PIN.' >&2; exit 1; }
    value=$(printf '%08d' "$((random % 100000000))")
  else
    value=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
    [ "${#value}" -eq 64 ] || { echo 'Could not generate secret.' >&2; exit 1; }
  fi
  azd env set "$name" "$value"
  printf 'Initialized %s (preserved on future runs).\n' "$name"
done

# Container Insights is used by runtime AKS clusters. NAP is GA; no preview flag is required.
for provider in Microsoft.App Microsoft.ContainerService Microsoft.ContainerRegistry \
  Microsoft.DocumentDB Microsoft.OperationalInsights Microsoft.ManagedIdentity \
  Microsoft.Storage Microsoft.Compute Microsoft.Insights Microsoft.OperationsManagement; do
  state=$(az provider show --namespace "$provider" --subscription "$subscription" \
    --query registrationState --output tsv --only-show-errors)
  state=$(printf '%s' "$state" | tr -d '\r')
  [ "$state" != Registered ] || continue
  printf 'Registering %s and waiting until ready...\n' "$provider"
  az provider register --namespace "$provider" --subscription "$subscription" --wait --only-show-errors
done
