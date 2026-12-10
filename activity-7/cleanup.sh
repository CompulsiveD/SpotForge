#!/usr/bin/env bash
# Bash: bash activity-7/cleanup.sh [--suffix ab12 --subscription <guid>] [--force]
# Primary teardown: azd down --purge --force. This script is a backstop.
# Requires complete selected azd outputs, or an explicit legacy suffix AND subscription.
# --force never bypasses environment-tag checks. Never purges soft-deleted data.
set -euo pipefail

suffix=''
subscription=''
force=false
while (($#)); do
  case "$1" in
    --suffix)
      [[ $# -ge 2 ]] || { echo '--suffix requires a value' >&2; exit 2; }
      suffix=$2; shift 2 ;;
    --subscription)
      [[ $# -ge 2 ]] || { echo '--subscription requires a value' >&2; exit 2; }
      subscription=$2; shift 2 ;;
    --force) force=true; shift ;;
    --help|-h)
      echo 'Usage: cleanup.sh [--suffix ab12 --subscription <guid>] [--force]'
      exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

azd_values=''
azd_value() {
  printf '%s\n' "$azd_values" | sed -n "s/^$1=//p" | tr -d '\r' | sed 's/^"//;s/"$//'
}
azd_mode=false
if [[ -z "$suffix" && -z "$subscription" ]]; then
  azd_mode=true
  command -v azd >/dev/null 2>&1 || {
    echo 'No selected azd environment. Legacy cleanup requires both --suffix and --subscription.' >&2; exit 2;
  }
  azd_values=$(azd env get-values 2>/dev/null) || {
    echo 'Could not read selected azd environment; refusing cleanup. Legacy cleanup requires explicit --suffix and --subscription.' >&2; exit 2;
  }
  for key in AZURE_ENV_NAME SPOTFORGE_SUFFIX AZURE_RESOURCE_GROUP SPOTFORGE_COMPUTE_RG AZURE_SUBSCRIPTION_ID; do
    [[ -n "$(azd_value "$key")" ]] || {
      echo "Selected azd environment is missing $key; refusing cleanup. Restore outputs or supply explicit --suffix and --subscription." >&2; exit 2;
    }
  done
  suffix=$(azd_value SPOTFORGE_SUFFIX)
  subscription=$(azd_value AZURE_SUBSCRIPTION_ID)
elif [[ -z "$suffix" || -z "$subscription" ]]; then
  echo 'Legacy cleanup requires both --suffix and --subscription; no values are inferred.' >&2
  exit 2
fi
suffix=${suffix//$'\r'/}
[[ "$suffix" =~ ^[a-z0-9]{4}$ ]] || { echo 'Suffix must be exactly four lowercase letters/digits.' >&2; exit 2; }
[[ "$subscription" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ &&
   "$subscription" != 00000000-0000-0000-0000-000000000000 ]] || {
  echo 'Subscription must be an explicit non-zero subscription GUID.' >&2; exit 2;
}

control_rg="rg-spotforge-$suffix"
compute_rg="rg-spotforge-compute-$suffix"
azd_control_rg=$(azd_value AZURE_RESOURCE_GROUP)
azd_compute_rg=$(azd_value SPOTFORGE_COMPUTE_RG)
control_rg=${azd_control_rg:-$control_rg}
compute_rg=${azd_compute_rg:-$compute_rg}
[[ "$control_rg" == "rg-spotforge-$suffix" && "$compute_rg" == "rg-spotforge-compute-$suffix" ]] || {
  echo 'azd resource group names do not match SPOTFORGE_SUFFIX; refusing cleanup.' >&2
  exit 2
}
worker="spotforge-worker-$suffix"
account_subscription=$(az account show --subscription "$subscription" --query id -o tsv --only-show-errors)
account_subscription=${account_subscription//$'\r'/}
[[ "${account_subscription,,}" == "${subscription,,}" ]] || {
  echo 'Azure CLI returned a different subscription; refusing cleanup.' >&2; exit 2;
}
az_args=(--subscription "$subscription" --only-show-errors)
compute_exists=$(az group exists --name "$compute_rg" "${az_args[@]}" -o tsv)
compute_exists=${compute_exists//$'\r'/}
control_exists=$(az group exists --name "$control_rg" "${az_args[@]}" -o tsv)
control_exists=${control_exists//$'\r'/}
if $azd_mode; then
  selected_env=$(azd_value AZURE_ENV_NAME)
  # Validate every existing group BEFORE deleting any cluster, credential, or group.
  for group in "$compute_rg" "$control_rg"; do
    [[ "$group" != "$compute_rg" || "$compute_exists" == true ]] || continue
    [[ "$group" != "$control_rg" || "$control_exists" == true ]] || continue
    tag=$(az group show --name "$group" "${az_args[@]}" --query 'tags."azd-env-name"' -o tsv)
    tag=${tag//$'\r'/}
    [[ "$tag" == "$selected_env" ]] || {
      echo "Resource group $group does not carry azd-env-name=$selected_env; refusing ALL cleanup." >&2; exit 2;
    }
  done
fi
printf 'Subscription: %s\nDELETE entire resource groups: %s and %s\n' "$subscription" "$compute_rg" "$control_rg"
echo 'This permanently removes the lab and ALL resources inside those groups, not just tagged clusters.'
if ! $force; then
  read -r -p "Type $suffix to confirm: " confirmation || { echo 'Cancelled.'; exit 1; }
  [[ "$confirmation" == "$suffix" ]] || { echo 'Cancelled.'; exit 1; }
fi

if [[ "$compute_exists" == 'true' ]]; then
  clusters=$(az aks list --resource-group "$compute_rg" "${az_args[@]}" \
    --query "[?tags.\"spotforge-managed\"=='true'].name" -o tsv)
  while IFS= read -r cluster; do
    cluster=${cluster%$'\r'}
    [[ -n "$cluster" ]] || continue
    printf 'Deleting managed AKS cluster: %s\n' "$cluster"
    az aks delete --resource-group "$compute_rg" --name "$cluster" --yes "${az_args[@]}"
  done <<< "$clusters"
fi

if [[ "$control_exists" == 'true' ]]; then
  identity=$(az identity list --resource-group "$control_rg" "${az_args[@]}" \
    --query "[?name=='$worker'].name" -o tsv)
  if [[ -n "$identity" ]]; then
    credentials=$(az identity federated-credential list --resource-group "$control_rg" \
      --identity-name "$worker" "${az_args[@]}" --query "[?starts_with(name, 'sf-')].name" -o tsv)
    while IFS= read -r credential; do
      credential=${credential%$'\r'}
      [[ "$credential" == sf-* ]] || continue
      printf 'Deleting worker federated credential: %s\n' "$credential"
      az identity federated-credential delete --resource-group "$control_rg" \
        --identity-name "$worker" --name "$credential" --yes "${az_args[@]}"
    done <<< "$credentials"
  fi
fi

if [[ "$compute_exists" == 'true' ]]; then
  az group delete --name "$compute_rg" --yes "${az_args[@]}"
fi
if [[ "$control_exists" == 'true' ]]; then
  az group delete --name "$control_rg" --yes "${az_args[@]}"
fi
echo 'SpotForge resource-group cleanup complete. No purge or subscription-level deletion performed.'
