import { expect, it } from "vitest";
import { readConfig } from "../config";
import { portalResources } from "./resources";

const subscription = "12345678-1234-1234-1234-123456789abc";
const scope = `/subscriptions/${subscription}/resourceGroups/rg-control`;
const env = {
  AUTH_MODE: "none", AZURE_SUBSCRIPTION_ID: subscription, COMPUTE_RESOURCE_GROUP: "rg-compute",
  AKS_CLUSTER_IDENTITY_ID: `${scope}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aks`,
  STORAGE_ACCOUNT_NAME: "storage123", COSMOS_ENDPOINT: "https://cosmos123.documents.azure.com:443/",
  ACR_LOGIN_SERVER: "registry123.azurecr.io", HF_TOKEN: "private-token",
};

it("exposes only known portal resource IDs, not credentials", () => {
  const result = portalResources(readConfig(env));
  expect(result).toEqual({
    controlResourceGroup: scope,
    computeResourceGroup: `/subscriptions/${subscription}/resourceGroups/rg-compute`,
    storageAccount: `${scope}/providers/Microsoft.Storage/storageAccounts/storage123`,
    cosmosAccount: `${scope}/providers/Microsoft.DocumentDB/databaseAccounts/cosmos123`,
    containerRegistry: `${scope}/providers/Microsoft.ContainerRegistry/registries/registry123`,
  });
  expect(JSON.stringify(result)).not.toContain("private-token");
});

it("does not guess a control resource group or accept an identity from another subscription", () => {
  expect(portalResources(readConfig({ AUTH_MODE: "none" }))).toEqual({});
  const result = portalResources(readConfig({ ...env, AKS_CLUSTER_IDENTITY_ID: env.AKS_CLUSTER_IDENTITY_ID.replace(subscription, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa") }));
  expect(result).toEqual({ computeResourceGroup: `/subscriptions/${subscription}/resourceGroups/rg-compute` });
});
