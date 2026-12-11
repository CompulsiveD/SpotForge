# SpotForge deployment infrastructure

From the repository root, `azd up` provisions both resource groups, builds the
multi-architecture worker in ACR, and remotely builds/deploys the API and web.
Docker is not required locally. Use `azd down --purge --force` for primary
teardown; `activity-7/cleanup.ps1` and `cleanup.sh` are legacy/backstop cleanup.

## Modules

- `data`: Storage, artifacts container, queue service, serverless Cosmos DB,
  database and four containers.
- `monitoring`, `registry`: Log Analytics and ACR. ACR retains **Standard** SKU
  from the original template (including ARM64 build support).
- `identity`: four privileged/workload UAMIs with their original roles, plus a
  separate web UAMI (`spotforge-web-<suffix>`) with **AcrPull only**.
- `data-access`, `subscription-access`, `compute-access`: unchanged role scopes
  and definitions; deploying-user assignments are skipped for an empty principal.
- `apps`: environment, internal API, public web, secrets and EasyAuth policy.

The suffix is derived from subscription ID, azd environment name, and location.
This intentionally differs from legacy activity deployments: do not expect an
existing manually deployed lab to be adopted. Keep the environment name/location
stable, and tear down the old lab separately if necessary. Both groups carry
`azd-env-name`; the apps carry `azd-service-name`.

## Bootstrap images and health probes

On first provision, both apps use
`mcr.microsoft.com/dotnet/samples:aspnetapp`. Its `ASPNETCORE_HTTP_PORTS` is set
to match ingress: API 3001, web 8080. The tag and its linux/amd64 manifest were
verified against MCR. Custom HTTP probes are omitted while this image is in use;
Container Apps' default TCP probes target the matching port. A retry of a partial
first deployment still detects the bootstrap image and does not add application
HTTP probes. Original HTTP probes apply only when the app exists **and** its
current image is not the bootstrap image.

