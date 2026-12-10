# SpotForge control plane

Run these commands from `src/api` (PowerShell or Bash). See `docs/LOCAL_DEV.md`
for populating `.env` from `azd env get-values`:

```text
npm ci
npm run dev
npm run typecheck
npm run build
npm start
npm test
npx vitest run src/services/logic.test.ts
npm test -- -t "authentication"
```

Copy `.env.example` to `.env` and populate the settings for your workshop stage.
The deployed storage container and Cosmos database/containers must already
exist. The API uses your Azure CLI login locally and the configured managed
identity in Azure. Run without credentials only for a local health/config
check with `AUTH_MODE=none`; this binds to loopback and is refused in Container
Apps. In Azure, `azd deploy api` builds the image in ACR with `src/api` as context.

The reconciler, Spot-window scheduler, and reaper require one API instance.
Placement ranking uses the weakest score among the requested zones. Queue
depth is approximate (Azure Storage does not expose an exact visible-only
count); the completion decision uses the persisted item documents. Evictions are
inferred from disappearing Spot nodes, not confirmed VM eviction notifications.
Cost is an estimate based on launch-time prices, an initial model of the
provisioning nodes, and subsequent node observations through confirmed cluster
deletion. It is not a billing total. Positive NAP price caps filter the SKU list at launch and do not
enforce an Azure runtime cap. The temporary cluster and job queues are deleted
before a job becomes terminal; the artifacts and provenance remain available
until the job is explicitly deleted.

When no region/SKU is supplied, launch selects the highest-ranked eligible row.
An explicit selection constrains both immediate and scheduled launch; a
deadline relaxes only the schedule's price and score targets, not eligibility.
Fresh launch checks and Spot-window polls request current placement scores.
If rate-limited, rows using a cached score carry `stale: true`; those scores
cannot satisfy a minimum placement score before the schedule deadline.
`/api/spot/reaper` reports `lastRunAt: null` until the first inventory succeeds.

Behind the frontend proxy, PIN and EasyAuth requests require the configured
shared proxy key. PIN throttling uses the trusted `X-SpotForge-Client-IP`
header only when that key matches; local requests use the socket address.
