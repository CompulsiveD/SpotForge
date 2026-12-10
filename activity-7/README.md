# Activity 7 — Cleanup and the reaper

**Time:** ~25 minutes
**Goal:** See how SpotForge guarantees compute doesn't leak (job teardown, max-TTL, the reaper), check what you spent, and delete everything.

## What you'll learn

- Three layers of protection against forgotten clusters.
- How to inspect the reaper and trigger it on purpose.
- How to tear down the whole workshop and verify nothing is left.

## The three layers

| Layer | What it does | When |
| --- | --- | --- |
| Job teardown | Deletes the AKS cluster, its federated credential `sf-<hex>` and queues when the job completes, fails or is cancelled | Reconciler loop every 15 s (`MONITOR_INTERVAL_SECONDS`) |
| Max-TTL | Each launch gets `expiresAt = launch + MAX_CLUSTER_TTL_MINUTES` (default **120**). After that the job ends **Failed** with *max TTL expired* and is torn down | Same loop |
| Reaper | Finds clusters in the compute resource group tagged `spotforge-managed=true` whose `spotforge-expires-at` has passed (or whose job is gone) and deletes them | Every 5 min (`REAPER_INTERVAL_SECONDS` = 300; template parameter `reaperIntervalSeconds`, azd setting `SPOTFORGE_REAPER_INTERVAL_SECONDS`) |

Artifacts (blobs) and Cosmos provenance remain after teardown until you **Delete** the job.

## Steps

> **Deployed with the button?** There's no azd environment. Where a command uses `azd env get-value`, use the values from [Activity 1 — Names for later activities](../activity-1/README.md#names-for-later-activities): your PIN, `SPOTFORGE_WEB_URL` from the deployment Outputs, and `rg-spotforge-compute-<sfx>` for `SPOTFORGE_COMPUTE_RG`.

### 1. Inspect the reaper

There is no reaper screen; use the API (PIN mode). The reaper returns `lastRunAt` and the clusters it currently tracks (`name`, `jobId`, `expiresAt`, `status`).

```bash
WEB_URL=$(azd env get-value SPOTFORGE_WEB_URL); PIN=$(azd env get-value LAB_PIN)
TOKEN=$(curl -s -X POST "$WEB_URL/api/auth/unlock" -H 'Content-Type: application/json' -d "{\"pin\":\"$PIN\"}" | sed -E 's/.*"token":"([^"]+)".*/\1/')
curl -s -H "Authorization: Bearer $TOKEN" "$WEB_URL/api/spot/reaper"
```

```powershell
$WEB_URL = azd env get-value SPOTFORGE_WEB_URL; $PIN = azd env get-value LAB_PIN
$TOKEN = (Invoke-RestMethod -Method Post "$WEB_URL/api/auth/unlock" -ContentType 'application/json' -Body (@{ pin = $PIN } | ConvertTo-Json)).token
Invoke-RestMethod "$WEB_URL/api/spot/reaper" -Headers @{ Authorization = "Bearer $TOKEN" }
```

✅ `clusters` is empty when no run is active; `lastRunAt` is within the last few minutes.

### 2. Orphan drill (cheap, ~10 minutes)

Create a cluster the app doesn't know about, already past its expiry:

```bash
CRG=$(azd env get-value SPOTFORGE_COMPUTE_RG)
az aks create -g "$CRG" -n orphan-drill --node-count 1 --node-vm-size Standard_D4as_v5 --no-ssh-key \
  --tags spotforge-managed=true spotforge-expires-at=2020-01-01T00:00:00Z
```

```powershell
$CRG = azd env get-value SPOTFORGE_COMPUTE_RG
az aks create -g $CRG -n orphan-drill --node-count 1 --node-vm-size Standard_D4as_v5 --no-ssh-key `
  --tags spotforge-managed=true spotforge-expires-at=2020-01-01T00:00:00Z
