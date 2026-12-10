# Activity 4 — Survive a Spot eviction

**Time:** ~40 minutes (mostly waiting)
**Goal:** Remove a Spot node while a job is processing, and watch SpotForge recover: the queue message reappears, another pod retries it, and the output carries attempt-specific provenance.

> 💸 Same cost as Activity 3. Use **40 items** so the job is still busy when you evict.

## What you'll learn

- Why a queue with visibility timeouts makes Spot interruptions safe.
- How SpotForge *observes* an eviction (it infers it) and what Mission Control shows.
- Where retries are visible: **Retried** counter, tile `↻N`, **Attempts** on the Provenance card.
- What happens to messages that keep failing (poison queue).

## The mechanism

| Step | What happens |
| --- | --- |
| 1 | A worker pulls a message; the queue hides it for a **visibility timeout** (`VISIBILITY_TIMEOUT_SECONDS`, default 300 s) and the worker keeps renewing it while working. |
| 2 | Azure reclaims the Spot VM. If the worker sees the IMDS *Preempt* scheduled event (or SIGTERM) it stops taking new messages. The pod dies with the node. |
| 3 | Renewals stop; after the visibility timeout the message reappears. Another pod dequeues it again — its dequeue count (**attempts**) goes up by one. |
| 4 | The worker writes the output to a *new* blob path (`jobs/<job>/<item>-<attemptid>.<ext>`), then completes the Cosmos item with an ETag-conditional write, so a duplicate delivery can't overwrite a finished result. |
| 5 | If a message's dequeue count exceeds `MAX_ATTEMPTS` (5), it goes to the **poison queue** and the item is marked **failed**. |
| 6 | The cluster autoscaler (fixed pool) or Karpenter (NAP) replaces the lost capacity. |

The control plane doesn't get an eviction notice. During its monitoring loop (every 15 s) it compares Spot nodes with the previous observation. While the job is **Processing** and work is still queued, a node that vanished counts as an **eviction**: the **Evictions** KPI increments and an `eviction` event ("Observed Spot node disappear: …") is logged. Once the queue is empty the job drains, and later node loss isn't counted.

## Steps

1. Start a run: **New run** → **Image generation** → **Items** `40` → **Generate sample data** → **Continue** → **Basic**, **AMD x86** → **Find best regions** → **Continue** → **Launch**.
2. Wait until Mission Control shows **Processing**, **Spot nodes** ≥ 2 and **Completed** > 0.
3. Find the Spot node resource group and scale set (needs Azure CLI or Cloud Shell):

> **Deployed with the button?** There's no azd environment: use `rg-spotforge-compute-<sfx>` wherever you see `azd env get-value SPOTFORGE_COMPUTE_RG` (and the other names from [Activity 1 — Names for later activities](../activity-1/README.md#names-for-later-activities)).

```bash
CRG=$(azd env get-value SPOTFORGE_COMPUTE_RG)
CLUSTER=$(az aks list -g "$CRG" --query "[0].name" -o tsv)
NODE_RG=$(az aks show -g "$CRG" -n "$CLUSTER" --query nodeResourceGroup -o tsv)
az vmss list -g "$NODE_RG" --query "[].{name:name, priority:virtualMachineProfile.priority}" -o table
```

```powershell
$CRG = azd env get-value SPOTFORGE_COMPUTE_RG
$CLUSTER = az aks list -g $CRG --query "[0].name" -o tsv
$NODE_RG = az aks show -g $CRG -n $CLUSTER --query nodeResourceGroup -o tsv
az vmss list -g $NODE_RG --query "[].{name:name, priority:virtualMachineProfile.priority}" -o table
```

4. Pick the scale set whose priority is `Spot` and check its instances:

```bash
VMSS="<spot-vmss-name>"
az vmss list-instances -g "$NODE_RG" -n "$VMSS" --query "[].{id:instanceId, state:provisioningState}" -o table
```

```powershell
$VMSS = "<spot-vmss-name>"
az vmss list-instances -g $NODE_RG -n $VMSS --query "[].{id:instanceId, state:provisioningState}" -o table
```

5. Simulate the eviction (Azure's supported test mechanism for Spot VMs):

```bash
az vmss simulate-eviction -g "$NODE_RG" -n "$VMSS" --instance-id "<instance-id>"
```

```powershell
az vmss simulate-eviction -g $NODE_RG -n $VMSS --instance-id "<instance-id>"
```

> With **NAP** (Activity 5) Spot nodes may be standalone VMs instead of a scale set; if `az vmss list` shows no Spot set, use `az vm list -g "$NODE_RG"` and `az vm simulate-eviction` — *verify on your cluster*.

6. Back in Mission Control, watch over the next 1–6 minutes:
   - **Nodes**: a Spot node goes missing, then a replacement appears.
   - **Events**: an **eviction** entry (amber) — *Observed Spot node disappear: …*.
   - **Evictions** KPI: `1`. **In flight** drops, then **Retried** rises once the message becomes visible again (up to the 5-minute visibility timeout).
   - **Spot nodes** returns to the target; processing continues.
7. Let the run finish (**Completed**). Open **Gallery** → filter **Job**. Tiles with a `↻1` badge were retried. Click one: **Attempts** reads `2 (1 retry)`, and **Node**/**Pod** differ from the evicted one.

## ✅ Checkpoint

- **Evictions** ≥ 1 and an eviction event in the log.
- All 40 items finished (**Completed** + **Failed** = 40; ideally **Failed** = 0).
- At least one tile shows `↻N` and the Provenance card shows more than one attempt.

## Discussion

1. Why can a retried item never produce two conflicting results? (Attempt-specific blob names + conditional completion.)
2. What cost does eviction add — lost compute, delay up to the visibility timeout? How would shortening it help or hurt?
3. If the processing code crashed on one item every time, where would it end up after five tries? How would you see it? (**Failed** counter and *Queue … poison* hint; the item's error in the Provenance card.)
4. Why is the system node a regular VM?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No eviction recorded | You evicted after the queue emptied (job **Draining**), or the node was replaced faster than the 15 s observation. Retry with a larger batch (60) and evict early. |
| `simulate-eviction` says the VM isn't Spot | You picked the system pool's scale set; choose the one with priority `Spot`. |
| `Retried` stays 0 | The in-flight message returns only after the visibility timeout (≤ 5 min) — wait. If the pod had stopped *gracefully* before taking an item, nothing needed retrying. |
| Items **Failed** | Check for *Exceeded max attempts* in the Provenance card; the job's **Failed** counter should match the poison count. |

**Next:** [Activity 5 — Multi-SKU fallback with NAP and Spot windows](../activity-5/README.md)
