# Activity 1 — Deploy SpotForge to Azure

**Time:** ~40 minutes (20–30 of that is the image build — you can read ahead while it runs)
**Goal:** Put the whole SpotForge control plane in your subscription with one click. Activities 2–7 are scenarios you run in the deployed web app.

## What you'll learn

- How a keyless (managed identity) control plane is laid out in Azure.
- How a subscription-scope template with a portal form deploys two resource groups and builds container images in ACR (no local Docker).
- Where the Lab PIN comes from and how to unlock the UI.

## Choose your path

| Path | Use it when | You need |
| --- | --- | --- |
| **Option A — Deploy to Azure button** (default) | You're doing the workshop | A browser + the subscription below |
| **Option B — `azd` developer path** | You want to change the code and redeploy quickly | `azd`, Azure CLI, git, `pwsh` on Windows |

## Prerequisites

| Need | Check |
| --- | --- |
| Azure subscription with **Owner** (or Contributor + User Access Administrator) — the template creates role assignments | Portal → **Subscriptions** → your subscription → **Access control (IAM)** → **View my access** |
| **Spot vCPU quota** (`lowPriorityCores`) in at least one region — needed from Activity 2 on, not for the deploy itself | see [Spot quota](#spot-quota) |
| **Button path:** resource provider `Microsoft.ContainerInstance` registered — the image-build deployment script runs on it and can't register it for itself. Most subscriptions already have it; brand-new ones may not | Portal → **Subscriptions** → your subscription → **Resource providers** → search *ContainerInstance* → if not *Registered*, select it → **Register** (or Cloud Shell: `az provider register -n Microsoft.ContainerInstance --wait`) |
| *Optional:* [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) ≥ 2.60, or **Azure Cloud Shell** (already has it) — used for the sanity checks, the eviction drill (Activity 4) and teardown | `az version` |

You do **not** need Docker, Node.js or Python. Option B adds its own tools — see [Option B](#option-b--developer-path-azd).

## Option A — Deploy to Azure (default)

### 1. Open the form

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#view/Microsoft_Azure_CreateUIDef/CustomDeploymentBlade/uri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.json/uiFormDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.portal.json)

Click the button (Ctrl/Cmd-click to keep these instructions open) and sign in to the Azure portal. A **Custom deployment** form with three tabs opens.

### 2. Basics

| Field | What to enter |
| --- | --- |
| **Subscription** | The subscription where you're Owner |
| **Region** | Where the *control plane* goes; `eastus2` is the one we test with. The list only shows regions with Azure Container Apps. Spot clusters are placed per job by the app, not here |
| **Workshop name** | 3–20 lowercase letters, digits or hyphens, e.g. `spotforge-jay`. It feeds the resource-name suffix |
| **Lab PIN** | 6–12 digits you choose (and confirm). It unlocks the UI — **write it down**; the portal never shows it again |

The info box reminds you: Owner is required, it takes ~20–30 minutes, and two resource groups are created.

### 3. Workshop settings

All optional — the defaults are fine for a first pass.

| Field | When you want it |
| --- | --- |
| **Hugging Face token** | Gated Hugging Face models (Activity 6). Stored as a Container App secret, never returned by the API |
| **Candidate regions** | Comma-separated, no spaces (e.g. `eastus2,westus3`) to narrow the regions the arbitrage scans. Empty = built-in list |
| **Max cluster TTL (minutes)** | Hard lifetime of each Spot cluster (default `120`) — see Activity 7 |

### 4. Advanced

Leave as-is unless you know you need it.

| Field | Effect |
| --- | --- |
| **Build CUDA worker** | Also build the NVIDIA CUDA worker image (needed for the **NVIDIA GPU** architecture in Activity 6; adds build time) |
| **Source repo URL** / **Source ref** | The Git repo and branch/tag/commit the images are built from (default `https://github.com/CompulsiveD/SpotForge.git`, `main`). Change only to deploy your fork |
| **Entra sign-in** | Optional EasyAuth instead of the PIN; the extra fields appear when you enable it. Skip it for the workshop — see [EasyAuth in DEPLOYMENT_GUIDE.md](../DEPLOYMENT_GUIDE.md#easyauth-optional) |

### 5. Review + create

Click **Review + create**, wait for *Validation passed*, then **Create**.

| Phase | What it does | Typical time |
| --- | --- | --- |
| Infrastructure | Both resource groups, identities, role assignments, ACR, Cosmos, Storage, Log Analytics, Container Apps environment | 5–8 min |
| Deployment script | Registers resource providers, then builds `spotforge-api`, `spotforge-web` and the amd64 worker (`spotforge-worker:v1`; optional CUDA) **in ACR from GitHub**. The **arm64** worker keeps building in the background after the deployment finishes (often 30–90 min) | **10–20 min** |
| Apps | Rolls out the web and API Container Apps with the freshly built images | 2–4 min |

✅ **You should see** *Your deployment is complete* with a green check.

### 6. Get the URL

On the deployment page, open **Outputs** (left menu) and copy **`SPOTFORGE_WEB_URL`**. Also note **`SPOTFORGE_SUFFIX`** — the 4-character `<sfx>` in every resource name. Your PIN is the one you typed in the form.

Finding the outputs later:

- **Portal:** **Subscriptions** → your subscription → **Settings** → **Deployments** → the SpotForge deployment → **Outputs**.
- **CLI / Cloud Shell:**

  ```bash
  az deployment sub list --query "[].{name:name, state:properties.provisioningState, time:properties.timestamp}" -o table
  az deployment sub show -n <deployment-name> --query properties.outputs -o json
  ```

  (Look for `SPOTFORGE_WEB_URL` in the JSON; the CLI may change the case of the first letters of output names.)

Lost the suffix? It's the end of the control resource group name: `az group list --query "[?starts_with(name,'rg-spotforge-')].name" -o tsv`.

Continue at [Unlock the UI](#unlock-the-ui).

## Option B — Developer path (`azd`)

Extra prerequisites: [Azure Developer CLI](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) `azd` ≥ 1.10, Azure CLI ≥ 2.60, git, and on **Windows PowerShell 7 (`pwsh`)** — the azd hooks run with `pwsh`; Windows PowerShell 5.1 is not enough (`winget install Microsoft.PowerShell`). Works in Cloud Shell and Codespaces (use `azd auth login --use-device-code` there).

```bash
git clone https://github.com/CompulsiveD/SpotForge.git
cd SpotForge
azd auth login      # azd and az keep separate logins; the hooks use az
az login
azd up
```

`azd up` prompts for an **environment name** (e.g. `spotforge-jay`), **subscription** and **location** (`eastus2` is tested). Optional inputs can be set first with `azd env new <name>` + `azd env set` (`HF_TOKEN`, `SPOTFORGE_BUILD_CUDA=true`, tuning) — full list in [DEPLOYMENT_GUIDE.md](../DEPLOYMENT_GUIDE.md#environment-variables).

| Phase | What it does | Typical time |
| --- | --- | --- |
| `preprovision` hook | Generates `LAB_PIN`, `AUTH_SECRET`, `PROXY_SHARED_SECRET` (once, never rotated), registers providers, checks your `az` login | 1–2 min |
| provision | Creates both resource groups and every resource below | 5–8 min |
| `postprovision` hook | Builds `spotforge-worker:v1` (amd64 + arm64) with `az acr build`; skipped if the tag exists | **10–20 min** |
| deploy | Builds `api` and `web` in ACR and rolls out both Container Apps | 3–5 min |
| `postdeploy` hook | Prints the web URL and your PIN | seconds |

✅ **You should see** a `SpotForge is ready` banner with `Web: <url>` and `PIN: <digits>` (keep it private), then `SUCCESS: ...`.

Later: `azd env get-value SPOTFORGE_WEB_URL` and `azd env get-value LAB_PIN`. Change settings with `azd env set <NAME> <value>` then `azd provision` (see [DEPLOYMENT_GUIDE.md](../DEPLOYMENT_GUIDE.md#settings-and-tuning)).

## Unlock the UI

1. Open the URL in a browser.
2. Enter the PIN in the **Lab PIN** box and click **Unlock**.

✅ **You should see** the **⚡ SpotForge** navigation bar (**New run · Jobs · Benchmarks · Gallery**) and four capability pills at the right: **AKS**, **Arbitrage**, **NAP**, **HF token**. **AKS**, **Arbitrage** and **NAP** are green; **HF token** is grey unless you provided a Hugging Face token.

> Five wrong PINs in a minute give *Too many attempts* — wait a minute.

## Names for later activities

Later activities show `azd env get-value …` commands. On the button path there's no azd environment — use the resource names directly (they all derive from `<sfx>`). Set these once per shell:

Button path, Bash:

```bash
SFX=<sfx>    # from rg-spotforge-<sfx>
WEB_URL=<SPOTFORGE_WEB_URL from Outputs>; PIN=<your PIN>
RG=rg-spotforge-$SFX; CRG=rg-spotforge-compute-$SFX
API_APP=spotforge-api-$SFX; ACR=spotforgeacr$SFX; STORAGE=spotforge$SFX
```

Button path, PowerShell:

```powershell
$SFX = '<sfx>'
$WEB_URL = '<SPOTFORGE_WEB_URL>'; $PIN = '<your PIN>'
$RG = "rg-spotforge-$SFX"; $CRG = "rg-spotforge-compute-$SFX"
$API_APP = "spotforge-api-$SFX"; $ACR = "spotforgeacr$SFX"; $STORAGE = "spotforge$SFX"
```

azd path (Bash; PowerShell is the same with `$X = azd env get-value ...`):

```bash
WEB_URL=$(azd env get-value SPOTFORGE_WEB_URL); PIN=$(azd env get-value LAB_PIN)
RG=$(azd env get-value AZURE_RESOURCE_GROUP); CRG=$(azd env get-value SPOTFORGE_COMPUTE_RG)
API_APP=$(azd env get-value SPOTFORGE_API_APP_NAME); ACR=$(azd env get-value AZURE_CONTAINER_REGISTRY_NAME); STORAGE=$(azd env get-value AZURE_STORAGE_ACCOUNT_NAME)
```

| azd value | Button-path equivalent |
| --- | --- |
| `SPOTFORGE_WEB_URL` | Deployment **Outputs** → `SPOTFORGE_WEB_URL` |
| `LAB_PIN` | The PIN you chose in the form |
| `AZURE_RESOURCE_GROUP` | `rg-spotforge-<sfx>` |
| `SPOTFORGE_COMPUTE_RG` | `rg-spotforge-compute-<sfx>` |
| `SPOTFORGE_API_APP_NAME` | `spotforge-api-<sfx>` |
| `AZURE_CONTAINER_REGISTRY_NAME` | `spotforgeacr<sfx>` |
| `AZURE_STORAGE_ACCOUNT_NAME` | `spotforge<sfx>` |

## What got created

Two resource groups (`<sfx>` is 4 characters derived from your subscription, workshop/environment name and region):

| Resource | Name | Role |
| --- | --- | --- |
| Resource group (control plane) | `rg-spotforge-<sfx>` | Everything persistent |
| Resource group (compute) | `rg-spotforge-compute-<sfx>` | Empty now; holds each job's temporary AKS cluster |
| Container Apps environment | `spotforge-env-<sfx>` | Hosts the two apps |
| Container Apps `spotforge-web-<sfx>` / `spotforge-api-<sfx>` | public / internal | Vue SPA behind nginx, and the Express API (reconciler, scheduler, reaper) — **one replica** |
| Container Registry | `spotforgeacr<sfx>` | api, web and worker images |
| Storage account | `spotforge<sfx>` | Blob `artifacts` container + one Storage Queue per job |
| Cosmos DB (serverless) | `spotforge-cosmos-<sfx>` | Jobs, per-item provenance, events, arbitrage snapshots |
| Log Analytics | `spotforge-logs-<sfx>` | Container Apps and AKS logs |
| 5 managed identities | `spotforge-{control,aks,kubelet,worker,web}-<sfx>` | No keys anywhere; scoped RBAC (`web` is AcrPull-only) |
| 6th identity (button path only) | `spotforge-deploy-<sfx>` | Runs the deployment script: Contributor on the ACR + a custom *SpotForge Provider Registrar* role (register providers only) at subscription scope |
| Deployment script (button path only) | in `rg-spotforge-<sfx>` | Builds the images; Azure removes it (and its temporary resources) automatically a couple of hours later |

![SpotForge architecture](../docs/architecture.svg)

Deep dive: [docs/architecture-detailed.svg](../docs/architecture-detailed.svg).

## Sanity checks

No CLI? Check in the portal instead: open `rg-spotforge-<sfx>` to see the resources, and `<SPOTFORGE_WEB_URL>/api/health` in a browser. The commands below use the variables from [Names for later activities](#names-for-later-activities).

Health (no PIN needed):

```bash
curl -s "$WEB_URL/api/health"
```

```powershell
Invoke-RestMethod "$WEB_URL/api/health"
```

✅ `{"status":"ok"}`

API container logs (PowerShell: identical):

```bash
az containerapp logs show -g "$RG" -n "$API_APP" --tail 50
```

✅ Log lines showing the API listening on its port with no repeating errors. Add `--follow` to stream.

List the resources and confirm the compute group is empty:

```bash
az resource list -g "$RG" -o table
az aks list -g "$CRG" -o table
```

Worker image present:

```bash
az acr repository show-tags -n "$ACR" --repository spotforge-worker -o tsv
# Button path: the arm64 worker builds in the background — check its run (ID in the SPOTFORGE_ARM64_BUILD_RUN_ID output)
az acr task list-runs -r "$ACR" --top 5 -o table
```

✅ Tags include `v1` and `v1-amd64`. `v1-arm64` appears once the arm64 build finishes (azd: right away). Until then, pick **Intel** or **AMD** SKUs — arm64 (Dpsv5/Dpsv6) jobs need it.

## Spot quota

Spot VMs only consume `lowPriorityCores`. A default job uses 2 nodes × 4 vCPUs = **8 Spot vCPUs** plus 4 regular vCPUs for the system node. Activity 2 shows you the app's own view; to check yourself:

```bash
az vm list-usage -l eastus2 --query "[?name.value=='lowPriorityCores'].{used:currentValue, limit:limit}" -o table
```

(PowerShell: identical. Portal: **Quotas** → **Compute** → search *Spot*.) A limit of `0` everywhere (common on trial/sponsored subscriptions) means no Spot job can run on that subscription — use a different one rather than waiting for a quota request.

## ✅ Checkpoint

- The deployment succeeded (button: *Your deployment is complete*; azd: the `SpotForge is ready` banner) and you have the URL and PIN.
- The UI unlocks and the **AKS / Arbitrage / NAP** pills are green.
- `/api/health` returns `{"status":"ok"}`; `spotforge-worker` has a `v1` tag.
- You know your `<sfx>`.

## Discussion

- Why is the API Container App **internal** while the web app is public? (Hint: nginx adds the proxy key.)
- No connection strings or account keys exist in this deployment. Which identity does each component use?
- The compute resource group is empty. Why create it at deploy time instead of per job?
- The button path builds images with a deployment script and its own identity. Why give that identity only Contributor on the ACR and a register-only custom role, rather than Contributor on the subscription?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Deployment script failed (button) | Open `rg-spotforge-<sfx>` → the **Deployment Script** resource → **Logs** (it's kept on failure). Usually a transient ACR build or RBAC-propagation error: click the **Deploy to Azure** button again with the same subscription, region and workshop name. |
| `MissingSubscriptionRegistration` for `Microsoft.ContainerInstance` (brand-new subscriptions, button) | Deployment scripts run on Azure Container Instances. In Cloud Shell: `az provider register -n Microsoft.ContainerInstance --wait`, then redeploy. |
| arm64 jobs fail with `exec format error`, or `v1-arm64` never appears (button) | The background arm64 build or the multi-arch publish hasn't finished or failed: `az acr task list-runs -r "$ACR" --top 5 -o table`. Rebuild and re-publish in Cloud Shell: `CTX="https://github.com/CompulsiveD/SpotForge.git#main:src/worker"; az acr build -r "$ACR" --platform linux/arm64 --timeout 10800 -t spotforge-worker:v1-arm64 "$CTX" && az acr run -r "$ACR" --file multiarch-manifest.acr.yaml --set tag=v1 "$CTX"`. Meanwhile use Intel/AMD SKUs. |
| `AuthorizationFailed` creating role assignments | You need **Owner**, or Contributor + User Access Administrator, on the subscription. |
| Your region isn't offered / region or capacity error | The form only lists regions with Container Apps; pick another (e.g. `eastus2`, `westus3`, `swedencentral`). azd: `azd down --purge --force`, `azd env set AZURE_LOCATION <region>`, `azd up`. |
| `MissingSubscriptionRegistration` for another provider (azd) | The `preprovision` hook registers providers; registration can lag. Wait and rerun `azd up`. Manual: `az provider register -n Microsoft.ContainerService` (also `Microsoft.App`, `Microsoft.DocumentDB`, `Microsoft.ContainerRegistry`, `Microsoft.Compute`, `Microsoft.OperationalInsights`). |
| `azd`/`az` "not logged in" (azd) | Run both `azd auth login` **and** `az login`. |
| Worker image build failed (azd) | `azd hooks run postprovision`; force with `azd env set SPOTFORGE_REBUILD_WORKER true`. Logs: `az acr task list-runs -r "$ACR" -o table`. |
| `azd deploy` fails on a Container App revision (azd) | Role propagation lag (AcrPull). Rerun `azd deploy`. |
| Pills show **AKS** grey | The API lacks its AKS settings — check the API logs; redeploy (button) or `azd provision` then `azd deploy api`. |
| UI loads but data calls fail with 403 | RBAC can take up to ~10 minutes to propagate; reload. |
| PIN forgotten | Button: deploy again with the same subscription, region and workshop name and a new PIN (this also signs everyone out and rebuilds images). azd: `azd env get-value LAB_PIN`. |
| Not enough Spot quota | Not a deploy problem; pick another subscription or region (Activity 2 shows where quota exists). |

## Cost note

Idle cost is the two always-on Container Apps, ACR and a trickle of Cosmos/Storage — a few dollars a day at most. **Spot clusters bill while they run.** Tear everything down when you finish: [Activity 7](../activity-7/README.md).

**Next:** [Activity 2 — Find the cheapest viable Spot region](../activity-2/README.md)

Running the code locally instead? See [docs/LOCAL_DEV.md](../docs/LOCAL_DEV.md).
