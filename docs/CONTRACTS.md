# SpotForge — Implementation Contracts

This document is the single source of truth for interfaces shared between the
control plane (backend), SPA (frontend), batch worker, Kubernetes manifests, and
Bicep infrastructure (`infra/`). Change it first, then update every consumer.

## Repository layout

Deployed with the **Deploy to Azure** button (portal form over `infra/azuredeploy.json`; workshop default) or Azure Developer CLI (`azd`, developer path). See `../DEPLOYMENT_GUIDE.md`.

| Path | Owner | Contents |
| --- | --- | --- |
| `infra/main.bicep` + `infra/modules/` | Infra | Subscription-scope template: control and compute resource groups, Storage (blob + queues), Cosmos DB serverless, Log Analytics, ACR (Standard, admin user disabled), Container Apps env + API (internal ingress) and web (external ingress) apps, managed identities, RBAC, compute resource group, Lab PIN secret, optional EasyAuth, data-plane RBAC for the deploying user (`principalId`, azd path), image build deployment script (`deployImagesFromSource`, button path) |
| `infra/modules/build-images.bicep` | Infra | Button path only: deploy UAMI, its roles (Contributor on ACR, custom *SpotForge Provider Registrar* at subscription) and the `deploymentScripts` resource that builds api/web/worker images in ACR from Git |
| `infra/scripts/` | Infra | Deployment-script body (`build-images.sh`, loaded via `loadTextContent`) and `build-azuredeploy.ps1` (regenerates `azuredeploy.json`) |
| `infra/azuredeploy.json` | Infra | Compiled ARM from `main.bicep` for the Deploy to Azure button; committed, must stay in sync |
| `infra/azuredeploy.portal.json` | Infra | Portal Form view (uiFormDefinition): Basics / Workshop settings / Advanced tabs mapped to template parameters |
| `.github/workflows/validate-template.yml` | Infra | CI: bicep build drift check vs `azuredeploy.json`, form JSON parse, form outputs ⊆ template parameters |
| `infra/hooks/{preprovision,postprovision,postdeploy}.{ps1,sh}` | Infra | azd path only: generate secrets and register providers; build the worker image; print URL and PIN |
| `azure.yaml` | Infra | azd project: `api` and `web` services (remote ACR build) |
| `src/api/` | Backend | Express + TypeScript control plane API, scheduler, reaper, orchestrator |
| `src/web/` | Frontend | Vue 3 + TypeScript + Vite SPA, `nginx/default.conf.template` (SPA routing + `/api` proxy) |
| `src/worker/` | Worker | Python Hugging Face batch worker, `Dockerfile` (CPU, multi-arch amd64/arm64), `Dockerfile.cuda`, `multiarch-manifest.acr.yaml` (azd and manual re-publish), `arm64-stitch.acr.yaml` + `stitch-arm64.sh` (button path: background multi-arch publish after the arm64 quick build) |
| `activity-1/` .. `activity-7/` | Docs | Workshop: deploy (button or azd), then scenario walkthroughs; `activity-7/cleanup.{sh,ps1}` backstop teardown |
| `docs/` | Docs | This file, `LOCAL_DEV.md`, `architecture.svg`, `architecture-detailed.svg` (deep dive), `architecture-production-reference.svg` (not deployed) |

Each service has its own Dockerfile and uses its own folder as the build context
(e.g. `az acr build -f src/api/Dockerfile src/api`).
## Naming

