import type { V1DaemonSet, V1Deployment, V1Namespace, V1Secret, V1ServiceAccount } from "@kubernetes/client-node";
import type { Config } from "../config";
import type { StoredJob } from "./store";
import { skus } from "./catalog";

export const namespace = "spotforge";
export const worker = "spotforge-worker";
export const hfSecret = "spotforge-hf";
export const visibilityTimeoutSeconds = 300;
export const maxAttempts = 5;
const napPool = "spotforge-spot";
export const spotKey = "kubernetes.azure.com/scalesetpriority";
export const spotTaint = { key: spotKey, value: "spot", effect: "NoSchedule" };
export const spotToleration = { ...spotTaint, operator: "Equal" };
export const gpuToleration = { key: "sku", operator: "Equal", value: "gpu", effect: "NoSchedule" };

export function buildManifests(job: StoredJob, config: Config) {
  const selection = job.selection!;
  const nap = Boolean(job.cluster?.nap);
  const gpu = selection.architecture === "gpu";
  const architecture = selection.architecture === "arm64" ? "arm64" : "amd64";
  const names = job.effectiveSkus ?? [selection.vmSize];
  const candidates = skus.filter(sku => names.includes(sku.name));
  const vm = skus.find(sku => sku.name === selection.vmSize)!;
  const smallestCpu = Math.min(vm.vcpus, ...candidates.map(sku => sku.vcpus));
  const smallestMem = Math.min(vm.memoryGiB, ...candidates.map(sku => sku.memoryGiB));
  const env = Object.entries({
    JOB_ID: job.id, TASK_TYPE: job.taskType, MODEL_ID: job.modelId, STORAGE_ACCOUNT_NAME: config.storage!,
    QUEUE_NAME: job.queueName, POISON_QUEUE_NAME: job.poisonQueueName, ARTIFACTS_CONTAINER: config.artifacts,
    COSMOS_ENDPOINT: config.cosmosEndpoint!, COSMOS_DATABASE: config.database, REGION: selection.region,
    ARCHITECTURE: selection.architecture,
    SPOT_PRICES_JSON: JSON.stringify(Object.fromEntries(Object.entries(job.internal?.prices ?? {}).map(([sku, price]) => [sku, price.spot]))),
    VISIBILITY_TIMEOUT_SECONDS: String(visibilityTimeoutSeconds), MAX_ATTEMPTS: String(maxAttempts), IDLE_EXIT_SECONDS: "0",
  }).map(([name, value]) => ({ name, value }));
  const labels = { app: worker };
  const selector: Record<string, string> = {
    "kubernetes.io/arch": architecture,
    [nap ? "karpenter.sh/capacity-type" : spotKey]: "spot",
    ...(nap && { "karpenter.sh/nodepool": napPool }),
  };
  const ns: V1Namespace = { metadata: { name: namespace } };
  const sa: V1ServiceAccount = { metadata: { name: worker, namespace, annotations: { "azure.workload.identity/client-id": config.workerClientId! } } };
  const secret: V1Secret | undefined = job.useHfToken && config.hfToken
    ? { metadata: { name: hfSecret, namespace }, type: "Opaque", stringData: { HF_TOKEN: config.hfToken } } : undefined;
  const deployment: V1Deployment = {
    metadata: { name: worker, namespace },
    spec: { replicas: selection.nodeCount, selector: { matchLabels: labels }, template: {
      metadata: { labels: { ...labels, "azure.workload.identity/use": "true" },
        ...(nap && { annotations: { "karpenter.sh/do-not-disrupt": "true" } }) },
      spec: {
        serviceAccountName: worker, nodeSelector: selector, tolerations: [spotToleration, ...(gpu ? [gpuToleration] : [])],
        topologySpreadConstraints: [{ maxSkew: 1, topologyKey: "kubernetes.io/hostname", whenUnsatisfiable: "DoNotSchedule", labelSelector: { matchLabels: labels } }],
        containers: [{
          name: worker, image: `${config.registry}/${gpu ? config.cudaImage : config.workerImage}`,
          resources: { requests: { cpu: `${smallestCpu * 600}m`, memory: `${Math.floor(smallestMem * .6)}Gi`, ...(gpu && { "nvidia.com/gpu": "1" }) },
            ...(gpu && { limits: { "nvidia.com/gpu": "1" } }) },
          env: [...env,
            ...[["NODE_NAME", "spec.nodeName"], ["POD_NAME", "metadata.name"]].map(([name, fieldPath]) => ({ name, valueFrom: { fieldRef: { fieldPath } } })),
            ...(secret ? [{ name: "HF_TOKEN", valueFrom: { secretKeyRef: { name: hfSecret, key: "HF_TOKEN" } } }] : []),
          ],
        }],
      },
    } },
  };
  const plugin: V1DaemonSet | undefined = gpu ? {
    metadata: { name: "nvidia-device-plugin", namespace },
    spec: { selector: { matchLabels: { app: "nvidia-device-plugin" } }, template: {
      metadata: { labels: { app: "nvidia-device-plugin" } },
      spec: { nodeSelector: selector, tolerations: [spotToleration, gpuToleration], containers: [{
        name: "nvidia-device-plugin", image: "nvcr.io/nvidia/k8s-device-plugin:v0.17.4",
        env: [{ name: "FAIL_ON_INIT_ERROR", value: "false" }],
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
        volumeMounts: [{ name: "device-plugin", mountPath: "/var/lib/kubelet/device-plugins" }],
      }], volumes: [{ name: "device-plugin", hostPath: { path: "/var/lib/kubelet/device-plugins", type: "Directory" } }] },
    } },
  } : undefined;
  const requirement = (key: string, values: string[]) => ({ key, operator: "In", values });
  const nodePool = nap ? {
    apiVersion: "karpenter.sh/v1", kind: "NodePool", metadata: { name: napPool },
    spec: { limits: { cpu: String(selection.nodeCount * selection.vcpusPerNode) },
      disruption: { consolidationPolicy: "WhenEmpty", consolidateAfter: "5m" },
      template: { spec: { nodeClassRef: { group: "karpenter.azure.com", kind: "AKSNodeClass", name: "default" },
        taints: [spotTaint, ...(gpu ? [{ key: "sku", value: "gpu", effect: "NoSchedule" }] : [])], requirements: [
          requirement("karpenter.sh/capacity-type", ["spot"]), requirement("kubernetes.io/arch", [architecture]),
          requirement("karpenter.azure.com/sku-name", names),
          ...(job.compute.zones?.length ? [requirement("topology.kubernetes.io/zone", job.compute.zones.map(zone => `${selection.region}-${zone}`))] : []),
        ] } },
    },
  } : undefined;
  const nodeClass = nap ? { apiVersion: "karpenter.azure.com/v1beta1", kind: "AKSNodeClass", metadata: { name: "default" }, spec: { imageFamily: "Ubuntu" } } : undefined;
  return { ns, sa, secret, deployment, plugin, nodeClass, nodePool };
}
