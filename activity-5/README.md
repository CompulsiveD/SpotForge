# Activity 5 — Multi-SKU fallback with NAP and Spot windows

**Time:** ~50 minutes (two runs; the scheduled run can overlap with the NAP run's wait time)
**Goal:** Run a job on **Node Auto-Provisioning (Karpenter)** so it can use several Spot SKUs, then run a job that **waits for a Spot window** instead of launching immediately.

> 💸 Each run creates a real cluster. Cancel or finish both before you leave.

## What you'll learn

- Fixed Spot pool vs. NAP: one SKU vs. a list of SKUs chosen on demand.
- Why the NAP price cap is best-effort.
- How the scheduler decides when to launch, and what the deadline relaxes (and doesn't).

## Part A — NAP multi-SKU Spot fallback

| | Fixed Spot pool (default) | NAP |
| --- | --- | --- |
| Cluster | `system` pool + `spot` pool | `nodeProvisioningProfile.mode = Auto`, Azure CNI overlay + Cilium, 1 regular system node |
| Spot capacity | One SKU; autoscaler 1…nodes | Karpenter `NodePool` `spotforge-spot` may use **every eligible same-architecture SKU** in the winning region |
| Spot price cap | Enforced by Azure (`spotMaxPrice`) | **Best-effort** — only SKUs whose *current* Spot price is within your cap are allowed |

Worker pods are annotated `karpenter.sh/do-not-disrupt`; Karpenter only consolidates *empty* nodes after 5 minutes.

### Steps

1. **New run** → **Image generation** → **Items** `24` → **Generate sample data** → **Continue**.
2. **Compute strategy** → **Advanced** tab. Choose **AMD x86**. Leave **VM SKUs** empty (empty = every SKU of that architecture).
3. Set **Spot nodes** `2`. Tick **Node Auto-Provisioning (Karpenter) for multi-SKU Spot fallback**. Read the info banner about the best-effort price cap.
4. **Find best regions** → select a row → **Continue** → **Launch**.
5. In Mission Control the subtitle ends with **NAP**. When the status is **Processing**, watch the **Nodes** table.

### Peek under the hood

> **Deployed with the button?** There's no azd environment: use `rg-spotforge-compute-<sfx>` wherever you see `azd env get-value SPOTFORGE_COMPUTE_RG` (and the other names from [Activity 1 — Names for later activities](../activity-1/README.md#names-for-later-activities)).

```bash
CRG=$(azd env get-value SPOTFORGE_COMPUTE_RG)
CLUSTER=$(az aks list -g "$CRG" --query "[0].name" -o tsv)
az aks get-credentials -g "$CRG" -n "$CLUSTER" --admin --file spotforge.kubeconfig
export KUBECONFIG="$PWD/spotforge.kubeconfig"
kubectl get nodepool spotforge-spot -o yaml
kubectl get nodeclaims
kubectl get nodes -L node.kubernetes.io/instance-type,karpenter.sh/capacity-type
```

```powershell
$CRG = azd env get-value SPOTFORGE_COMPUTE_RG
$CLUSTER = az aks list -g $CRG --query "[0].name" -o tsv
az aks get-credentials -g $CRG -n $CLUSTER --admin --file spotforge.kubeconfig
$env:KUBECONFIG = "$PWD\spotforge.kubeconfig"
kubectl get nodepool spotforge-spot -o yaml
kubectl get nodeclaims
kubectl get nodes -L node.kubernetes.io/instance-type,karpenter.sh/capacity-type
```

In the NodePool YAML find the requirements: `capacity-type In [spot]`, `kubernetes.io/arch`, `karpenter.azure.com/sku-name In [...]` (the allowed fallback list), and the `cpu` limit (nodes × vCPUs of the chosen SKU). The UI doesn't show the SKU list; this is where you see it. Delete `spotforge.kubeconfig` afterwards.

*Optional:* repeat Activity 4's eviction drill — replacements may come from a different SKU. Standalone NAP Spot VMs may need `az vm simulate-eviction` instead of `az vmss …` (verify).

## Part B — Wait for a Spot window

The scheduler launches a **Scheduled** job only when conditions are good:

| Setting | Meaning |
| --- | --- |
| **Target Spot price ($/hr per node)** | Launch when an eligible option's Spot price ≤ this |
| **Minimum placement score** | …and the placement score ≥ High / Medium / Low |
| **Latest start (deadline)** | At the deadline the best *eligible* option launches regardless of those two targets |

Every 5 minutes (`SCHEDULER_INTERVAL_SECONDS` = 300; to shorten the wait — button: `az containerapp update -g rg-spotforge-<sfx> -n spotforge-api-<sfx> --set-env-vars SCHEDULER_INTERVAL_SECONDS=60` (temporary, reset by the next deployment); azd: `azd env set SPOTFORGE_SCHEDULER_INTERVAL_SECONDS 60` then `azd provision`) the API re-evaluates quota, prices and scores **with fresh data**. Stale cached placement scores don't satisfy the minimum before the deadline. The deadline only relaxes price and score — **never** quota, SKU restrictions or your max Spot price. The max-TTL timer starts at launch, not while waiting.

### Steps

1. **New run** → **Image generation** → `12` items → **Generate sample data** → **Continue**.
2. **Compute strategy** → **Advanced** → **Schedule**: **Wait for Spot window**.
3. Set **Target Spot price** to something unreachable (e.g. `0.001`), **Minimum placement score** `High`, and **Latest start (deadline)** ~12 minutes from now (must be in the future).
4. **Find best regions** → **Continue**. On **Model & launch**, keep **Automatically pick the best eligible option at launch time** ticked (today's best row may not be best later) → **Arm scheduler**.
5. Mission Control shows a **Waiting for Spot window** pill, the hint *Launches when Spot ≤ … and placement ≥ …; latest start …*, and no nodes. **Jobs** shows **Scheduled**.
6. Wait. At the next scheduler pass after the deadline the job moves to **Provisioning** and continues like Activity 3.
7. (Optional) Arm a second job with the same unreachable price and **no** deadline: it waits until you click **Cancel run**.

## ✅ Checkpoint

- NAP run: subtitle shows **NAP**; `kubectl get nodepool spotforge-spot` returns a multi-SKU list.
- Scheduled run: a **Scheduled** job turned **Provisioning** on its own at/after the deadline.
- Both runs ended **Completed** (or you cancelled them) and `az aks list -g "$(azd env get-value SPOTFORGE_COMPUTE_RG)"` is empty.

## Discussion

1. When would a single-SKU pool be better than NAP (predictability, a hard price cap)?
2. Why must the scheduler use fresh quota/prices rather than the 20-minute cache?
3. Why is it right that a deadline never overrides quota or the max Spot price?
4. How would you pick target price and minimum score for a nightly batch?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **NAP** run fails during provisioning | NAP may need a preview feature/provider registration in your subscription — check the AKS Node Auto-Provisioning docs; **Events** shows the error. Re-run with NAP unticked. |
| Scheduled job launches late | The scheduler runs every 5 minutes; allow one pass past the deadline. |
| Scheduled job never launches and no deadline | By design — **Cancel run**. |
| Deadline rejected | It must be in the future. |
| *Latest start* passed, still **Scheduled** | No *eligible* option exists (quota/restriction/price cap). Check Activity 2's table for that setup. |
| NodePool shows SKUs more than you chose | Empty **VM SKUs** means all eligible SKUs of the architecture in that region. Choose SKUs to narrow. |

**Next:** [Activity 6 — Multi-modal jobs, benchmarks and export](../activity-6/README.md)
