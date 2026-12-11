import type { Config } from "../config";
import type { PortalResources } from "../models";

export function portalResources(config: Config): PortalResources {
  const resources: PortalResources = {};
  if (!config.subscription || !/^[a-f0-9-]{36}$/i.test(config.subscription)) return resources;
  const subscription = `/subscriptions/${config.subscription}`;
  const name = (value?: string) => value && /^[a-z0-9_.()-]+$/i.test(value) && value !== "." && value !== ".." ? value : undefined;
  if (name(config.resourceGroup)) resources.computeResourceGroup = `${subscription}/resourceGroups/${config.resourceGroup}`;
  const identity = config.clusterIdentity ?? config.workerIdentity;
  const scope = identity?.match(/^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+)\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i)?.[1];
  if (!scope || scope.split("/")[2].toLowerCase() !== config.subscription.toLowerCase() || !name(scope.split("/")[4])) return resources;
  resources.controlResourceGroup = scope;
  if (name(config.storage)) resources.storageAccount = `${scope}/providers/Microsoft.Storage/storageAccounts/${config.storage}`;
  const cosmos = config.cosmosEndpoint && new URL(config.cosmosEndpoint).hostname.match(/^([a-z0-9-]+)\.documents\.azure\.com$/i)?.[1];
  if (cosmos) resources.cosmosAccount = `${scope}/providers/Microsoft.DocumentDB/databaseAccounts/${cosmos}`;
  const registry = config.registry?.match(/^([a-z0-9]+)\.azurecr\.io$/i)?.[1];
  if (registry) resources.containerRegistry = `${scope}/providers/Microsoft.ContainerRegistry/registries/${registry}`;
  if (config.workspace?.toLowerCase().startsWith(`${subscription.toLowerCase()}/resourcegroups/`)
    && /^\/subscriptions\/[^/]+\/resourceGroups\/[a-z0-9_.()-]+\/providers\/Microsoft\.OperationalInsights\/workspaces\/[a-z0-9_.()-]+$/i.test(config.workspace)) {
    resources.logs = config.workspace;
  }
  return resources;
}
