# Local development (optional)

You do **not** need this for the workshop. Use it to change the code or run the tests. The local processes run against the Azure resources you deployed (azd path recommended — it grants your user the data-plane roles and keeps the secrets in the azd environment).

> ⚠️ Run the control plane locally with the AKS settings **only if the deployed API is stopped or idle**: the reconciler, scheduler and reaper must be singletons. Without the AKS settings the local API can only do arbitrage and data browsing, which is safe alongside the deployed app.

## Prerequisites

Node.js 20+, Python 3.11+ (worker tests), a completed deployment, and `az login`. After `azd up` your user (the deploying user) already has the Storage and Cosmos data-plane roles. After the Deploy to Azure button it doesn't: grant yourself Storage Blob/Queue Data Contributor on `spotforge<sfx>` and the Cosmos DB Built-in Data Contributor SQL role on `spotforge-cosmos-<sfx>` (see [CONTRACTS.md](CONTRACTS.md#required-rbac-bicep)). Arbitrage also needs Reader and *Compute Recommendations Role* at subscription scope (assumption — if the Placement Score warning appears, grant it).

## 1. Create `src\api\.env`

Values come from `azd env get-values`. The file must be ASCII without BOM. Button path: fill the values by hand from the deployment Outputs (`AZURE_STORAGE_ACCOUNT_NAME`, `AZURE_COSMOS_ACCOUNT_NAME`), your subscription ID and your PIN; use any random string for `AUTH_SECRET` (local tokens only).

```powershell
$e = @{}; azd env get-values | ForEach-Object { if ($_ -match '^([^=]+)="?(.*?)"?$') { $e[$Matches[1]] = $Matches[2] } }
@"
AZURE_SUBSCRIPTION_ID=$($e.AZURE_SUBSCRIPTION_ID)
STORAGE_ACCOUNT_NAME=$($e.AZURE_STORAGE_ACCOUNT_NAME)
COSMOS_ENDPOINT=https://$($e.AZURE_COSMOS_ACCOUNT_NAME).documents.azure.com:443/
COSMOS_DATABASE=spotforge
AUTH_MODE=pin
LAB_PIN=$($e.LAB_PIN)
AUTH_SECRET=$($e.AUTH_SECRET)
"@ | Set-Content src\api\.env -Encoding ascii
```

```bash
eval "$(azd env get-values)"
cat > src/api/.env <<EOF
AZURE_SUBSCRIPTION_ID=$AZURE_SUBSCRIPTION_ID
STORAGE_ACCOUNT_NAME=$AZURE_STORAGE_ACCOUNT_NAME
COSMOS_ENDPOINT=https://$AZURE_COSMOS_ACCOUNT_NAME.documents.azure.com:443/
COSMOS_DATABASE=spotforge
AUTH_MODE=pin
LAB_PIN=$LAB_PIN
AUTH_SECRET=$AUTH_SECRET
EOF
```

The file holds secrets; it is git-ignored — don't commit it. All options are documented in `src\api\.env.example` and [CONTRACTS.md](CONTRACTS.md). The AKS settings (`COMPUTE_RESOURCE_GROUP`, identity client IDs, `ACR_LOGIN_SERVER`, `WORKER_IDENTITY_*`) are optional; without them the UI reports AKS as unavailable.

## 2. Run the API and web

```bash
cd src/api && npm ci && npm run dev      # http://localhost:3001
```

```bash
cd src/web && npm ci && npm run dev      # http://localhost:5173, proxies /api to 3001
```

Unlock with the PIN in `.env` (azd: `azd env get-value LAB_PIN`).

## 3. Tests and builds

| Component | Commands |
| --- | --- |
| API (`src\api`) | `npm test` (vitest), `npm run typecheck`, `npm run build`; one file: `npx vitest run src/services/logic.test.ts` |
| Web (`src\web`) | `npm test`, `npm run build` (`vue-tsc -b && vite build`) |
| Worker (`src\worker`) | `python -m pytest` (see below) |

### Worker tests (no torch needed)

The tests use in-memory fakes, so install only the light dependencies. `torch` has no Windows ARM64 wheel, so don't install the `dev` extra there.

```powershell
cd src\worker
python -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install pytest azure-identity azure-storage-queue azure-storage-blob azure-cosmos requests
python -m pytest
```

```bash
cd src/worker
python -m venv .venv && source .venv/bin/activate   # Git Bash on Windows: .venv/Scripts/activate
pip install pytest azure-identity azure-storage-queue azure-storage-blob azure-cosmos requests
python -m pytest
```

On **Windows ARM64** add `--only-binary cryptography,cffi` to the `pip install` command (no compiler needed).

If you need the real models locally (non-ARM64 only): `pip install -e ".[dev]"` (pulls torch).

## Redeploy your changes

Back in the cloud: button path — push to your fork and redeploy with **Advanced → Source repo URL / Source ref** pointing at it; azd path — `azd deploy api` / `azd deploy web`; worker changes need `azd env set SPOTFORGE_REBUILD_WORKER true` and `azd hooks run postprovision`. See [DEPLOYMENT_GUIDE.md](../DEPLOYMENT_GUIDE.md).
