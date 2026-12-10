# Activity 3 — Your first Spot batch job

**Time:** ~35 minutes (mostly waiting; the run itself is ~20–25 min for 12 items)
**Goal:** Run an image-generation batch end to end on an *ephemeral* AKS Spot cluster, watch it in Mission Control, inspect the outputs and provenance, and see the cluster delete itself.

> 💸 This creates a real AKS cluster (2 Spot nodes + 1 regular system node) that bills until the job ends. SpotForge deletes it automatically; confirm that at the end.

## What you'll learn

- The job lifecycle: Quota Checked → Provisioning AKS → Pulling Model → Processing Queue → Draining → Deleting AKS.
- How work is spread over a queue and how results land in Blob + Cosmos.
- How provenance records *where, on what, and at what price* each output was produced.
- How teardown happens automatically (completion, cancel, or the max-TTL safety net).

## Prerequisites

Activities 1–2 done. Spot quota for 2 × 4 vCPUs in at least one region shown eligible in Activity 2.

## Steps

### Launch

1. **New run** → **Image generation** (Recommended). Set **Items** to `12`; leave **Theme** empty → **Generate sample data** → **Continue**.
2. **Compute strategy** → **Basic**, **AMD x86**, slider at the middle → **Find best regions**.
3. In **Live region arbitrage**, the **Best** row is pre-selected (click another eligible row to override). **Continue**.
4. **Model & launch**: keep the model marked **Default** (`sd-turbo`, ungated). Read the **Summary** card (region, SKU × nodes, estimated cost/time) → **Launch**.

✅ You land in **Mission Control** and the status pill moves from **Provisioning** onward. If **Launch** reports no viable option, the app re-checked fresh quota/prices and your pick is gone — go **Back**, **Refresh**, pick again.

### Watch Mission Control

5. Follow the **Lifecycle** timeline. Typical durations:

   | Phase | Typical |
   | --- | --- |
   | Quota Checked → Provisioning AKS | 5–10 min |
   | Pulling Model (first pod downloads the Hugging Face model) | 2–5 min |
   | Processing Queue | ~12 items ÷ 2 nodes × ~60 s/item ≈ 6–10 min |
   | Draining → Deleting AKS | 2–5 min |

6. Read the live panels (metrics refresh every ~3 s, events every ~5 s):
   - Counters: **Pending**, **In flight**, **Completed**, **Failed**, **Retried**; progress bar *N / total items settled*; hint *Queue: X visible · Y poison · elapsed … · max-TTL in …*.
   - KPIs: **Throughput** (items/min), **Latency** (sec/item), **Spot nodes**, **Evictions**.
   - Costs: **Spot spend (live)**, **Pay-as-you-go equivalent**, **Saved**, **$ / 100 items**.
   - **Nodes** table: `Name · SKU · Arch · Priority · Ready` — Spot workers plus one Regular system node.
   - **Events**, newest first: quota check, cluster created, model pull, scale changes…
7. While it runs, open **Jobs** in a second tab: your row shows the status, progress `n/12`, live cost and savings.

### Outputs and provenance

8. When the status is **Completed**, click **Outputs** (or **Gallery** → filter **Job**). Click a tile.
9. The **Provenance** card shows: **Status**, **Model**, **Region**, **VM SKU**, **Architecture**, **Priority**, **Spot price at run**, **Inference time**, **Attempts**, **Node**, **Pod**, **Started**, **Completed**, plus the input JSON. Images open in a lightbox.
10. Click **Download ZIP + manifest** — you get `outputs/` and `manifest.jsonl`.

### Confirm the teardown

11. The last lifecycle step is **Deleting AKS**. Verify nothing is left:

> **Deployed with the button?** There's no azd environment: use `rg-spotforge-compute-<sfx>` wherever you see `azd env get-value SPOTFORGE_COMPUTE_RG` (and the other names from [Activity 1 — Names for later activities](../activity-1/README.md#names-for-later-activities)).

