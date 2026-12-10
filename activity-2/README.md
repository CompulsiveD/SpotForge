# Activity 2 — Find the cheapest viable Spot region

**Time:** ~20 minutes
**Goal:** Use SpotForge's arbitrage table to see which regions can actually run a Spot batch for *your* subscription — and why one beats another. No cluster is created in this activity.

## What you'll learn

- The three signals behind every row: **quota**, **Spot Placement Score**, **Retail Price** (plus SKU restrictions).
- How the **priority slider** and placement score change the ranking.
- Fresh vs. cached data, and why launch re-checks everything.

## Prerequisites

[Activity 1](../activity-1/README.md) complete and the UI unlocked.

## How the ranking works (read once)

For every **candidate region × VM SKU** of the architecture you pick, the API combines:

| Signal | Source | Effect |
| --- | --- | --- |
| Quota | Compute Usage API | Spot needs `lowPriorityCores` remaining ≥ nodes × vCPUs per node. The regular system node needs `cores` plus its VM-family quota. Unknown → *quota unverified* (ineligible). SKUs restricted for your subscription/zones are excluded. |
| Placement | Spot Placement Score API | `High`/`Medium`/`Low` (or `Restricted`, `Stale`, `Unknown`). Multiplies the score ×1.0 / 0.85 / 0.6 / 0.5 (Unknown). |
| Price | Azure Retail Prices API | Linux Spot vs pay-as-you-go $/hr per node, **plus** the PAYG price of the system node. Missing price → ineligible, never "free". |

Each row gets an **estimate**: `minutes = 10 (AKS provisioning) + ceil(items ÷ nodes) × sec-per-item (model per task and architecture)`, and `cost = hours × (nodes × Spot $/hr + system node $/hr)`. **Savings** compares that with the same run on PAYG workers.

**Rank** = (cost score × (1 − priority) + speed score × priority) × placement weight, where priority is the slider (0 = Lowest Cost … 100 = Fastest Completion). Ineligible rows always sort last, with a reason.

Results are cached for about 20 minutes (`SNAPSHOT_TTL_MINUTES`, 15–30). The wizard's table may therefore be up to ~20 minutes old; **Launch re-validates quota, restrictions and prices fresh** before accepting.

## Steps

1. Open **New run**. Under **What do you want to run?** pick **Image generation**.
2. Set **Items** to `20`. Click **Generate sample data**. The preview lists the queued prompts and the pill reads **20 items queued**. Click **Continue**.
3. **Compute strategy**: leave **Basic**, choose **AMD x86**, leave the slider in the middle (*Balanced*). Click **Find best regions**.
4. Read the **Live region arbitrage** table. Columns: `#`, **Region**, **SKU** (with `×nodes`), **Placement**, **Spot**, **PAYG**, **Quota left**, **Est. cost**, **Savings**, **Est. time**, **Note**.
   - Pills mark **Best**, **Cheapest** and **Fastest** (they can be different rows).
   - Greyed rows are ineligible; hover or read **Note** for the reason (for example *insufficient regional Spot vCPU quota*).
   - A yellow **Heads up** box lists warnings such as *Spot Placement Score API unavailable … showing Unknown*.
5. Click column headers to sort — try **Spot**, **Quota left**, **Est. time**.
6. **Experiment** (use **Back** to return to Compute strategy, then **Find best regions**; each change re-queries):
   1. **Priority:** slide to **Lowest Cost** (0), note the rank-1 row; then **Fastest Completion** (100). Does the winner change?
   2. **Architecture:** repeat for **Intel x86**, **ARM64**, **NVIDIA GPU**. GPU usually shows little or no quota.
   3. **Advanced → Max Spot price:** untick *Uncapped* and enter `0.005`. Rows above the cap turn ineligible: *Spot price exceeds hard cap*.
   4. **Advanced → Spot nodes:** raise to `10` (40 vCPUs). Regions whose quota can't cover it flip to *insufficient regional Spot vCPU quota*.
   5. **Advanced → Availability zones:** tick **Zone 1** and watch whether placement scores and eligibility change.
7. Click **Refresh** and compare **Updated hh:mm** — within ~20 minutes it reuses cached placement/price data.
8. **Do not launch.** Open **Jobs**, find the run with status **Draft**, click **Delete** and confirm (removes its queue and items).

## Optional: peek under the hood

**Your own quota view** (what the API reads):

```bash
az vm list-usage -l eastus2 --query "[?name.value=='lowPriorityCores' || name.value=='cores'].{name:name.value, used:currentValue, limit:limit}" -o table
```

(PowerShell: identical.) Compare *limit − used* with **Quota left** for `eastus2` rows.

