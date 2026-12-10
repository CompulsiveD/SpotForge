# SpotForge deployment reference

The workshop path is in [Activity 1](activity-1/README.md). This page is the reference for both deployment paths:

1. [Deploy to Azure button](#1-deploy-to-azure-button) — portal form, no local tools (the workshop default).
2. [azd developer path](#2-azd-developer-path) — `azd up` from a clone, for changing code.

## How it fits together

![SpotForge architecture](docs/architecture.svg)

Deep dive: [docs/architecture-detailed.svg](docs/architecture-detailed.svg).

Going to production? [docs/architecture-production-reference.svg](docs/architecture-production-reference.svg) shows a network-hardened target: Front Door Premium + WAF, an internal VNet-integrated Container Apps environment, private endpoints for Cosmos, Storage, ACR (Premium), Key Vault and Azure Monitor, hub firewall egress, and Spot VNets peered to the hub. The workshop does **not** deploy it.

| Concept | Detail |
| --- | --- |
| Control resource group | `rg-spotforge-<sfx>`: Container Apps (web public, API internal), ACR, Storage, Cosmos DB (serverless), Log Analytics, five user-assigned identities (`spotforge-{control,aks,kubelet,worker,web}-<sfx>`; `web` is AcrPull-only); button path also `spotforge-deploy-<sfx>` and a deployment script |
| Compute resource group | `rg-spotforge-compute-<sfx>`: empty until a job launches; holds each ephemeral AKS cluster |
| Suffix `<sfx>` | 4 characters from a hash of subscription, environment (workshop) name and location — same inputs give the same names |
| Auth | Lab PIN (default) → signed 12-hour bearer token; or EasyAuth (Entra) |
| Template | `infra/main.bicep` (subscription scope) is the single source; `infra/azuredeploy.json` is its compiled ARM form used by the button |

Prerequisites for both paths: subscription **Owner** (or Contributor + User Access Administrator) — the template creates role assignments. Spot vCPU quota (`lowPriorityCores`) in at least one region is needed to run jobs. Button path only: `Microsoft.ContainerInstance` must be registered before you click (deployment scripts run on ACI) — Portal → Subscriptions → Resource providers, or `az provider register -n Microsoft.ContainerInstance --wait`.

## 1. Deploy to Azure button

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#view/Microsoft_Azure_CreateUIDef/CustomDeploymentBlade/uri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.json/uiFormDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.portal.json)

Opens the portal **Custom deployment** blade with `infra/azuredeploy.json` (template) and `infra/azuredeploy.portal.json` (form). Needs only a browser. Takes ~20–30 minutes.

### Form fields

| Tab | Field | Template parameter | Default / rules |
| --- | --- | --- | --- |
| Basics | Subscription | deployment scope | — |
| Basics | Region | `location` | Regions offering Container Apps; places the control plane only |
| Basics | Workshop name | `environmentName` | `spotforge`; `^[a-z0-9-]{3,20}$`; also tagged as `azd-env-name` on both resource groups |
| Basics | Lab PIN (+ confirm) | `labPin` | Required, 6–12 digits |
| Workshop settings | Hugging Face token | `hfToken` | Optional; Container App secret |
| Workshop settings | Candidate regions | `candidateRegions` | Optional; comma-separated, no spaces; empty = built-in list |
| Workshop settings | Max cluster TTL (minutes) | `maxClusterTtlMinutes` | `120` |
| Advanced | Build CUDA worker | `buildCudaWorker` | `false` |
| Advanced | Source repo URL | `sourceRepoUrl` | `https://github.com/CompulsiveD/SpotForge.git` |
| Advanced | Source ref | `sourceRef` | `main` (branch, tag or commit) |
| Advanced | Entra sign-in section | `enableEasyAuth`, `authMode`, `entraClientId`, `entraClientSecret`, `allowedPrincipalId` | Off; fields appear only when enabled — see [EasyAuth](#easyauth-optional) |

Not on the form: `authSecret` and `proxySharedSecret` (generated fresh on every deployment), `schedulerIntervalSeconds` / `reaperIntervalSeconds` (`300`), `deployImagesFromSource` (`true`), `imageTag` (UTC timestamp), `principalId` / `principalType` / `apiExists` / `webExists` (defaults).

### What the button path adds

With `deployImagesFromSource=true` the template creates, in `rg-spotforge-<sfx>`:

- Identity `spotforge-deploy-<sfx>` with **Contributor on the ACR** and a subscription-scope custom role **SpotForge Provider Registrar (&lt;subscription-id&gt;)** (only `register/action` for ContainerService, Compute, Insights, OperationsManagement, ContainerInstance, Network, plus provider read).
- A `Microsoft.Resources/deploymentScripts` (Azure CLI) that registers those providers and builds in ACR from `<sourceRepoUrl>#<sourceRef>`: `spotforge-api:<imageTag>`, `spotforge-web:<imageTag>`, `spotforge-worker:v1` (amd64; the **arm64** image is built in the background afterwards and merged into `v1` when done — see `SPOTFORGE_ARM64_BUILD_RUN_ID`) and optionally `spotforge-worker:v1-cuda`. The apps deploy with those images once it finishes. The script resource is retained on failure (logs) and removed automatically ~2 hours after it runs.

### Outputs

The deployment's **Outputs** tab has the same values azd stores (table under [Environment variables](#environment-variables)): `SPOTFORGE_WEB_URL`, `SPOTFORGE_SUFFIX`, `AZURE_RESOURCE_GROUP`, … Find them later in **Subscriptions** → **Deployments**, or:

```bash
az deployment sub list --query "[].{name:name, state:properties.provisioningState, time:properties.timestamp}" -o table
az deployment sub show -n <deployment-name> --query properties.outputs -o json
```

The PIN is the one entered in the form; it is not an output.

### Redeploying

Run the button again (or the CLI below) with the **same subscription, region and workshop name** — that keeps the same `<sfx>` and updates the existing resources in place. Every redeploy:

- regenerates `authSecret` / `proxySharedSecret`, so **everyone is signed out** and must unlock again;
- rebuilds the api/web images (new `imageTag`) and the worker — another ~20 minutes;
- resets any parameter you don't pass back to its default (re-enter the HF token, candidate regions, CUDA, EasyAuth fields).

## 2. azd developer path

Extra prerequisites: `azd` ≥ 1.10, Azure CLI ≥ 2.60 (`az login` **and** `azd auth login`), git, and on Windows **PowerShell 7 (`pwsh`)** — azd hooks run with `pwsh`; Windows PowerShell 5.1 is not enough (`winget install Microsoft.PowerShell`). Works in Cloud Shell and Codespaces.

### `azd up` flow

1. Prompts for environment name, subscription, location.
2. `preprovision` hook: generates `LAB_PIN`, `AUTH_SECRET`, `PROXY_SHARED_SECRET` (once; never rotated), registers providers, checks `az` login.
3. Provision both resource groups and all resources from `infra/main.bicep` + `infra/modules/` (`infra/main.parameters.json` passes `deployImagesFromSource=false`, so no deployment script or deploy identity).
4. `postprovision` hook: builds `spotforge-worker:v1` with `az acr build` (amd64 + arm64 manifest, ~10–20 min; skipped if the tag exists; optional CUDA build).
5. Deploy `api` and `web` (remote ACR build, no local Docker).
6. `postdeploy` hook prints the URL and PIN.

### Environment variables

View with `azd env get-values` (contains secrets). Set with `azd env set NAME value`.

#### Generated (do not edit)

| Name | Purpose |
| --- | --- |
| `LAB_PIN` | UI unlock PIN — `azd env get-value LAB_PIN` |
| `AUTH_SECRET` | Signs bearer tokens |
| `PROXY_SHARED_SECRET` | Shared secret between nginx and the API |

#### Optional inputs

| Name | Effect |
| --- | --- |
| `HF_TOKEN` | Hugging Face token for gated models (Container App secret; never returned by the API) |
| `SPOTFORGE_BUILD_CUDA=true` | Also build the CUDA worker image (NVIDIA GPU architecture) |
| `SPOTFORGE_REBUILD_WORKER=true` | Force rebuilding the worker image |
| `SPOTFORGE_AUTH_MODE` | `pin` (default) or `easyauth`; `easyauth` has the same effect as `SPOTFORGE_EASYAUTH=true` and needs the same inputs — see [EasyAuth](#easyauth-optional) |
| `SPOTFORGE_EASYAUTH=true`, `SPOTFORGE_ENTRA_CLIENT_ID`, `SPOTFORGE_ENTRA_CLIENT_SECRET`, `SPOTFORGE_ALLOWED_PRINCIPAL_ID` | Advanced: Entra sign-in (below) |

#### Outputs

Same names on the button path's deployment **Outputs** tab.

| Name | Meaning |
| --- | --- |
| `AZURE_RESOURCE_GROUP` | `rg-spotforge-<sfx>` |
| `SPOTFORGE_COMPUTE_RG` | `rg-spotforge-compute-<sfx>` |
| `SPOTFORGE_SUFFIX` | `<sfx>` |
| `SPOTFORGE_WEB_URL` | Public URL |
| `SPOTFORGE_API_APP_NAME`, `SPOTFORGE_WEB_APP_NAME` | Container App names |
| `AZURE_CONTAINER_REGISTRY_NAME`, `AZURE_CONTAINER_REGISTRY_ENDPOINT` | ACR |
| `AZURE_COSMOS_ACCOUNT_NAME`, `AZURE_STORAGE_ACCOUNT_NAME` | Data accounts |
| `SPOTFORGE_LOG_ANALYTICS_WORKSPACE_ID` | Logs |
| `SPOTFORGE_{CONTROL,AKS,KUBELET,WORKER}_IDENTITY_CLIENT_ID` | Managed-identity client IDs |

### Common operations (azd)

| Task | Command |
| --- | --- |
| Redeploy API / web | `azd deploy api` / `azd deploy web` |
| Reapply infrastructure | `azd provision` |
| Rebuild the worker | `azd env set SPOTFORGE_REBUILD_WORKER true` then `azd hooks run postprovision` |
| Retry a failed worker build | `azd hooks run postprovision` |
| Add an HF token | `azd env set HF_TOKEN "<token>"` then `azd provision` |
| API logs | `az containerapp logs show -g "$(azd env get-value AZURE_RESOURCE_GROUP)" -n "$(azd env get-value SPOTFORGE_API_APP_NAME)" --follow` |

## Settings and tuning

Don't rely on editing Container App env vars directly for persistent changes; the next deployment overwrites them.

| Template parameter | azd setting | API env var | Default | On the form? |
| --- | --- | --- | --- | --- |
| `candidateRegions` | `SPOTFORGE_CANDIDATE_REGIONS` | `CANDIDATE_REGIONS` | empty = omitted, built-in region list | Workshop settings |
| `maxClusterTtlMinutes` | `SPOTFORGE_MAX_CLUSTER_TTL_MINUTES` | `MAX_CLUSTER_TTL_MINUTES` | `120` | Workshop settings |
| `schedulerIntervalSeconds` | `SPOTFORGE_SCHEDULER_INTERVAL_SECONDS` | `SCHEDULER_INTERVAL_SECONDS` | `300` | CLI only |
| `reaperIntervalSeconds` | `SPOTFORGE_REAPER_INTERVAL_SECONDS` | `REAPER_INTERVAL_SECONDS` | `300` | CLI only |
| `hfToken` | `HF_TOKEN` | `HF_TOKEN` (secret) | empty | Workshop settings |

**Button path:** run the button form again with the new values (same subscription, region, workshop name), or deploy the template from the CLI — pass every non-default value again (see [Redeploying](#redeploying)):

```bash
az deployment sub create -l <region> -n spotforge-$(date +%Y%m%d%H%M) \
  --template-uri https://raw.githubusercontent.com/CompulsiveD/SpotForge/main/infra/azuredeploy.json \
  --parameters environmentName=<workshop-name> labPin=<pin> maxClusterTtlMinutes=15 schedulerIntervalSeconds=60
```

(PowerShell: use `` ` `` for line continuation and `-n "spotforge-$(Get-Date -Format yyyyMMddHHmm)"`.)

Quick, temporary override for a drill (no rebuild; reset by the next deployment): `az containerapp update -g rg-spotforge-<sfx> -n spotforge-api-<sfx> --set-env-vars MAX_CLUSTER_TTL_MINUTES=15` (same for `SCHEDULER_INTERVAL_SECONDS`, `REAPER_INTERVAL_SECONDS`, `CANDIDATE_REGIONS`).

**azd path:** `azd env set <NAME> <value>`, then `azd provision`.

`WORKER_IMAGE` / `WORKER_IMAGE_CUDA` stay `spotforge-worker:v1` / `spotforge-worker:v1-cuda` (repo:tag); the API prefixes `ACR_LOGIN_SERVER`. Other runtime settings are in [docs/CONTRACTS.md](docs/CONTRACTS.md).

## EasyAuth (optional)

PIN mode is the default and is what the workshop uses. EasyAuth (Entra sign-in) needs **all four** inputs below; set them together.

| Form (Advanced → Entra sign-in) | Template parameter | azd setting | Value |
| --- | --- | --- | --- |
| Enable Entra sign-in | `enableEasyAuth` (`authMode`) | `SPOTFORGE_EASYAUTH` | `true` (setting `SPOTFORGE_AUTH_MODE=easyauth` instead has the same effect — either one enables EasyAuth) |
| Client ID | `entraClientId` | `SPOTFORGE_ENTRA_CLIENT_ID` | Client ID of your Entra app registration |
| Client secret | `entraClientSecret` | `SPOTFORGE_ENTRA_CLIENT_SECRET` | A client secret for that app (don't commit it) |
| Allowed principal | `allowedPrincipalId` | `SPOTFORGE_ALLOWED_PRINCIPAL_ID` | Your Entra **object ID**: `az ad signed-in-user show --query id -o tsv` (not the UPN) |

The template fails validation if EasyAuth is on and the client ID or allowed principal is missing or an all-zero placeholder, or the secret is empty.

1. Deploy once in PIN mode to get the URL (deployment **Outputs**, or `azd env get-value SPOTFORGE_WEB_URL`).
2. Create the app registration with redirect URI `<SPOTFORGE_WEB_URL>/.auth/login/aad/callback`, e.g. `az ad app create --display-name spotforge --web-redirect-uris "<web-url>/.auth/login/aad/callback"`, then add a client secret.
3. Button path: deploy again with the same Basics values and fill in **Advanced → Entra sign-in**. azd path:

   ```bash
   azd env set SPOTFORGE_EASYAUTH true
   azd env set SPOTFORGE_ENTRA_CLIENT_ID "<app-client-id>"
   azd env set SPOTFORGE_ENTRA_CLIENT_SECRET "<secret>"
   azd env set SPOTFORGE_ALLOWED_PRINCIPAL_ID "$(az ad signed-in-user show --query id -o tsv)"
   azd provision
   ```

4. In EasyAuth mode the `curl`/`Invoke-RestMethod` PIN-token examples in the activities don't apply — use the browser.

## Teardown

Cancel active runs first (the API owns cluster deletion). Find `<sfx>` from `rg-spotforge-<sfx>` (`az group list --query "[?starts_with(name,'rg-spotforge-')].name" -o tsv`).

| Path | Command |
| --- | --- |
| Button | `az group delete -n rg-spotforge-<sfx> --yes` and `az group delete -n rg-spotforge-compute-<sfx> --yes` (or delete both in the portal) |
| azd | `azd down --purge --force` (both resource groups, including ephemeral clusters) |
| Backstop (either) | `activity-7/cleanup.ps1 -Suffix <sfx> -SubscriptionId <sub>` / `cleanup.sh --suffix <sfx> --subscription <sub>` (azd: no arguments reads the environment) |

Subscription-scope role assignments and, on the button path, the custom role **SpotForge Provider Registrar** remain after the groups are gone. They're harmless; removal commands are in [Activity 7](activity-7/README.md#leftovers-at-subscription-scope).

## Changing the template

`infra/main.bicep` is the source of truth. After editing any Bicep, regenerate the button's ARM template and commit it — CI (`.github/workflows/validate-template.yml`) fails if `infra/azuredeploy.json` has drifted or the form references a parameter the template doesn't have:

```powershell
.\infra\scripts\build-azuredeploy.ps1
```

If you add a form field, add it to `infra/azuredeploy.portal.json` outputs with the exact parameter name. See [infra/README.md](infra/README.md).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `AuthorizationFailed` on role assignments | Need Owner or Contributor + User Access Administrator |
| Deployment script failed (button) | `rg-spotforge-<sfx>` → Deployment Script resource → **Logs**; then deploy again with the same Basics values |
| `MissingSubscriptionRegistration` for `Microsoft.ContainerInstance` (button, new subscription) | `az provider register -n Microsoft.ContainerInstance --wait` (Cloud Shell), then redeploy |
| Provider not registered (azd) | Wait and rerun `azd up`; or `az provider register -n Microsoft.ContainerService` (also Compute, App, OperationalInsights, ContainerRegistry, DocumentDB, ManagedIdentity, Storage, Network) |
| Container Insights/monitoring provider error | Also register `Microsoft.Insights` and `Microsoft.OperationsManagement` |
| Worker build failed (azd) | `azd hooks run postprovision` |
| `ImagePullBackOff` on workers | `az acr repository show-tags -n <acr> --repository spotforge-worker` must list `v1` |
| 403 right after provisioning | RBAC propagation, up to ~10 min |
| Signed out after a portal redeploy | Expected — the auth secrets are regenerated; unlock again |
| `429` on unlock | 5 attempts/min/IP; wait |
| `409 Only draft jobs can be launched` | Already launched; open it from Jobs |
| AKS pill grey | API missing AKS settings: check logs; redeploy (button) or `azd provision` + `azd deploy api` |
| Zero `lowPriorityCores` everywhere | Trial/sponsored subscriptions can't run Spot; arbitrage still works |
| Job stuck in *Deleting AKS* | Retried every 15 s; reaper is the backstop |
| Worker auth errors for 1–2 min | Federated-credential lag |
| Region capacity error on deploy | Button: pick another region (new `<sfx>`; delete the failed groups). azd: `azd down --purge --force`, set another location, `azd up` |

## Cost drivers

Ephemeral AKS (Spot workers + one regular system node + load balancer/public IP), two always-on Container App replicas, ACR, Cosmos (serverless), Storage and Log Analytics. To pause: cancel all runs, confirm `az aks list -g rg-spotforge-compute-<sfx>` is empty. Real numbers: Cost Management → Cost analysis, grouped by resource group.
