# Copilot instructions — SpotForge

SpotForge is an Azure workshop app: it runs batch Hugging Face jobs on ephemeral AKS clusters built from Spot VMs, choosing regions by live arbitrage (quota + Spot Placement Score + Retail Prices). Normative interfaces are in `docs/CONTRACTS.md` — change it first, then update consumers. Product spec: `SpotForge-PRP.md`.

## Layout

| Path | Contents |
| --- | --- |
| `src/api` | Express + TypeScript control plane (routes, arbitrage, jobs reconciler, scheduler, reaper, AKS/Karpenter manifests) |
| `src/web` | Vue 3 + Vite SPA, nginx proxy (`nginx/default.conf.template`) |
| `src/worker` | Python HF worker (`Dockerfile`, `Dockerfile.cuda`, `multiarch-manifest.acr.yaml`) |
| `infra/` | `main.bicep` (subscription scope, single source), `modules/` (incl. `build-images.bicep`), `hooks/{preprovision,postprovision,postdeploy}.{ps1,sh}` (azd), `azuredeploy.json` (compiled from `main.bicep`, committed), `azuredeploy.portal.json` (portal form), `scripts/` |
| `azure.yaml` | azd project (`api`, `web` services; remote ACR build) |
| `activity-1..7` | Workshop READMEs: 1 = Deploy to Azure button (primary) or `azd up` (developer path), 2–7 = scenarios in the deployed UI; `activity-7/cleanup.*` = backstop teardown |
| `docs/` | `CONTRACTS.md`, `LOCAL_DEV.md`, diagrams |

## Build, test, run

| Task | Command |
| --- | --- |
| API dev / typecheck / build / test | `cd src/api; npm run dev` / `npm run typecheck` / `npm run build` / `npm test` |
| Single API test | `cd src/api; npx vitest run src/services/logic.test.ts` |
| Web dev / build / test | `cd src/web; npm run dev` / `npm run build` (`vue-tsc -b && vite build`) / `npm test` |
| Worker tests | `cd src/worker; python -m pytest` (light deps only; `pip install pytest azure-identity azure-storage-queue azure-storage-blob azure-cosmos requests`; add `--only-binary cryptography,cffi` on Windows ARM64) |
| Deploy everything | README **Deploy to Azure** button (portal form), or `azd up` |
| Regenerate button template after Bicep edits | `.\infra\scripts\build-azuredeploy.ps1` (CI `validate-template.yml` fails on drift) |
| Redeploy | Button: rerun the form with the same subscription/region/workshop name (regenerates auth secrets, rebuilds images). azd: `azd deploy api` / `azd deploy web` / `azd provision` |
| Rebuild worker image | `azd env set SPOTFORGE_REBUILD_WORKER true` then `azd hooks run postprovision` |
| Teardown | Button: `az group delete -n rg-spotforge-<sfx>` and `rg-spotforge-compute-<sfx>`. azd: `azd down --purge --force` |

Local run details: `docs/LOCAL_DEV.md`. Deployment reference: `DEPLOYMENT_GUIDE.md`.

## Deployment paths

- Two paths share `infra/main.bicep`: the **Deploy to Azure** button (`azuredeploy.json` + `azuredeploy.portal.json`, `deployImagesFromSource=true`: a deployment script with UAMI `spotforge-deploy-<sfx>` builds images in ACR from Git) and **azd** (`main.parameters.json` passes `deployImagesFromSource=false`; hooks build images). Keep both working; form output names must match template parameter names.
- Docs must give both-path guidance: e.g. "PIN: the one you chose in the form (azd: `azd env get-value LAB_PIN`)"; resource names derive from `<sfx>` (the `rg-spotforge-<sfx>` name) when there's no azd environment.

## azd conventions

- `preprovision` generates `LAB_PIN`, `AUTH_SECRET`, `PROXY_SHARED_SECRET` once; never rotate or print them in docs/logs.
- Optional inputs: `HF_TOKEN`, `SPOTFORGE_BUILD_CUDA`, `SPOTFORGE_REBUILD_WORKER`, `SPOTFORGE_AUTH_MODE`, `SPOTFORGE_EASYAUTH` + `SPOTFORGE_ENTRA_CLIENT_ID/_SECRET`, `SPOTFORGE_ALLOWED_PRINCIPAL_ID`.
- Bicep outputs become azd env values (`AZURE_RESOURCE_GROUP`, `SPOTFORGE_COMPUTE_RG`, `SPOTFORGE_SUFFIX`, `SPOTFORGE_WEB_URL`, `SPOTFORGE_API_APP_NAME`, identity client IDs, …).
- `az acr build --platform` is single-platform; the worker `-amd64`/`-arm64` tags are merged into `v1` by `src/worker/multiarch-manifest.acr.yaml` in the `postprovision` hook. The Deploy-to-Azure path builds arm64 with a background quick build, then `arm64-stitch.acr.yaml` publishes `v1`; never build arm64 in a multi-step `az acr run` `build:` step (it runs on amd64).
- Two resource groups: `rg-spotforge-<sfx>` (control plane) and `rg-spotforge-compute-<sfx>` (ephemeral AKS clusters).

## Architecture notes

- Web (public) proxies `/api` to the API (internal) and adds `X-SpotForge-Proxy-Key`. Managed identities only; no keys or connection strings.
- The API runs singletons (reconciler, scheduler, reaper): keep exactly one replica.
- Job state machine and eviction/retry semantics (queue visibility timeout, attempt-specific blobs, poison queue after `MAX_ATTEMPTS`) are defined in `docs/CONTRACTS.md`.
- Arbitrage results are cached (`SNAPSHOT_TTL_MINUTES`); launch, scheduler and revalidation use fresh data.

## Conventions and safety invariants

- Never put tokens in URLs; the HF token is a Container App secret and per-run tokens are refused.
- Missing price or quota data makes a row ineligible — never treat as free.
- Deadline in a Spot window relaxes only price/score targets, never quota, SKU restrictions or the price cap.
- Clusters must always be deletable: keep the TTL and reaper behavior intact.
- Docs: UI labels, routes, env vars and statuses mentioned in activities must exist in the code. Bash blocks use forward slashes and quoted placeholders; give PowerShell variants where they differ.
- Keep the two hooks (`.ps1`/`.sh`) behaviorally identical.
