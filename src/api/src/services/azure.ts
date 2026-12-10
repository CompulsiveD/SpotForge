import { DefaultAzureCredential } from "@azure/identity";
import { CosmosClient } from "@azure/cosmos";
import { BlobServiceClient } from "@azure/storage-blob";
import { QueueServiceClient } from "@azure/storage-queue";
import { ComputeManagementClient } from "@azure/arm-compute";
import { ContainerServiceClient } from "@azure/arm-containerservice";
import { ManagedServiceIdentityClient } from "@azure/arm-msi";
import type { Config } from "../config";
import { HttpError } from "./errors";

function createClients(config: Config) {
  const credential = new DefaultAzureCredential({ managedIdentityClientId: config.clientId });
  const db = config.cosmosEndpoint ? new CosmosClient({ endpoint: config.cosmosEndpoint, aadCredentials: credential }).database(config.database) : undefined;
  return {
    credential,
    db,
    blobs: config.storage ? new BlobServiceClient(`https://${config.storage}.blob.core.windows.net`, credential).getContainerClient(config.artifacts) : undefined,
    queues: config.storage ? new QueueServiceClient(`https://${config.storage}.queue.core.windows.net`, credential) : undefined,
    compute: config.subscription ? new ComputeManagementClient(credential, config.subscription) : undefined,
    aks: config.features.aks ? new ContainerServiceClient(credential, config.subscription!) : undefined,
    msi: config.features.aks ? new ManagedServiceIdentityClient(credential, config.subscription!) : undefined,
  };
}
let clients: ReturnType<typeof createClients> | undefined;
export function initAzure(config: Config) { clients ??= createClients(config); }
export function azure() {
  if (!clients) throw new Error("Azure clients not initialized");
  return clients;
}
export function requireAzure<K extends keyof ReturnType<typeof createClients>>(key: K) {
  const service = azure()[key];
  if (!service) throw new HttpError(503, `${key} is not configured`);
  return service;
}