```bash
az aks list -g "$(azd env get-value SPOTFORGE_COMPUTE_RG)" -o table
```

```powershell
az aks list -g (azd env get-value SPOTFORGE_COMPUTE_RG) -o table
```

✅ Empty output. Blobs and Cosmos records remain until you **Delete** the job.

## Optional: peek under the hood

While the status is **Processing** (the cluster exists):

```bash
CLUSTER=$(az aks list -g "$(azd env get-value SPOTFORGE_COMPUTE_RG)" --query "[0].name" -o tsv)
az aks get-credentials -g "$(azd env get-value SPOTFORGE_COMPUTE_RG)" -n "$CLUSTER" --admin --file spotforge.kubeconfig
export KUBECONFIG="$PWD/spotforge.kubeconfig"
kubectl get nodes -L kubernetes.azure.com/scalesetpriority
kubectl -n spotforge get pods -o wide
```

```powershell
$RG = azd env get-value SPOTFORGE_COMPUTE_RG
$CLUSTER = az aks list -g $RG --query "[0].name" -o tsv
az aks get-credentials -g $RG -n $CLUSTER --admin --file spotforge.kubeconfig
$env:KUBECONFIG = "$PWD\spotforge.kubeconfig"
kubectl get nodes -L kubernetes.azure.com/scalesetpriority
kubectl -n spotforge get pods -o wide
```

Spot nodes show `spot`, carry a `NoSchedule` taint, and the worker pods tolerate it. Delete `spotforge.kubeconfig` afterwards (it contains admin credentials) and unset `KUBECONFIG`.

Queue depth (identity-based; your user needs a Storage Queue data role — the azd path grants one to the deploying user; on the button path grant yourself *Storage Queue Data Reader* on `spotforge<sfx>` first, or skip this):

```bash
az storage queue list --account-name "$(azd env get-value AZURE_STORAGE_ACCOUNT_NAME)" --auth-mode login -o table
```

## ✅ Checkpoint

- Status **Completed**, **Completed** counter = 12, **Failed** = 0.
- Gallery shows 12 tiles; a Provenance card lists region, SKU and Spot price.
- The compute resource group has no AKS cluster.
- You can compare **Spot spend** with **Pay-as-you-go equivalent**.

## Discussion

1. Estimated vs. actual time and cost: where did the gap come from (provisioning, model pull, system node)?
2. Why does a short run pay a large fixed overhead? How many items would make Spot clearly worthwhile?
3. Why is the system node *not* Spot?
4. Which store is the source of truth for "is the job done" — the queue or Cosmos? (Cosmos item records: completed + failed = total.)

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Banner "AKS is not configured" at launch / **AKS** pill grey | The API is missing its AKS settings. Check `az containerapp logs show -g "$(azd env get-value AZURE_RESOURCE_GROUP)" -n "$(azd env get-value SPOTFORGE_API_APP_NAME)"`, then redeploy (button) or `azd provision` + `azd deploy api` (azd). |
| Stuck in **Provisioning** > 15 min | Usually Spot/regular capacity or quota. Open **Events**; the failure reason is recorded. Cancel with **Cancel run** and retry another region. |
| Pods `ImagePullBackOff` | Worker image tag missing: `az acr repository show-tags -n "$(azd env get-value AZURE_CONTAINER_REGISTRY_NAME)" --repository spotforge-worker`. Fix: redeploy via the button (rebuilds images), or `azd hooks run postprovision` (azd). |
| Worker auth errors for 1–2 min | Federated credential propagation; they retry. |
| `409 Only draft jobs can be launched` | The run was already launched — open it from **Jobs**. |
| Status **Failed**, message *max TTL expired* | The run exceeded `MAX_CLUSTER_TTL_MINUTES` (default 120) and was torn down. |
| Stuck in **Deleting AKS** | The API retries every 15 s; the reaper is the backstop (Activity 7). |

**Next:** [Activity 4 — Survive a Spot eviction](../activity-4/README.md)