```

(Needs regular `standardDASv5Family` quota; if it fails, use a smaller/other size.) Then poll `az aks list -g "$CRG" -o table` every minute or two, and call the reaper endpoint again.

✅ Within ~5–10 minutes the cluster is deleted by the reaper without any job involved.

### 3. (Optional) Max-TTL drill

Shorten the TTL, run a 12-item job, and watch it end **Failed** with *max TTL expired* and the cluster get deleted.

Button path — a temporary override on the API (no rebuild; the next deployment resets it):

```bash
az containerapp update -g rg-spotforge-<sfx> -n spotforge-api-<sfx> --set-env-vars MAX_CLUSTER_TTL_MINUTES=15
```

azd path:

```bash
azd env set SPOTFORGE_MAX_CLUSTER_TTL_MINUTES 15
azd provision
```

(PowerShell: identical.) Afterwards restore the default the same way (`MAX_CLUSTER_TTL_MINUTES=120`, or `azd env set SPOTFORGE_MAX_CLUSTER_TTL_MINUTES 120` + `azd provision`). To see the reaper act sooner, you can also lower `REAPER_INTERVAL_SECONDS` / `SPOTFORGE_REAPER_INTERVAL_SECONDS` (default 300) the same way. Persistent changes: [DEPLOYMENT_GUIDE.md — Settings and tuning](../DEPLOYMENT_GUIDE.md#settings-and-tuning).

### 4. Cost check

Spot spend per run is estimated in Mission Control and **Benchmarks**; the authoritative bill is in the portal: **Cost Management → Cost analysis**, scope your subscription, group by **Resource group** (`rg-spotforge-…` vs `rg-spotforge-compute-…`). Cost data lags by several hours.

Always-on costs are the two Container Apps, ACR, Cosmos and Storage. Spot-cluster costs only exist while jobs run.

### 5. Tear everything down

First make sure no run is active (**Jobs** shows no Provisioning/Processing/Draining; **Cancel run** otherwise) — the API owns cluster deletion, so don't delete it first.

Find your suffix `<sfx>` — the end of the control resource group name:

```bash
az group list --query "[?starts_with(name,'rg-spotforge-')].name" -o tsv
```

**Button path** — delete both resource groups (Cloud Shell works; PowerShell: identical):

```bash
az group delete -n rg-spotforge-<sfx> --yes
az group delete -n rg-spotforge-compute-<sfx> --yes
```

Portal alternative: open each resource group → **Delete resource group** → type the name. Or use the [cleanup script](#backstop-the-cleanup-script) with `-Suffix <sfx> -SubscriptionId <sub>` / `--suffix <sfx> --subscription <sub>`.

**azd path:**

```bash
azd down --purge --force
```

This deletes **both** resource groups (including any ephemeral clusters in the compute group) and purges soft-deleted resources.

> `az group delete` doesn't purge soft-deleted resources. That's fine for the workshop; nothing in SpotForge blocks a fresh deploy with the same name.

✅ Verify:

```bash
az group list --query "[?starts_with(name,'rg-spotforge')].name" -o tsv
```

```powershell
az group list --query "[?starts_with(name,'rg-spotforge')].name" -o tsv
```

Empty output means done. Also delete any local `spotforge.kubeconfig` files.

### Leftovers at subscription scope

Deleting the resource groups leaves a few subscription-scope items behind: role assignments the template created at subscription scope (they show as *Identity not found* once the identities are gone) and, on the button path, the custom role **SpotForge Provider Registrar (&lt;subscription-id&gt;)**. They're harmless and cost nothing. To remove them:

```bash
# Orphaned role assignments (principal deleted) at subscription scope
az role assignment list --scope "/subscriptions/<sub>" --query "[?principalName==''].id" -o tsv
az role assignment delete --ids <id> [<id> ...]
# Button path only: the custom role (after its assignment is gone)
az role definition delete --name "SpotForge Provider Registrar (<sub>)" --scope "/subscriptions/<sub>"
```

Review the list before deleting — it can include orphans unrelated to SpotForge.

### Backstop: the cleanup script

If `azd down` or `az group delete` fails, run the script. It deletes tagged AKS clusters and `sf-*` federated credentials, then both resource groups, and asks you to type the 4-character suffix to confirm.

On the azd path, with no arguments it reads the selected azd environment. It refuses to run if the azd outputs are missing, and it only deletes resource groups tagged `azd-env-name` with that environment; `--force` / `-Force` skips the prompt but never the tag check:

```bash
bash activity-7/cleanup.sh
```

```powershell
.\activity-7\cleanup.ps1
```

On the button path (or if the azd environment is gone), pass the suffix **and** the subscription explicitly. The resource groups carry the tag `azd-env-name = <workshop name>`, so the tag check works on both paths:

```bash
bash activity-7/cleanup.sh --suffix "<sfx>" --subscription "<subscription-id>"
```

```powershell
.\activity-7\cleanup.ps1 -Suffix "<sfx>" -SubscriptionId "<subscription-id>"
```

Find `<sfx>` from `rg-spotforge-<sfx>` in `az group list`, and the subscription with `az account show --query id -o tsv`.

## ✅ Checkpoint

- Reaper endpoint returned data; the orphan cluster was removed automatically.
- You know where to see real spend.
- `az group list` shows no `rg-spotforge*` groups.

## Discussion

1. Why have a reaper when the job already deletes its cluster?
2. What is the worst-case cost of a forgotten cluster with these defaults? Which setting bounds it?
3. What would you tag and alert on in a production version?
4. Why is there exactly one API replica (hint: reconciler, scheduler and reaper are singletons)?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `azd down` can't find the environment | Use `az group delete` (button-path commands) or the backstop script with `--suffix`. |
| Resource group won't delete (AKS stuck) | Wait and retry; the script deletes clusters first. |
| Job stuck in **Deleting AKS** | Retried every 15 s; the reaper is the backstop. |
| Reaper endpoint returns 401 | Token expired (12 h) or wrong PIN (button: the PIN you chose, or a redeploy signed you out; azd: `azd env get-value LAB_PIN`). |
| Orphan not deleted after 15 min | Check the tags are exact and review API logs: `az containerapp logs show -g rg-spotforge-<sfx> -n spotforge-api-<sfx>`. |

🎉 **Done.** To run the code locally instead, see [docs/LOCAL_DEV.md](../docs/LOCAL_DEV.md).