`<suffix>` = `take(uniqueString(subscription().id, environmentName, location), 4)` (`environmentName` = the form's *Workshop name* or the azd environment name).

| Resource | Name |
| --- | --- |
| Control resource group | `rg-spotforge-<suffix>` (default location `eastus2`) |
| Ephemeral compute resource group | `rg-spotforge-compute-<suffix>` (holds every ephemeral AKS cluster) |
| Storage account | `spotforge<suffix>` |
| Blob container | `artifacts` |
| Cosmos account / database | `spotforge-cosmos-<suffix>` / `spotforge` |
| Log Analytics | `spotforge-logs-<suffix>` |
| ACR | `spotforgeacr<suffix>` |
| Container Apps env | `spotforge-env-<suffix>` |
| Backend / frontend apps | `spotforge-api-<suffix>` / `spotforge-web-<suffix>` |
| Control-plane UAMI | `spotforge-control-<suffix>` |
| AKS cluster UAMI | `spotforge-aks-<suffix>` |
| AKS kubelet UAMI | `spotforge-kubelet-<suffix>` (AcrPull on ACR) |
| Worker UAMI | `spotforge-worker-<suffix>` (federated per cluster at runtime) |
| Web UAMI | `spotforge-web-<suffix>` (AcrPull on ACR only; web Container App image pull) |
| Deploy UAMI (button path only) | `spotforge-deploy-<suffix>` (Contributor on ACR + custom role *SpotForge Provider Registrar* at subscription; runs the image-build deployment script) |
| Ephemeral AKS cluster | `sf-<jobHex>` (`jobHex` = job UUID without dashes, 32 lowercase hex chars) |

Images: `spotforge-api:<tag>`, `spotforge-web:<tag>`, `spotforge-worker:<tag>` (multi-arch
manifest amd64+arm64), `spotforge-worker:<tag>-cuda` (amd64 CUDA).

## Cosmos DB (database `spotforge`, serverless, Entra auth — keys not used)

| Container | Partition key | Purpose |
| --- | --- | --- |
| `jobs` | `/id` | `BatchJob` documents |
| `items` | `/jobId` | `WorkItem` provenance (id = itemId) |
| `events` | `/jobId` | `JobEvent` lifecycle log |
| `snapshots` | `/kind` | Cached arbitrage inputs; container default TTL 1800 s |

## Storage

- Blob container `artifacts`; outputs at `jobs/{jobId}/{itemId}-{attemptId}.{ext}` (attempt-specific so concurrent/duplicate attempts never overwrite each other; the winning path is stored on the Cosmos item). Exports are streamed, not stored.
- One queue per job: `job-{jobHex}` and poison queue `job-{jobHex}-poison`. Messages are sent with TTL `-1` (never expire) so drafts/scheduled jobs never silently lose work. Queues are deleted when the job reaches a terminal state.
- Queue messages are **base64-encoded JSON** (`QueueMessage` below).
- Worker visibility timeout: `VISIBILITY_TIMEOUT_SECONDS` (default 300). Messages with `dequeueCount > MAX_ATTEMPTS` (default 5) go to the poison queue and the item is marked `failed`.
- Identity-based auth everywhere (`DefaultAzureCredential` / workload identity). No connection strings or account keys.

## Shared types (TypeScript notation; mirror in backend `src/models/`, frontend `src/types/`, worker dataclasses)

```ts
type TaskType = "image-generation" | "text-extraction" | "audio-transcription" | "embeddings";
type Architecture = "intel" | "amd" | "arm64" | "gpu";
type ConfigMode = "basic" | "advanced";
type PlacementScore = "High" | "Medium" | "Low" | "RestrictedSkuNotAvailable" | "DataNotFoundOrStale" | "Unknown";

type JobStatus =
  | "initializing"   // items being written + enqueued; not launchable yet
  | "draft"          // all items persisted AND enqueued; launchable
  | "scheduled"      // waiting for Spot window
  | "provisioning"   // quota checked, creating AKS
  | "pulling-model"  // workers starting / downloading model
  | "processing"
  | "draining"       // queue empty, waiting for in-flight items
  | "deleting"       // tearing down AKS
  | "completed" | "failed" | "cancelled";

interface ScheduleConfig {
  type: "immediate" | "spot-window";
  targetMaxPricePerHour?: number;   // per Spot node
  minPlacementScore?: "High" | "Medium" | "Low";
  deadline?: string;                // ISO; launch best available at deadline
}

interface ComputeConfig {
  mode: ConfigMode;
  architecture: Architecture;
  priority: number;                 // 0 = lowest cost .. 100 = fastest completion
  vmSkus?: string[];                // advanced
  maxSpotPricePerHour?: number;     // advanced; -1 = uncapped (up to PAYG)
  nodeCount?: number;               // advanced; default 2 (1..10)
  zones?: string[];                 // advanced
  napEnabled?: boolean;             // advanced
  schedule: ScheduleConfig;
}

interface RegionOption {           // one row in the ranked arbitrage table
  region: string;
  vmSize: string;
  architecture: Architecture;
  vcpusPerNode: number;
  spotPricePerHour: number | null;
  paygPricePerHour: number | null;
  systemPoolPricePerHour: number | null;  // regular system node, PAYG
  placementScore: PlacementScore;
  spotQuotaAvailable: number;       // remaining lowPriorityCores
  regularQuotaAvailable: number;    // remaining family cores for the system pool
  nodeCount: number;
  estimatedMinutes: number;
  estimatedCost: number;            // Spot workers + system pool (+ ~10 min provisioning overhead)
  estimatedPaygCost: number;        // same run on PAYG workers
  savingsPct: number;
  eligible: boolean;
  ineligibleReason?: string;
  rank: number;                     // 1 = best; ineligible rows ranked after eligible
}

interface ArbitrageResult {
  generatedAt: string;
  architecture: Architecture;
  taskType: TaskType;
  itemCount: number;
  options: RegionOption[];
  warnings: string[];               // e.g. "Spot Placement Score API unavailable; showing Unknown"
}

interface ActivityStep {
  id: string;                      // stable within one operation; updates replace this step
  parentId?: string;               // optional high-level step containing this detail
  label: string;
  status: "running" | "completed" | "warning" | "failed";
  detail?: string;                 // safe, human-readable summary; never credentials/provider bodies
  timestamp: string;               // ISO, when this update was produced
}

type ArbitrageStreamEvent =
  | { type: "progress"; step: ActivityStep }
  | { type: "heartbeat" }
  | { type: "result"; result: ArbitrageResult }
  | { type: "error"; message: string };

// Optional, verified ARM IDs; missing context produces no link, never a guessed ID.
interface PortalResources {
  controlResourceGroup?: string;
  computeResourceGroup?: string;
  storageAccount?: string;
  cosmosAccount?: string;
  containerRegistry?: string;
  logs?: string;
}

interface JobSelection extends RegionOption { selectedAt: string; }

interface JobCounts { total: number; pending: number; inFlight: number; completed: number; failed: number; retried: number; }

interface JobCosts { spotCost: number; systemPoolCost: number; paygEquivalentCost: number; savingsPct: number; nodeHours: number; }

interface BatchJob {
  id: string;                       // UUID
  name: string;
  taskType: TaskType;
  modelId: string;
  useHfToken: boolean;
  compute: ComputeConfig;
  status: JobStatus;
  queueName: string;
  poisonQueueName: string;
  selection?: JobSelection;
  cluster?: { name: string; resourceGroup: string; region: string; resourceId?: string; status: string; nap: boolean };
  counts: JobCounts;
  costs: JobCosts;
  evictions: number;
  activeNodes: number;
  activePods: number;
  throughputPerMin: number;
  avgSecondsPerItem: number;
  cancelRequested?: boolean;
  systemPool?: { vmSize: string; pricePerHour: number | null };
  effectiveSkus?: string[];         // SKU set used (NAP may use several)
  error?: string;
  createdAt: string; launchedAt?: string; processingStartedAt?: string; completedAt?: string;
  expiresAt?: string;               // max-TTL for the cluster (launch + MAX_CLUSTER_TTL_MINUTES)
}

interface WorkItem {
  id: string;                       // itemId (UUID)
  jobId: string;
  index: number;
  taskType: TaskType;
  input: Record<string, unknown>;   // the task payload
  status: "pending" | "processing" | "completed" | "failed";
  attempts: number;                 // = max dequeueCount observed
  modelId?: string;
  nodeName?: string; podName?: string;
  vmSize?: string; architecture?: string; region?: string; priority?: "Spot" | "Regular";
  spotPricePerHour?: number;
  inferenceMs?: number;
  outputBlob?: string;              // blob name within `artifacts`
  outputContentType?: string;
  outputPreview?: string;           // short text preview for text tasks
  error?: string;
  startedAt?: string; completedAt?: string;
}

interface JobEvent { id: string; jobId: string; timestamp: string; phase: JobStatus | "quota-checked" | "eviction" | "info" | "error"; message: string; }

interface QueueMessage { itemId: string; jobId: string; index: number; taskType: TaskType; payload: Record<string, unknown>; }
```

### Task payloads (`QueueMessage.payload` / `WorkItem.input`)

| Task | Payload | Output |
| --- | --- | --- |
| `image-generation` | `{ prompt, negativePrompt?, steps (1-4), width (512), height (512), seed }` | `image/png` |
| `text-extraction` | `{ text, fields: string[] }` | `application/json` (`{ fields: {...}, raw }`) |
| `audio-transcription` | `{ dataset: "hf-internal-testing/librispeech_asr_dummy", split: "validation", index }` | `application/json` (`{ text, reference? }`) |
| `embeddings` | `{ text, kind: "document" \| "dna" }` | `application/json` (`{ dimensions, vector, norm }`) |

Default models (ungated): image `stabilityai/sd-turbo`; text `Qwen/Qwen2.5-0.5B-Instruct`;
audio `openai/whisper-tiny`; embeddings `BAAI/bge-small-en-v1.5`.

## Control-plane REST API (prefix `/api`; JSON)

All routes except `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/unlock` require auth.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/health` | | `{ status: "ok" }` |
| GET | `/auth/status` | | `{ mode: "pin" \| "easyauth" \| "none", authenticated: boolean, user?: string }` |
| POST | `/auth/unlock` | `{ pin }` | `{ token, expiresAt }` (HMAC-signed, 12 h) |
| GET | `/config` | | `{ regions, architectures: {arch: vmSkus[]}, taskTypes: {task: {defaultModel, curatedModels[]}}, features: { arbitrage, aks, nap, hfToken }, portalResources: PortalResources }` |
| POST | `/jobs` | `{ name?, taskType, itemCount (10-200), theme? }` | `BatchJob` (status `draft`; items created + enqueued) |
| GET | `/jobs` | | `BatchJob[]` (newest first) |
| GET | `/jobs/:id` | | `BatchJob` |
| DELETE | `/jobs/:id` | | 204 (only terminal or draft; deletes items, events, blobs, queues) |
| POST | `/arbitrage` | `{ taskType, itemCount, compute: ComputeConfig }` | `ArbitrageResult` |
| POST | `/jobs/:id/launch` | `{ compute: ComputeConfig, modelId, useHfToken, selection?: { region, vmSize } }` | `BatchJob` (`provisioning` or `scheduled`) |
| POST | `/jobs/:id/cancel` | | `BatchJob` (teardown begins) |
| GET | `/jobs/:id/events` | | `JobEvent[]` (oldest first) |
| GET | `/jobs/:id/metrics` | | `{ job: BatchJob, queue: { visible, poison }, nodes: [{ name, vmSize, arch, priority, ready }], series: [{ t, completed, throughputPerMin, spotCost }] }` |
| GET | `/items` | `jobId?, taskType?, architecture?, region?, modelId?, status?, limit?, continuation?` | `{ items: WorkItem[], continuation? }` |
| GET | `/items/:jobId/:itemId/output` | | streams blob (correct content type) |
| GET | `/jobs/:id/export` | | `application/zip` stream: outputs + `manifest.jsonl` (one `WorkItem` per line) |
| GET | `/benchmarks` | | `[{ jobId, name, taskType, architecture, region, vmSize, modelId, items, costPer100, avgSecondsPerItem, runtimeMinutes, savingsPct, completedAt }]` |
| GET | `/spot/reaper` | | `{ lastRunAt, clusters: [{ name, jobId, expiresAt, status }] }` |

Auth header: `Authorization: Bearer <token>` (see "Hardening rules → Auth").

### Region discovery progress

`POST /arbitrage` keeps its existing JSON response by default. With
`Accept: application/x-ndjson`, it streams newline-delimited `ArbitrageStreamEvent`
records over the same authenticated POST (no tokens in URLs). Input validation
still returns normal HTTP errors before streaming begins. The stream disables
proxy buffering/caching, sends heartbeats during long reads, and ends with exactly
one `result` or `error` record. A disconnected client stops receiving updates;
shared cache reads may finish independently. Stream errors expose only a safe
summary; clients must treat premature EOF as a failure, never a successful scan.

Progress reports actual starts/completions for SKU restrictions, quota, placement
scores, regional pricing/eligibility and final ranking. Details nest under these
steps by `parentId`. Cached reads are permitted and described as such; progress
must not imply fresh data when a cache was used. Missing Azure data retains the
existing warnings and eligibility rules.

## Mission Control activity visualization

- The job page presents a simplified live architecture: control plane and job queue
  -> ephemeral AKS / Hugging Face workers -> durable Blob outputs.
- Activity is derived from the existing `BatchJob`, metrics and lifecycle events;
  animation indicates the current phase, not measured bytes, download percentage,
  Azure deployment substeps or an estimated completion time.
- Show a plain-language current action, next step, time in the current phase when
  its timestamp is known, and metrics refresh freshness. Stop activity animations
  for terminal jobs, cancellation requests, failed metrics refreshes or metrics
  older than 15 seconds. Respect `prefers-reduced-motion`.
- Only completed items indicate saved outputs. Settled items include failures;
  an empty queue does not mean that processing or cleanup is complete.
- Keep lifecycle history, counters, nodes and events available below the diagram.
- Make total run elapsed time distinct from time in the current phase; completed
  durations freeze at the recorded end timestamp. No invented ETAs.
- All main pages show request/activity state, elapsed duration and expandable
  details where work is performed. Failed refreshes preserve prior data and label
  it as potentially stale; cancellation/superseded requests cannot overwrite newer logs.
- Azure portal links use only known ARM IDs from authenticated config or job
  cluster metadata; derive cluster IDs only from a known subscription and the
  recorded cluster resource group/name. Open `https://portal.azure.com/` in a new
  tab with `rel="noopener noreferrer"`. Never include auth tokens or secrets.

## Control-plane environment variables (`src/api/.env.example`)

| Var | Default | Notes |
| --- | --- | --- |
| `PORT` | `3001` | |
| `AZURE_SUBSCRIPTION_ID` | — | required |
| `AZURE_CLIENT_ID` | — | UAMI client id when deployed (DefaultAzureCredential) |
| `STORAGE_ACCOUNT_NAME` | — | required |
| `ARTIFACTS_CONTAINER` | `artifacts` | |
| `COSMOS_ENDPOINT` | — | required |
| `COSMOS_DATABASE` | `spotforge` | |
| `AUTH_MODE` | `pin` | `pin` \| `easyauth` \| `none` |
| `LAB_PIN` | — | required when `AUTH_MODE=pin` |
| `AUTH_SECRET` | — | random HMAC key for tokens (required in pin mode; azd: generated once by the preprovision hook; button: generated by the template on every deployment) |
| `PROXY_SHARED_SECRET` | — | required in `easyauth` mode; nginx sends it as `X-SpotForge-Proxy-Key` |
| `SYSTEM_POOL_VM_SIZES` | `Standard_D4as_v5,Standard_D4s_v5,Standard_D4ads_v5` | ordered candidates for the regular 1-node system pool (independent of worker arch) |
| `CANDIDATE_REGIONS` | `eastus,eastus2,westus2,westus3,centralus,southcentralus,northeurope,westeurope,uksouth,swedencentral` | regions scanned |
| `COMPUTE_RESOURCE_GROUP` | — | ephemeral AKS RG; enables AKS features |
| `AKS_CLUSTER_IDENTITY_ID` | — | resource id of `spotforge-aks-<suffix>` |
| `AKS_KUBELET_IDENTITY_ID` | — | resource id of `spotforge-kubelet-<suffix>` |
| `WORKER_IDENTITY_ID` | — | resource id of `spotforge-worker-<suffix>` |
| `WORKER_IDENTITY_CLIENT_ID` | — | client id of the worker UAMI |
| `ACR_LOGIN_SERVER` | — | e.g. `spotforgeacrab12.azurecr.io` |
| `WORKER_IMAGE` | `spotforge-worker:v1` | repo:tag in ACR |
| `WORKER_IMAGE_CUDA` | `spotforge-worker:v1-cuda` | |
| `HF_TOKEN` | — | optional secret; never returned by the API |
| `LOG_ANALYTICS_WORKSPACE_ID` | — | resource id; enables Container Insights on ephemeral clusters |
| `MAX_CLUSTER_TTL_MINUTES` | `120` | |
| `SCHEDULER_INTERVAL_SECONDS` | `300` | Spot-window polling |
| `MONITOR_INTERVAL_SECONDS` | `15` | job monitor loop |
| `REAPER_INTERVAL_SECONDS` | `300` | orphan reaper loop |
| `SNAPSHOT_TTL_MINUTES` | `20` | placement score / price cache (15-30) |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | — | optional |

The backend runs as a **single replica** (scheduler, monitor and reaper are in-process loops).

## Ephemeral AKS contract (created by the control plane)

- Created in `COMPUTE_RESOURCE_GROUP`, location = selected region, tags:
  `spotforge-job=<jobId>`, `spotforge-expires-at=<ISO>`, `spotforge-managed=true`.
- Identity: user-assigned `AKS_CLUSTER_IDENTITY_ID`; kubelet identity `AKS_KUBELET_IDENTITY_ID` (AcrPull pre-granted → no runtime role assignments).
- OIDC issuer + workload identity enabled. After creation the control plane creates a federated credential on the worker UAMI:
  name `sf-<jobHex>`, issuer = cluster OIDC issuer, subject `system:serviceaccount:spotforge:spotforge-worker`, audience `api://AzureADTokenExchange`. Deleted on teardown.
- Local accounts enabled; the control plane uses `listClusterAdminCredentials` to obtain kubeconfig.
- **Without NAP:** cluster created with only the `system` pool (mode System, Regular, 1 node, first SKU from `SYSTEM_POOL_VM_SIZES` with regular quota — the same SKU is used for admission and pricing); then the `spot` user pool is added via the agent-pool API (`scaleSetPriority: Spot`, `scaleSetEvictionPolicy: Delete`, `spotMaxPrice` (hard cap, `-1` = up to PAYG), zones, Cluster Autoscaler enabled `minCount 1 .. maxCount nodeCount` so evicted capacity is replaced, taint `kubernetes.azure.com/scalesetpriority=spot:NoSchedule`).
- **With NAP:** `nodeProvisioningProfile.mode = Auto`, network plugin `azure` overlay + `cilium` dataplane; system pool as above (no Cluster Autoscaler). After CRDs are ready the control plane applies a Karpenter `NodePool` named `spotforge-spot` (`karpenter.sh/v1`, `nodeClassRef` → `AKSNodeClass` `default`, `karpenter.azure.com/v1beta1`) requiring `karpenter.sh/capacity-type In [spot]`, `kubernetes.io/arch` (intel/amd/gpu → `amd64`, arm64 → `arm64`), `karpenter.azure.com/sku-name In <diversified SKUs whose snapshot Spot price ≤ cap>`, zones if set, CPU `limits` = nodeCount × vCPUs, and the same Spot taint. NAP cannot enforce a Spot price cap; the cap is applied only by filtering SKUs (documented as best-effort).
- Kubernetes objects (namespace `spotforge`): ServiceAccount `spotforge-worker` (annotation `azure.workload.identity/client-id`), Deployment `spotforge-worker` (pod-template label `azure.workload.identity/use: "true"`, `serviceAccountName: spotforge-worker`, replicas = node count, toleration for the Spot taint, nodeSelector `kubernetes.io/arch` plus `kubernetes.azure.com/scalesetpriority: spot` (fixed pool) or `karpenter.sh/capacity-type: spot` (NAP), CPU/memory requests sized to ~one pod per node, `topologySpreadConstraints` across hostname; GPU requests `nvidia.com/gpu: 1`), and for GPU the NVIDIA device plugin DaemonSet (tolerating the Spot and `sku=gpu` taints).
- Completion: derived from **Cosmos item documents** (count by status), never from counters or queue length: job is done when `completed + failed == total`. Queue emptiness alone is **not** completion (in-flight messages are invisible). Then status `deleting` → delete AKS cluster + federated credential + job queues → terminal status (`completed` if no failures or some succeeded, `failed` if all failed or TTL expired before done, `cancelled` if cancel requested).
- Reaper: every `REAPER_INTERVAL_SECONDS`, delete any cluster in `COMPUTE_RESOURCE_GROUP` tagged `spotforge-managed=true` whose `spotforge-expires-at` has passed or whose job is terminal/missing; also delete orphaned `sf-*` federated credentials, and settle the job (status `failed`, error "max TTL expired") via the reconciler.

## Worker environment (set by the control plane on the Deployment)

| Var | Notes |
| --- | --- |
| `JOB_ID`, `TASK_TYPE`, `MODEL_ID` | |
| `STORAGE_ACCOUNT_NAME`, `QUEUE_NAME`, `POISON_QUEUE_NAME`, `ARTIFACTS_CONTAINER` | |
| `COSMOS_ENDPOINT`, `COSMOS_DATABASE` | |
| `AZURE_CLIENT_ID` | injected by workload identity webhook |
| `REGION`, `ARCHITECTURE` | from selection |
| `SPOT_PRICES_JSON` | `{"Standard_D4as_v5": 0.034, ...}` per-SKU Spot $/hr snapshot |
| `NODE_NAME`, `POD_NAME` | downward API |
| `HF_TOKEN` | optional, from k8s Secret `spotforge-hf` |
| `VISIBILITY_TIMEOUT_SECONDS` (300), `MAX_ATTEMPTS` (5), `IDLE_EXIT_SECONDS` (0 = never) | |

The worker reads `vmSize`, `location`, and `priority` from IMDS
(`http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01`, header `Metadata: true`)
with env fallbacks, and polls IMDS Scheduled Events to stop taking new messages on `Preempt`.

Startup token checks request `https://storage.azure.com/.default` and
`https://cosmos.azure.com/.default`. The Cosmos account endpoint (including its
optional `:443` port) is a data-plane URL, not the audience for this startup check.
Keep bounded federation-propagation retries; do not derive the startup token scope
from `COSMOS_ENDPOINT`.

Per-message algorithm: receive (visibility timeout) → read item; if already terminal (`completed`/`failed`) delete message and continue → if `dequeue_count > MAX_ATTEMPTS` send to poison, mark item `failed` (ETag-conditional, only if not terminal), delete → mark item `processing` (`attempts = dequeue_count`) → run inference while a background thread renews visibility (`update_message`, keeping the newest pop receipt) every `VISIBILITY_TIMEOUT_SECONDS/2` → upload blob (deterministic path, overwrite; inputs are seeded so duplicate outputs are equivalent) → replace item as `completed` with provenance, ETag-conditional on the doc read at start (on 412 re-read: if terminal, skip) → delete message with latest pop receipt. Never transition `completed` → `failed`. Use `WorkloadIdentityCredential`/`DefaultAzureCredential` and retry the first token exchange with bounded backoff (federation can lag ~1-2 min). Models load with `trust_remote_code=False` and prefer safetensors.


## Hardening rules (normative)

### Auth
- `pin` mode: `POST /auth/unlock` compares with `crypto.timingSafeEqual`, throttles to 5 attempts/minute per client IP (429 after), and issues HMAC-SHA256 tokens signed with `AUTH_SECRET` (never derived from the PIN).
- `easyauth` mode: the public frontend Container App has EasyAuth (Entra ID) enforced and restricted to the attendee; nginx forwards `X-MS-CLIENT-PRINCIPAL-NAME` and adds `X-SpotForge-Proxy-Key: $PROXY_SHARED_SECRET`. The backend accepts the request only if the proxy key matches (timing-safe). Never trust the principal header alone.
- nginx forwards the principal header only when its `EASYAUTH_ENABLED` env is `"true"` (set by Bicep from the auth mode; image default `false`), and always sends `X-SpotForge-Proxy-Key` when `PROXY_SHARED_SECRET` is configured — including in `pin` mode.
- PIN throttle key: `X-SpotForge-Client-IP` (nginx sets it to the last `X-Forwarded-For` entry appended by ACA ingress) is trusted **only** when the proxy key is valid; otherwise the socket address is used.
- `none` mode is refused at startup when `CONTAINER_APP_NAME` is set (i.e. deployed).
- Images/exports: the SPA fetches with the bearer header and renders via object URLs / blob downloads. Tokens are never placed in URLs.

### Control-plane state machine
- HTTP handlers only validate and persist **intent** on the job (`launch` request, `cancelRequested: true`) with Cosmos ETag (`if-match`) transitions; a single in-process **reconciler** loop (every `MONITOR_INTERVAL_SECONDS`, plus an immediate kick) performs all ARM/Kubernetes side effects idempotently and is safe to restart mid-operation (deterministic resource names; `beginCreateOrUpdate` is idempotent; deletes tolerate 404).
- `POST /jobs` writes the job (`initializing`), then every item doc (`pending`), then enqueues, then transitions to `draft`. The reconciler resumes any job stuck in `initializing` (re-enqueue is safe: worker dedupes by item status).
- Launch revalidates the arbitrage selection server-side (fresh quota + price) and persists the effective region, SKU set, zones, node count, prices, system-pool SKU. At a Spot-window deadline only the schedule targets (price target, min score) are relaxed — never quota, SKU restrictions, or `maxSpotPricePerHour`.
- Cancel while provisioning: the reconciler waits for/aborts the in-flight create, then deletes. Terminal status is recorded only after cleanup is confirmed (cluster 404, federated credential 404, queues deleted).
- Federated credential creation is serialized in-process; admission refuses launch when the worker UAMI already has 18+ credentials; 409 is retried with backoff.

### Arbitrage engine
- Quota: Compute Usage API `name.value` keys — `lowPriorityCores` (regional Spot vCPUs, the only Spot quota), `cores` (regional total regular vCPUs), and the system-pool family (e.g. `standardDASv5Family`). Required: Spot vCPUs = nodeCount × vCPUs ≤ remaining `lowPriorityCores`; system vCPUs ≤ remaining `cores` and family. Missing usage data → `eligible: false`, reason "quota unverified". Also exclude SKUs restricted for the subscription in that region (Resource SKUs API `restrictions`).
- Spot Placement Score: `POST https://management.azure.com/subscriptions/{sub}/providers/Microsoft.Compute/locations/{anyCandidateRegion}/placementScores/spot/generate?api-version=2025-06-05` with body `{ desiredLocations: string[≤8], desiredSizes: [{ sku }] (≤5), desiredCount: int, availabilityZones: bool }`; batch regions in chunks of 8 and SKUs in chunks of 5. Cache key: subscription + region + sku + desiredCount + zonal. `Unknown`/`DataNotFoundOrStale` never satisfies `minPlacementScore`. If the API is unavailable (403/404), continue with `Unknown` and a warning.
- Prices: Retail Prices API `https://prices.azure.com/api/retail/prices?api-version=2023-01-01-preview&$filter=serviceName eq 'Virtual Machines' and armRegionName eq '<r>' and armSkuName eq '<sku>' and priceType eq 'Consumption'` — Linux meters only (exclude productName containing `Windows`, skuName containing `Low Priority`); Spot = skuName ends with ` Spot`; PAYG = the other. Missing price → `null`, never 0; such options are ineligible.
- Ranking: cost score and speed score normalized across eligible options, weighted by `priority` (0 = cost only, 100 = speed only); placement score High/Medium/Low/Unknown multiplies by 1.0/0.85/0.6/0.5.

### Required RBAC (Bicep)
| Principal | Role | Scope |
| --- | --- | --- |
| Deploying user (`principalId`, azd path only) & control-plane UAMI | Storage Blob Data Contributor, Storage Queue Data Contributor | storage account |
| Deploying user & control-plane UAMI | Cosmos DB Built-in Data Contributor (`00000000-0000-0000-0000-000000000002`, sqlRoleAssignment) | Cosmos account |
| Worker UAMI | Storage Blob Data Contributor, Storage Queue Data Contributor (account scope — queue names are dynamic) | storage account |
| Worker UAMI | Cosmos DB Built-in Data Contributor | Cosmos account |
| Control-plane UAMI | Azure Kubernetes Service Contributor Role + Contributor (agent pools, tags, deletes) | compute RG |
| Control-plane UAMI | Managed Identity Operator | AKS cluster UAMI, kubelet UAMI |
| Control-plane UAMI | Managed Identity Contributor (federated credentials) | worker UAMI |
| Control-plane UAMI | Reader + Compute Recommendations Role | subscription |
| Control-plane UAMI | Log Analytics Contributor | Log Analytics workspace (Container Insights on ephemeral clusters) |
| AKS cluster UAMI | Managed Identity Operator | kubelet UAMI |
| Kubelet UAMI | AcrPull | ACR |
| Control-plane UAMI (pulls the API Container App image) | AcrPull | ACR |
| Web UAMI (pulls the web Container App image) | AcrPull | ACR |
| Deploy UAMI (button path only) | Contributor | ACR |
| Deploy UAMI (button path only) | *SpotForge Provider Registrar* (custom: `<ns>/register/action` for ContainerService, Compute, Insights, OperationsManagement, ContainerInstance, Network + `Microsoft.Resources/subscriptions/providers/read`) | subscription |
The deploying user also needs Reader + Compute Recommendations Role at subscription scope for local runs (see `LOCAL_DEV.md`).

### Hugging Face
- `HF_TOKEN` is operator-provisioned only (Container Apps secret → k8s Secret `spotforge-hf`); per-run tokens are not accepted. `useHfToken` only toggles whether the secret is mounted. Tokens are never persisted in Cosmos or events.
- Custom model IDs must match `^[A-Za-z0-9][\w.-]*/[\w.-]+$` and are validated against the task (curated list or `huggingface.co/api/models/<id>` `pipeline_tag` check when reachable).