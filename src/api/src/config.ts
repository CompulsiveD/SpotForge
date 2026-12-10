export function readConfig(env: NodeJS.ProcessEnv) {
  const get = (key: string) => env[key]?.trim() || undefined;
  const integer = (key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) => {
    const value = Number(get(key) ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const list = (key: string, fallback: string) =>
    [...new Set((get(key) ?? fallback).split(",").map(s => s.trim()).filter(Boolean))];
  const mode = get("AUTH_MODE") ?? "pin";
  if (mode !== "pin" && mode !== "easyauth" && mode !== "none") throw new Error("Invalid AUTH_MODE");
  if (mode === "none" && env.CONTAINER_APP_NAME !== undefined) throw new Error("AUTH_MODE=none is local only");
  if (mode === "pin" && (!get("LAB_PIN") || !get("AUTH_SECRET"))) throw new Error("LAB_PIN and AUTH_SECRET are required in pin mode");
  if (mode === "easyauth" && !get("PROXY_SHARED_SECRET")) throw new Error("PROXY_SHARED_SECRET is required in easyauth mode");
  const subscription = get("AZURE_SUBSCRIPTION_ID");
  const resourceGroup = get("COMPUTE_RESOURCE_GROUP");
  const clusterIdentity = get("AKS_CLUSTER_IDENTITY_ID");
  const kubeletIdentity = get("AKS_KUBELET_IDENTITY_ID");
  const workerIdentity = get("WORKER_IDENTITY_ID");
  const workerClientId = get("WORKER_IDENTITY_CLIENT_ID");
  const registry = get("ACR_LOGIN_SERVER");
  const aks = Boolean(subscription && resourceGroup && clusterIdentity && kubeletIdentity && workerIdentity && workerClientId && registry);
  const hfToken = get("HF_TOKEN");
  const regions = list("CANDIDATE_REGIONS", "eastus,eastus2,westus2,westus3,centralus,southcentralus,northeurope,westeurope,uksouth,swedencentral");
  const systemSkus = list("SYSTEM_POOL_VM_SIZES", "Standard_D4as_v5,Standard_D4s_v5,Standard_D4ads_v5");
  if (!regions.length || regions.some(region => !/^[a-z0-9]+$/.test(region))) throw new Error("Invalid CANDIDATE_REGIONS");
  if (!systemSkus.length || systemSkus.some(sku => !/^Standard_[A-Za-z0-9_]+$/.test(sku))) throw new Error("Invalid SYSTEM_POOL_VM_SIZES");
  const storage = get("STORAGE_ACCOUNT_NAME");
  if (storage && !/^[a-z0-9]{3,24}$/.test(storage)) throw new Error("Invalid STORAGE_ACCOUNT_NAME");
  const cosmosEndpoint = get("COSMOS_ENDPOINT");
  if (cosmosEndpoint && new URL(cosmosEndpoint).protocol !== "https:") throw new Error("Invalid COSMOS_ENDPOINT");
  return {
    port: integer("PORT", 3001, 1, 65535), auth: { mode, pin: get("LAB_PIN"), secret: get("AUTH_SECRET"), proxyKey: get("PROXY_SHARED_SECRET") },
    subscription, clientId: get("AZURE_CLIENT_ID"), storage, cosmosEndpoint,
    artifacts: get("ARTIFACTS_CONTAINER") ?? "artifacts", database: get("COSMOS_DATABASE") ?? "spotforge",
    resourceGroup, clusterIdentity, kubeletIdentity, workerIdentity, workerClientId, registry, hfToken, regions, systemSkus,
    workerImage: get("WORKER_IMAGE") ?? "spotforge-worker:v1", cudaImage: get("WORKER_IMAGE_CUDA") ?? "spotforge-worker:v1-cuda",
    workspace: get("LOG_ANALYTICS_WORKSPACE_ID"),
    clusterTtlMinutes: integer("MAX_CLUSTER_TTL_MINUTES", 120), schedulerSeconds: integer("SCHEDULER_INTERVAL_SECONDS", 300),
    monitorSeconds: integer("MONITOR_INTERVAL_SECONDS", 15), reaperSeconds: integer("REAPER_INTERVAL_SECONDS", 300),
    snapshotTtlMinutes: integer("SNAPSHOT_TTL_MINUTES", 20, 15, 30),
    features: { arbitrage: Boolean(subscription), aks, nap: aks, hfToken: Boolean(hfToken) },
  } as const;
}
export type Config = ReturnType<typeof readConfig>;
