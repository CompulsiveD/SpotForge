import { setTimeout as delay } from "node:timers/promises";
import type { ManagedCluster } from "@azure/arm-containerservice";
import type { Config } from "../config";
import type { BatchJob } from "../models";
import { requireAzure } from "./azure";
import { HttpError, ignoreMissing, statusOf } from "./errors";
import { buildManifests, namespace, spotKey, worker } from "./manifests";
import type { NodeObservation, StoredJob } from "./store";

export const jobHex = (id: string) => id.replaceAll("-", "");
export const clusterName = (id: string) => `sf-${jobHex(id)}`;
const parseIdentity = (id: string) => {
  const match = /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/([^/]+)$/i.exec(id);
  if (!match) throw new Error("Invalid managed identity resource ID");
  return { group: match[1], name: match[2] };
};

async function createIfMissing(action: Promise<unknown>) {
  try { await action; } catch (error) { if (statusOf(error) !== 409) throw error; }
}

export class Aks {
  private federation: Promise<unknown> = Promise.resolve();
  private kubeCache = new Map<string, { expires: number; clients: ReturnType<Aks["loadKube"]> }>();
  constructor(private config: Config) {}

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = this.federation.then(action);
    this.federation = next.catch(() => undefined);
    return next;
  }
  async credentialNames() {
    const { group, name } = parseIdentity(this.config.workerIdentity!);
    const names: string[] = [];
    for await (const credential of requireAzure("msi").federatedIdentityCredentials.list(group, name)) {
      if (credential.name) names.push(credential.name);
    }
    return names;
  }
  async checkAdmission(id: string, reservedJobs: string[]) {
    const occupied = new Set(await this.credentialNames());
    if (occupied.has(clusterName(id))) return;
    for (const reserved of reservedJobs) if (reserved !== id) occupied.add(clusterName(reserved));
    if (occupied.size >= 18) throw new HttpError(409, "Worker identity is at the 18-credential admission limit");
  }
  private async ensureCredential(cluster: string, issuer: string) {
    return this.serialize(async () => {
      const { group, name } = parseIdentity(this.config.workerIdentity!);
      const client = requireAzure("msi").federatedIdentityCredentials;
      const existing = await ignoreMissing(client.get(group, name, cluster));
      if (existing?.issuer === issuer) return;
      if (!existing && (await this.credentialNames()).length >= 18) throw new HttpError(409, "Worker identity is at the 18-credential admission limit");
      for (let i = 0;; i++) {
        try {
          await client.createOrUpdate(group, name, cluster, {
            issuer, subject: `system:serviceaccount:${namespace}:${worker}`, audiences: ["api://AzureADTokenExchange"],
          });
          return;
        } catch (error) {
          if (statusOf(error) !== 409 || i === 5) throw error;
          await delay(1_000 * 2 ** i);
        }
      }
    });
  }
  async deleteCredential(name: string) {
    return this.serialize(async () => {
      const identity = parseIdentity(this.config.workerIdentity!);
      const client = requireAzure("msi").federatedIdentityCredentials;
      await ignoreMissing(client.delete(identity.group, identity.name, name));
      if (await ignoreMissing(client.get(identity.group, identity.name, name))) throw new Error("Federated credential deletion not confirmed");
    });
  }
  async getCluster(name: string) {
    return ignoreMissing(requireAzure("aks").managedClusters.get(this.config.resourceGroup!, name));
  }
  async clusters() {
    const result: ManagedCluster[] = [];
    for await (const cluster of requireAzure("aks").managedClusters.listByResourceGroup(this.config.resourceGroup!)) {
      if (cluster.tags?.["spotforge-managed"] === "true" && cluster.name) result.push(cluster);
    }
    return result;
  }
  async deleteCluster(name: string) {
    this.kubeCache.delete(`${this.config.resourceGroup}/${name}`);
    const client = requireAzure("aks").managedClusters;
    await ignoreMissing(client.beginDeleteAndWait(this.config.resourceGroup!, name));
    if (await this.getCluster(name)) throw new Error("Cluster deletion not confirmed");
  }
  async settleClusterCreate(name: string) {
    const cluster = await this.getCluster(name);
    if (!cluster || !/^(creating|updating)$/i.test(cluster.provisioningState ?? "")) return true;
    try {
      await requireAzure("aks").managedClusters.beginAbortLatestOperationAndWait(this.config.resourceGroup!, name);
    } catch (error) {
      if (![400, 404, 409, 412].includes(statusOf(error))) throw error;
    }
    return false;
  }
  async provision(job: StoredJob) {
    const selection = job.selection!, cluster = job.cluster!;
    const rg = cluster.resourceGroup;
    const client = requireAzure("aks");
    const existing = await this.getCluster(cluster.name);
    if (existing && /failed|canceled/i.test(existing.provisioningState ?? "")) throw new Error("AKS cluster provisioning failed");
    if (existing && existing.provisioningState !== "Succeeded") return undefined;
    if (!existing) {
      const kubelet = parseIdentity(this.config.kubeletIdentity!);
      const kubeIdentity = await requireAzure("msi").userAssignedIdentities.get(kubelet.group, kubelet.name);
      const body: ManagedCluster = {
        location: selection.region, dnsPrefix: cluster.name, disableLocalAccounts: false,
        tags: { "spotforge-job": job.id, "spotforge-expires-at": job.expiresAt!, "spotforge-managed": "true" },
        identity: { type: "UserAssigned", userAssignedIdentities: { [this.config.clusterIdentity!]: {} } },
        identityProfile: { kubeletidentity: { resourceId: this.config.kubeletIdentity!, clientId: kubeIdentity.clientId, objectId: kubeIdentity.principalId } },
        oidcIssuerProfile: { enabled: true }, securityProfile: { workloadIdentity: { enabled: true } },
        agentPoolProfiles: [{ name: "system", vmSize: job.systemPool!.vmSize, mode: "System", count: 1, osType: "Linux",
          type: "VirtualMachineScaleSets", scaleSetPriority: "Regular", enableAutoScaling: false }],
        ...(cluster.nap && { nodeProvisioningProfile: { mode: "Auto" }, networkProfile: { networkPlugin: "azure", networkPluginMode: "overlay", networkDataplane: "cilium" } }),
        ...(this.config.workspace && { addonProfiles: { omsagent: { enabled: true, config: { logAnalyticsWorkspaceResourceID: this.config.workspace } } } }),
      };
      // Wait for the PUT submission, then observe provisioning state on later ticks.
      await client.managedClusters.beginCreateOrUpdate(rg, cluster.name, body);
      return undefined;
    }
    if (!cluster.nap) {
      const pool = await ignoreMissing(client.agentPools.get(rg, cluster.name, "spot"));
      if (pool && /failed|canceled/i.test(pool.provisioningState ?? "")) throw new Error("AKS Spot pool provisioning failed");
      if (!pool) {
        await client.agentPools.beginCreateOrUpdate(rg, cluster.name, "spot", {
          vmSize: selection.vmSize, count: selection.nodeCount, mode: "User", osType: "Linux", type: "VirtualMachineScaleSets",
          scaleSetPriority: "Spot", scaleSetEvictionPolicy: "Delete", spotMaxPrice: job.compute.maxSpotPricePerHour ?? -1,
          enableAutoScaling: true, minCount: 1, maxCount: selection.nodeCount, availabilityZones: job.compute.zones,
          nodeTaints: [`${spotKey}=spot:NoSchedule`, ...(selection.architecture === "gpu" ? ["sku=gpu:NoSchedule"] : [])],
        });
        return undefined;
      }
      if (pool.provisioningState !== "Succeeded") return undefined;
    }
    const issuer = existing.oidcIssuerProfile?.issuerURL;
    if (!issuer) return undefined;
    await this.ensureCredential(cluster.name, issuer);
    if (!await this.deploy(job)) return undefined;
    return existing.id;
  }
  private async loadKube(cluster: NonNullable<BatchJob["cluster"]>) {
    const k8s = await import("@kubernetes/client-node");
    const response = await requireAzure("aks").managedClusters.listClusterAdminCredentials(cluster.resourceGroup, cluster.name);
    const value = response.kubeconfigs?.[0]?.value;
    if (!value) throw new Error("AKS admin credentials missing");
    const cfg = new k8s.KubeConfig();
    cfg.loadFromString(Buffer.from(value).toString("utf-8"));
    return { core: cfg.makeApiClient(k8s.CoreV1Api), apps: cfg.makeApiClient(k8s.AppsV1Api),
      custom: cfg.makeApiClient(k8s.CustomObjectsApi), extensions: cfg.makeApiClient(k8s.ApiextensionsV1Api) };
  }
  private async withKube<T>(job: StoredJob, action: (clients: Awaited<ReturnType<Aks["loadKube"]>>) => Promise<T>) {
    const cluster = job.cluster!;
    const key = `${cluster.resourceGroup}/${cluster.name}`;
    for (let attempt = 0;; attempt++) {
      let cached = this.kubeCache.get(key);
      if (!cached || cached.expires <= Date.now()) {
        cached = { expires: Date.now() + 30 * 60_000, clients: this.loadKube(cluster) };
        this.kubeCache.set(key, cached);
      }
      const clients = await cached.clients.catch(error => {
        if (this.kubeCache.get(key) === cached) this.kubeCache.delete(key);
        throw error;
      });
      try { return await action(clients); }
      catch (error) {
        if (statusOf(error) !== 401) throw error;
        if (this.kubeCache.get(key) === cached) this.kubeCache.delete(key);
        if (attempt) throw error;
      }
    }
  }
  private deploy(job: StoredJob) {
    return this.withKube(job, async ({ core, apps, custom, extensions }) => {
      const manifests = buildManifests(job, this.config);
      if (manifests.nodeClass && manifests.nodePool) {
        for (const name of ["aksnodeclasses.karpenter.azure.com", "nodepools.karpenter.sh"]) {
          const crd = await ignoreMissing(extensions.readCustomResourceDefinition({ name }));
          if (!crd?.status?.conditions?.some(condition => condition.type === "Established" && condition.status === "True")) return false;
        }
        // AKS creates the default class itself on supported versions. Preserve it if present.
        await createIfMissing(custom.createClusterCustomObject({ group: "karpenter.azure.com", version: "v1beta1", plural: "aksnodeclasses", body: manifests.nodeClass }));
        await createIfMissing(custom.createClusterCustomObject({ group: "karpenter.sh", version: "v1", plural: "nodepools", body: manifests.nodePool }));
      }
      await createIfMissing(core.createNamespace({ body: manifests.ns }));
      await createIfMissing(core.createNamespacedServiceAccount({ namespace, body: manifests.sa }));
      if (manifests.secret) await createIfMissing(core.createNamespacedSecret({ namespace, body: manifests.secret }));
      if (manifests.plugin) await createIfMissing(apps.createNamespacedDaemonSet({ namespace, body: manifests.plugin }));
      await createIfMissing(apps.createNamespacedDeployment({ namespace, body: manifests.deployment }));
      return true;
    });
  }
  observe(job: StoredJob) {
    return this.withKube(job, async ({ core }) => {
      const [nodes, pods] = await Promise.all([core.listNode(), core.listNamespacedPod({ namespace, labelSelector: `app=${worker}` })]);
      const observed: NodeObservation[] = nodes.items.flatMap(node => {
        const name = node.metadata?.name;
        if (!name) return [];
        const labels = node.metadata?.labels ?? {};
        return [{ name, vmSize: labels["node.kubernetes.io/instance-type"] ?? "",
          arch: labels["kubernetes.io/arch"] ?? "", priority: labels[spotKey] === "spot" || labels["karpenter.sh/capacity-type"] === "spot" ? "Spot" : "Regular",
          ready: node.status?.conditions?.some(condition => condition.type === "Ready" && condition.status === "True") ?? false }];
      });
      const activePods = pods.items.filter(pod => pod.status?.phase === "Running").length;
      return { nodes: observed, activePods };
    });
  }
}