The API pulls images with the control UAMI. The web app uses its separate,
least-privilege web UAMI; it cannot use the API's control identity.
`configuration.identitySettings` sets the web identity's `lifecycle: 'None'`
(supported by [API 2025-01-01](https://learn.microsoft.com/azure/templates/microsoft.app/2025-01-01/containerapps)):
registry pulls work, but the identity is unavailable to application/init code.
All AcrPull assignments complete before apps provision. Builds normally provide
propagation time; if CPU worker builds are skipped, `postprovision` waits 60
seconds before app deployment. RBAC can occasionally take longer; retry deployment
if a new private image pull still fails.

**Worker image contract:** the existing `src/api/src/services/manifests.ts`
constructs `${config.registry}/${config.workerImage}` (or `cudaImage`).
Consequently `ACR_LOGIN_SERVER` contains the login server and `WORKER_IMAGE` /
`WORKER_IMAGE_CUDA` contain `spotforge-worker:v1` / `spotforge-worker:v1-cuda`,
not fully-qualified URLs. This preserves application source and produces exactly
`<acrLoginServer>/spotforge-worker:v1[-cuda]` in Kubernetes; using full URLs in the
environment would duplicate the registry hostname.

## Hooks and credentials

`preprovision` requires an existing `az login`, selects the azd subscription,
generates missing PIN/auth/proxy secrets once, and waits for provider registration.
It also registers Insights/OperationsManagement for runtime AKS Container
Insights. NAP is GA; no unconditional preview extension or feature flag is added.
Each provider not yet Registered uses `az provider register --wait` before
provisioning can continue.

Secrets persist in the local azd environment and are never Bicep outputs.
`.azure/*` is ignored except the deployment plan. The postdeploy banner
intentionally displays the PIN: keep terminal logs private.

`postprovision` builds amd64 and arm64 concurrently, then publishes the `v1`
manifest using `src/worker/multiarch-manifest.acr.yaml`. Existing `v1` skips the CPU
builds. Set `SPOTFORGE_REBUILD_WORKER=true` to rebuild. CUDA is opt-in with
`SPOTFORGE_BUILD_CUDA=true`; a missing CUDA tag is built even if CPU `v1` exists.
ARM64 build-agent availability varies by ACR region; a failed architecture build
fails the hook instead of publishing a partial manifest.
CPU builds use the context's default Dockerfile; CUDA uses the root-relative
`-f src/worker/Dockerfile.cuda src/worker`. The manifest task's `--file` remains
context-relative. PowerShell jobs merge CLI stderr into text and explicitly
return/check exit codes: warnings with exit 0 do not fail a successful build.

EasyAuth requires a non-zero, syntactically valid client GUID, a nonempty client
secret, and a non-zero attendee user object GUID (`SPOTFORGE_ALLOWED_PRINCIPAL_ID`).
Invalid values fail the Bicep deployment with a specific message.

## Persistent scenario settings

Use `azd env set <setting> <value>` before provisioning rather than directly
editing Container Apps environment variables; `azd provision` preserves the
following azd settings via `main.parameters.json`:

| azd setting | Bicep parameter | API environment variable | Default |
| --- | --- | --- | --- |
| `SPOTFORGE_CANDIDATE_REGIONS` | `candidateRegions` | `CANDIDATE_REGIONS` | Empty: omitted; API default region list |
| `SPOTFORGE_MAX_CLUSTER_TTL_MINUTES` | `maxClusterTtlMinutes` | `MAX_CLUSTER_TTL_MINUTES` | `120` |
| `SPOTFORGE_SCHEDULER_INTERVAL_SECONDS` | `schedulerIntervalSeconds` | `SCHEDULER_INTERVAL_SECONDS` | `300` |
| `SPOTFORGE_REAPER_INTERVAL_SECONDS` | `reaperIntervalSeconds` | `REAPER_INTERVAL_SECONDS` | `300` |

`azd down`/backstop cleanup do not remove subscription-level Reader/Compute
Recommendations assignments from the old control principal; review these
separately after deleting the environment. Without explicit legacy scope, the
backstop requires all selected azd outputs, including `AZURE_ENV_NAME`, both group
names, suffix, and subscription. Missing outputs fail closed, never falling back
to a subscription deployment or current CLI subscription. It checks the
`azd-env-name` tag on **every existing group before any deletion**; `--force` /
`-Force` skips only confirmation, never tag validation. Already-absent groups are
safe to skip.

For legacy/manual deployments only, provide both scope arguments:

```powershell
.\activity-7\cleanup.ps1 -Suffix ab12 -SubscriptionId <subscription-guid>
```

```sh
bash activity-7/cleanup.sh --suffix ab12 --subscription <subscription-guid>
```

Legacy mode deliberately uses this explicit scope instead of azd ownership tags.

## Deploy to Azure button (portal path)

`infra/azuredeploy.json` is the compiled form of `main.bicep` and
`infra/azuredeploy.portal.json` is its portal Form view (Basics, Workshop settings,
Advanced). The button deploys at subscription scope with no local tooling and
creates the same two resource groups, identities, data, registry and apps as
`azd up`, plus:

- **Image build** (`modules/build-images.bicep`, only when
  `deployImagesFromSource=true`, the template default): a deployment script
  (`Microsoft.Resources/deploymentScripts`, AzureCLI `2.92.0`) runs
  `scripts/build-images.sh`. It queues ACR builds of `spotforge-api:<imageTag>`,
  `spotforge-web:<imageTag>` and `spotforge-worker:v1-amd64` (optional `v1-cuda`)
  from the Git context `<sourceRepoUrl>#<sourceRef>:src/<service>`, in parallel, and
  **polls** each run (`az acr build --no-wait` + `az acr task show-run`) rather than
  streaming logs — a long log stream can drop with `AuthenticationFailed` while the
  run continues. Runs that end in `Timeout`/`Error` are retried once. It then
  imports `v1-amd64` as `spotforge-worker:v1` and queues two **background** runs
  the deployment doesn't wait for (ACR arm64 agents can queue for a long time):
  an arm64 quick build (`az acr build --platform linux/arm64`, 3 h timeout) tagged
  `v1-arm64` and `arm64-<imageTag>`, and an amd64 run of
  `src/worker/arm64-stitch.acr.yaml` that waits for the `arm64-<imageTag>` marker,
  verifies the image is really arm64, and republishes `v1` as an amd64 + arm64
  manifest list. Until then arm64 jobs can't run. (The arm64 image must come from a
  quick build: multi-step `az acr run` build steps use an amd64 daemon even with
  `--platform linux/arm64`.) The arm64 build's run ID is the
  `SPOTFORGE_ARM64_BUILD_RUN_ID` output. ACR Tasks uses the classic Docker builder,
  so Dockerfiles must not use BuildKit-only syntax (`COPY --chmod`, `RUN --mount`).
  With a Git context the subfolder is the build context, so `-f Dockerfile.cuda`
  and the task's `--file` are context-relative. The apps then start directly on
  those images with real HTTP probes (no bootstrap image).
- **Deploy identity** `spotforge-deploy-<suffix>` (control group, portal path only):
  **Contributor on the ACR only** (for `az acr build/run`) and the subscription
  custom role **SpotForge Provider Registrar (<subscription-id>)**, which allows only
  `register/action` for Microsoft.ContainerService, Compute, Insights,
  OperationsManagement, ContainerInstance and Network plus provider reads. The
  script registers those runtime providers and waits (bounded) for them. The
  subscription ID is in the role name because custom role names are tenant-unique.
  The custom role and its assignment remain after the resource groups are deleted;
  they are harmless and can be removed manually.
- The deployment script needs a temporary storage account with shared-key access
  and an Azure Container Instance; it is cleaned up on success and kept for 2 hours
  on failure for troubleshooting.

**Redeploying** with the same workshop name and region updates the same lab, but
`imageTag` defaults to `utcNow()`, so all images are rebuilt, and `authSecret` /
`proxySharedSecret` default to fresh `newGuid()` values, so signed-in users must
sign in again. The lab PIN is whatever was entered in the form.

`main.parameters.json` passes `deployImagesFromSource=false`, so the azd path is
unchanged: bootstrap image, hook-built worker and `azd deploy` for API/web.

After editing any Bicep, regenerate and commit the compiled template:

```powershell
./infra/scripts/build-azuredeploy.ps1          # or: sh infra/scripts/build-azuredeploy.sh
./infra/scripts/build-azuredeploy.ps1 -Check   # or: sh infra/scripts/build-azuredeploy.sh --check
```

`.github/workflows/validate-template.yml` fails if `azuredeploy.json` drifts from
`main.bicep` (ignoring `metadata._generator`) or if the Form view outputs a
parameter the template does not declare.
