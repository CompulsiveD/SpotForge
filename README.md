# SpotForge — Azure Spot batch workshop

SpotForge runs batch AI jobs (image generation, text extraction, transcription, embeddings) on **ephemeral AKS clusters built from Azure Spot VMs**. It picks the cheapest viable region live (quota + Spot Placement Score + Retail Prices), survives evictions with a queue, and records the provenance of every output.

You deploy it with one click, then learn by running scenarios in the web UI.

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#view/Microsoft_Azure_CreateUIDef/CustomDeploymentBlade/uri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.json/uiFormDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.portal.json)

## Quickstart

**Option A — Deploy to Azure (recommended, no local tools).** You need a browser, an Azure subscription where you are **Owner** (or Contributor + User Access Administrator — the template creates role assignments), and Spot vCPU quota (`lowPriorityCores`) in at least one region to run jobs.

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#view/Microsoft_Azure_CreateUIDef/CustomDeploymentBlade/uri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.json/uiFormDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2FCompulsiveD%2FSpotForge%2Fmain%2Finfra%2Fazuredeploy.portal.json)

Fill in the form (subscription, region, workshop name, a Lab PIN you choose) → **Review + create**. It takes ~20–30 minutes (a deployment script builds the images in ACR from GitHub). Then open the deployment's **Outputs** tab, copy `SPOTFORGE_WEB_URL` and unlock the UI with your PIN. Azure CLI (or Cloud Shell) is optional — useful for the eviction scenario and teardown. Details: [Activity 1](activity-1/README.md).

**Option B — developer path (`azd`).** Needs `azd` ≥ 1.10, Azure CLI ≥ 2.60, git, and on Windows **PowerShell 7 (`pwsh`)** (the azd hooks need it; Windows PowerShell 5.1 is not enough: `winget install Microsoft.PowerShell`). No Docker needed.

```bash
git clone https://github.com/CompulsiveD/SpotForge.git
cd SpotForge
azd auth login
az login
azd up
```

`azd up` takes ~30–40 minutes the first time and prints the web URL and Lab PIN. Retrieve them later with `azd env get-value SPOTFORGE_WEB_URL` and `azd env get-value LAB_PIN`.

## Activities

| # | Activity | You will |
| --- | --- | --- |
| 1 | [Deploy SpotForge to Azure](activity-1/README.md) | Click **Deploy to Azure** (or `azd up`), unlock the UI, sanity-check the deployment |
| 2 | [Find the cheapest viable Spot region](activity-2/README.md) | Read the arbitrage table: quota, placement score, price, ranking |
| 3 | [Your first Spot batch job](activity-3/README.md) | Launch an image batch, follow Mission Control, inspect provenance |
| 4 | [Survive a Spot eviction](activity-4/README.md) | Simulate an eviction and watch the queue recover |
| 5 | [Multi-SKU fallback with NAP and Spot windows](activity-5/README.md) | Use Karpenter and the Spot-window scheduler |
| 6 | [Multi-modal jobs, benchmarks and export](activity-6/README.md) | Compare tasks/architectures, export results |
| 7 | [Cleanup and the reaper](activity-7/README.md) | Verify the safety nets, check cost, delete the resource groups (or `azd down`) |

## Architecture

![SpotForge architecture](docs/architecture.svg)

- **Web** (Vue + nginx Container App) is the only public endpoint; it proxies `/api` to the API.
- **API** (Express/TypeScript Container App, one replica) runs the arbitrage engine, job reconciler, scheduler and reaper.
- **Cosmos DB** (jobs, provenance), **Storage** (artifacts + per-job queues), **ACR** and **Log Analytics** live in the control resource group.
- Each job creates a temporary **AKS cluster with Spot workers** in a separate compute resource group, and deletes it when finished.
- Five managed identities (control, aks, kubelet, worker, web), plus a sixth (`deploy`) for the image-build deployment script on the button path; no keys or connection strings.

Detailed diagram: [docs/architecture-detailed.svg](docs/architecture-detailed.svg). Production reference (Front Door, private endpoints, hub-spoke; **not deployed by the workshop**): [docs/architecture-production-reference.svg](docs/architecture-production-reference.svg). Contracts: [docs/CONTRACTS.md](docs/CONTRACTS.md).

## Repository layout

| Path | Contents |
| --- | --- |
| `src/api` | Express API (TypeScript) |
| `src/web` | Vue app + nginx |
| `src/worker` | Python Hugging Face worker image |
| `infra/` | `main.bicep`, `modules/`, azd hooks (`hooks/`), and the Deploy to Azure files (`azuredeploy.json` compiled from `main.bicep`, `azuredeploy.portal.json` form, `scripts/`) |
| `azure.yaml` | azd project definition |
| `activity-1` … `activity-7` | Workshop instructions (`activity-7/cleanup.*` = backstop teardown) |
| `docs/` | Contracts, local dev, diagrams |

## Cost and cleanup

Idle cost is small (two Container Apps, ACR, serverless Cosmos, Storage). **A running Spot cluster bills until its job ends.** The app deletes clusters on completion, cancel, max-TTL (default 2 h) and via a reaper. When done, delete both resource groups (`<sfx>` is the suffix of `rg-spotforge-<sfx>`):

```bash
az group delete -n rg-spotforge-<sfx> --yes
az group delete -n rg-spotforge-compute-<sfx> --yes
```

azd path: `azd down --purge --force`. Details: [Activity 7](activity-7/README.md).

## More

- [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) — deployment reference (Deploy to Azure form, azd variables and hooks, tuning, EasyAuth, teardown, troubleshooting)
- [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md) — optional local development and tests
- [SpotForge-PRP.md](SpotForge-PRP.md) — original product requirements