**A raw Retail Price** (public, no login):

```bash
curl -s "https://prices.azure.com/api/retail/prices?api-version=2023-01-01-preview&\$filter=serviceName%20eq%20'Virtual%20Machines'%20and%20armRegionName%20eq%20'eastus2'%20and%20armSkuName%20eq%20'Standard_D4as_v5'%20and%20priceType%20eq%20'Consumption'" | head -c 1200
```

```powershell
$u = "https://prices.azure.com/api/retail/prices?api-version=2023-01-01-preview&`$filter=serviceName eq 'Virtual Machines' and armRegionName eq 'eastus2' and armSkuName eq 'Standard_D4as_v5' and priceType eq 'Consumption'"
(Invoke-RestMethod $u).Items | Where-Object { $_.productName -notmatch 'Windows' } | Select-Object skuName, retailPrice
```

Look for the `… Spot` meter vs. the plain one — that's the Spot/PAYG pair in the table (the app ignores Windows and *Low Priority* meters).

**The API call behind the table** (PIN mode; button path: set `WEB_URL` and `PIN` yourself — the PIN you chose and `SPOTFORGE_WEB_URL` from the deployment Outputs):

```bash
WEB_URL=$(azd env get-value SPOTFORGE_WEB_URL); PIN=$(azd env get-value LAB_PIN)
TOKEN=$(curl -s -X POST "$WEB_URL/api/auth/unlock" -H 'Content-Type: application/json' -d "{\"pin\":\"$PIN\"}" | sed -E 's/.*"token":"([^"]+)".*/\1/')
curl -s -X POST "$WEB_URL/api/arbitrage" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"taskType":"image-generation","itemCount":20,"compute":{"mode":"basic","architecture":"amd","priority":50,"schedule":{"type":"immediate"}}}' | head -c 1500
```

```powershell
$WEB_URL = azd env get-value SPOTFORGE_WEB_URL; $PIN = azd env get-value LAB_PIN
$TOKEN = (Invoke-RestMethod -Method Post "$WEB_URL/api/auth/unlock" -ContentType 'application/json' -Body (@{ pin = $PIN } | ConvertTo-Json)).token
$HEADERS = @{ Authorization = "Bearer $TOKEN" }
$body = '{"taskType":"image-generation","itemCount":20,"compute":{"mode":"basic","architecture":"amd","priority":50,"schedule":{"type":"immediate"}}}'
(Invoke-RestMethod -Method Post "$WEB_URL/api/arbitrage" -Headers $HEADERS -ContentType 'application/json' -Body $body).options |
  Select-Object -First 8 rank, region, vmSize, placementScore, spotPricePerHour, estimatedCost, eligible, ineligibleReason
```

(Tokens last 12 hours; the unlock response is `{token, expiresAt}`. With EasyAuth enabled there is no PIN token — use the UI.)

## ✅ Checkpoint

- The table shows at least one eligible row (no eligible rows → see Troubleshooting).
- You can explain why the rank-1 row at priority 0 differs from priority 100 (or why it didn't).
- You saw at least one row made ineligible by price cap or node count, with its reason.
- The draft job is deleted.

## Discussion

1. The cheapest Spot price is rarely rank 1 for a time-sensitive batch. Which two other inputs shifted the ranking?
2. What does a `Low` placement score mean for a 2-node job vs. a 10-node job?
3. Why does the app include the *regular* system node in the cost, and why can that matter more for short, small runs?
4. Why does Launch ignore the 20-minute cache?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Every row ineligible | Read the **Note**. *insufficient regional Spot vCPU quota* → your subscription has no free `lowPriorityCores` in the scanned regions; use another subscription/region. *insufficient regular system-pool quota* → no free regular D4-class cores. *SKU restricted or unavailable* → pick another architecture or SKU. |
| *Spot Placement Score API unavailable … showing Unknown* | Role propagation (wait ~10 min and **Refresh**) or API throttling. Rows still work; `Unknown` can't satisfy a minimum placement score in Activity 5. |
| *rate limited; cached placement scores are marked stale* | Expected under throttling; scores show **Stale** and are weighted conservatively. |
| *Quota unavailable in `<region>`* / *Some retail prices are missing* | Transient API failure for that region; click **Refresh**. |
| Only 10 regions scanned | Scanned regions come from the API's `CANDIDATE_REGIONS`. Narrow them (comma-separated, no spaces). Button: redeploy with **Candidate regions** set (e.g. `eastus2,westus3`). azd: `azd env set SPOTFORGE_CANDIDATE_REGIONS "eastus2,westus3"` then `azd provision`. Empty = built-in list. |

**Next:** [Activity 3 — Your first Spot batch job](../activity-3/README.md)
