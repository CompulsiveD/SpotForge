import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readConfig } from "../config";
import { Aks, clusterName } from "./aks";
import { Arbitrage } from "./arbitrage";
import { failStuckItem, listItems } from "./store";
import type { StoredItem, StoredJob } from "./store";
import type { ActivityStep } from "../models";

const fake = vi.hoisted(() => ({
  query: vi.fn(), read: vi.fn(), replace: vi.fn(), item: vi.fn(), upsert: vi.fn(), listSkus: vi.fn(), usage: vi.fn(),
  getToken: vi.fn(), admin: vi.fn(), listNode: vi.fn(), listPods: vi.fn(), getCluster: vi.fn(), deleteCluster: vi.fn(),
}));
vi.mock("./azure", () => ({
  requireAzure: (key: string) => ({
    db: { container: () => ({ items: { query: fake.query, upsert: fake.upsert }, item: fake.item }) },
    compute: { resourceSkus: { list: fake.listSkus }, usage: { list: fake.usage } },
    credential: { getToken: fake.getToken },
    aks: { managedClusters: { listClusterAdminCredentials: fake.admin, get: fake.getCluster, beginDeleteAndWait: fake.deleteCluster } },
  })[key],
}));
vi.mock("@kubernetes/client-node", () => ({
  KubeConfig: class {
    loadFromString() {}
    makeApiClient() { return { listNode: fake.listNode, listNamespacedPod: fake.listPods }; }
  },
  CoreV1Api: {}, AppsV1Api: {}, CustomObjectsApi: {}, ApiextensionsV1Api: {},
}));

const region = "eastus", size = "Standard_D4as_v5";
const config = readConfig({ AUTH_MODE: "none", AZURE_SUBSCRIPTION_ID: "test", CANDIDATE_REGIONS: "eastus,westus",
  COMPUTE_RESOURCE_GROUP: "compute", SYSTEM_POOL_VM_SIZES: size });
const compute = { mode: "basic", architecture: "amd", priority: 50, vmSkus: [size], schedule: { type: "immediate" } } as const;
const uuid = (value: string) => `${value.repeat(8)}-${value.repeat(4)}-${value.repeat(4)}-${value.repeat(4)}-${value.repeat(12)}`;
const asAsync = async function* <T>(...values: T[]) { yield* values; };
beforeEach(() => {
  vi.resetAllMocks();
  fake.item.mockReturnValue({ read: fake.read, replace: fake.replace });
  fake.read.mockResolvedValue({});
  fake.getToken.mockResolvedValue({ token: "fixture" });
  fake.listSkus.mockImplementation(() => asAsync(
    { name: size, resourceType: "virtualMachines", family: "standardDASv5Family", capabilities: [{ name: "vCPUs", value: "4" }, { name: "unused", value: "1" }] },
    { name: "irrelevant", resourceType: "virtualMachines", capabilities: [{ name: "unused", value: "1" }] },
  ));
  fake.usage.mockImplementation(() => asAsync(...["lowPriorityCores", "cores", "standardDASv5Family"].map(value => ({ name: { value }, currentValue: 0, limit: 20 }))));
  fake.admin.mockResolvedValue({ kubeconfigs: [{ value: Buffer.from("fixture") }] });
  fake.listNode.mockResolvedValue({ items: [] });
  fake.listPods.mockResolvedValue({ items: [] });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("maps zonal placement responses and reuses the per-pair snapshot across zone selections", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({
    placementScores: [{ region: "EastUS", sku: size, availabilityZone: "1", score: "High" },
      { region, sku: size, availabilityZone: "2", score: "Medium" }, { region, sku: size, availabilityZone: "3", score: "unexpected" }],
  }));
  vi.stubGlobal("fetch", fetch);
  const arb = new Arbitrage(config);
  await expect(arb["placement"]([region], [size], 2, ["1", "2"])).resolves.toMatchObject({ scores: { [`${region}:${size}`]: "Medium" } });
  await expect(arb["placement"]([region], [size], 2, ["3"])).resolves.toMatchObject({ scores: { [`${region}:${size}`]: "Unknown" } });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = fetch.mock.calls[0];
  expect(url).toContain("/placementScores/spot/generate?api-version=2025-06-05");
  expect(JSON.parse(request.body)).toEqual({ desiredLocations: [region], desiredSizes: [{ sku: size }], desiredCount: 2, availabilityZones: true });
});

it("refreshes placement on fresh evaluations and marks only reused 429 fallbacks stale", async () => {
  vi.useFakeTimers();
  const placement = vi.fn()
    .mockResolvedValueOnce(Response.json({ placementScores: [{ region, sku: size, score: "High" }] }))
    .mockResolvedValueOnce(Response.json({ placementScores: [{ region, sku: size, score: "Low" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }))
    .mockResolvedValueOnce(Response.json({ placementScores: [{ region, sku: size, score: "Medium" }] }));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("management.azure.com")
    ? placement()
    : Response.json({ Items: [{ skuName: "D4 Spot", retailPrice: .05 }, { skuName: "D4", retailPrice: .2 }] })));
  const arb = new Arbitrage(config);
  const evaluate = async (fresh: boolean) => (await arb.evaluate("embeddings", 10, { ...compute, vmSkus: [size] }, fresh)).result;
  expect((await evaluate(false)).options[0].placementScore).toBe("High");
  expect((await evaluate(true)).options[0].placementScore).toBe("Low");
  const fallback = await evaluate(true);
  expect(fallback.options.find(row => row.region === region)).toMatchObject({ placementScore: "Low", stale: true });
  expect(fallback.warnings).toContainEqual(expect.stringContaining("marked stale"));
  expect((await arb["placement"](["centralus"], [size], 2, [], true))).toMatchObject({
    scores: { [`centralus:${size}`]: "Unknown" }, stale: new Set(), throttled: true,
  });
  expect(placement).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(60_000);
  const refreshed = (await evaluate(true)).options.find(row => row.region === region);
  expect(refreshed?.placementScore).toBe("Medium");
  expect(refreshed?.stale).toBeUndefined();
});

it("degrades a 403 to Unknown and caches only compact per-region Resource SKUs", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("management.azure.com")
    ? new Response(null, { status: 403 })
    : Response.json({ Items: [{ skuName: "D4 Spot", retailPrice: .05 }, { skuName: "D4", retailPrice: .2 }] })));
  const arb = new Arbitrage(config);
  const { result } = await arb.evaluate("embeddings", 10, { ...compute, vmSkus: [size] });
  expect(result.options).toHaveLength(2);
  expect(result.options.every(row => row.eligible && row.placementScore === "Unknown")).toBe(true);
  expect(result.warnings).toContainEqual(expect.stringContaining("Spot Placement Score API unavailable"));
  expect(fake.listSkus.mock.calls).toEqual([[{ filter: "location eq 'eastus'" }], [{ filter: "location eq 'westus'" }]]);
  expect(fake.upsert.mock.calls.filter(([doc]) => doc.kind === "skus").map(([doc]) => [doc.id, JSON.parse(JSON.stringify(doc.value))])).toEqual(
    ["eastus", "westus"].map(region => [`skus:test:${region}:${size}`, [{ name: size, family: "standardDASv5Family", vcpus: 4 }]]),
  );
  await arb.evaluate("embeddings", 10, { ...compute, vmSkus: [size] });
  expect(fake.listSkus).toHaveBeenCalledTimes(2);
});

it("reports real regional progress and marks missing quota as a warning without granting eligibility", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("management.azure.com")
    ? Response.json({ placementScores: [{ region, sku: size, score: "High" }, { region: "westus", sku: size, score: "High" }] })
    : Response.json({ Items: [{ skuName: "D4 Spot", retailPrice: .05 }, { skuName: "D4", retailPrice: .2 }] })));
  fake.usage.mockImplementation((location: string) => location === "westus"
    ? (async function* () { throw new Error("quota unavailable"); })()
    : asAsync(...["lowPriorityCores", "cores", "standardDASv5Family"].map(value => ({ name: { value }, currentValue: 0, limit: 20 }))));
  const updates: ActivityStep[] = [];
  const { result } = await new Arbitrage(config).evaluate("embeddings", 10, { ...compute, vmSkus: [size] }, false, undefined, step => updates.push(step));
  expect(updates.find(step => step.id === "quota" && step.status === "running")).toBeDefined();
  expect(updates.find(step => step.id === "quota-westus" && step.status === "warning")).toMatchObject({ parentId: "quota" });
  expect(updates.find(step => step.id === "pricing-westus" && step.status === "warning")?.detail).toContain("quota unverified");
  expect(updates.at(-1)).toMatchObject({ id: "ranking", status: "completed" });
  expect(result.options.find(row => row.region === "westus")?.eligible).toBe(false);
  expect(result.options.find(row => row.region === region)?.eligible).toBe(true);
});

it("caches Kubernetes clients, refreshes after a 401 or expiry, and clears on teardown", async () => {
  vi.useFakeTimers();
  const aks = new Aks(config);
  const job = { cluster: { name: "sf-fixture", resourceGroup: "compute" } } as StoredJob;
  await Promise.all([aks.observe(job), aks.observe(job)]);
  expect(fake.admin).toHaveBeenCalledTimes(1);
  fake.listNode.mockRejectedValueOnce({ code: 401 });
  await aks.observe(job);
  expect(fake.admin).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(30 * 60_000 + 1);
  await aks.observe(job);
  expect(fake.admin).toHaveBeenCalledTimes(3);
  await aks.deleteCluster("sf-fixture");
  await aks.observe(job);
  expect(fake.admin).toHaveBeenCalledTimes(4);
});

it("counts in-flight reservations without counting their credentials twice", async () => {
  const aks = new Aks(config);
  const reserved = uuid("a"), other = uuid("b"), incoming = uuid("c");
  vi.spyOn(aks, "credentialNames").mockResolvedValue([...Array.from({ length: 16 }, (_, i) => `existing-${i}`), clusterName(reserved)]);
  await expect(aks.checkAdmission(incoming, [reserved])).resolves.toBeUndefined();
  await expect(aks.checkAdmission(incoming, [reserved, other])).rejects.toMatchObject({ status: 409 });
  await expect(aks.checkAdmission(other, [reserved, other])).resolves.toBeUndefined();
});

it("authenticates pagination cursors and rejects a changed UUID or filter", async () => {
  fake.query.mockReturnValue({ fetchAll: async () => ({ resources: [{ id: uuid("a"), _etag: "hidden" }, { id: uuid("b") }] }) });
  const filters = { region }, { items, continuation } = await listItems(filters, 1);
  expect(items).toEqual([{ id: uuid("a") }]);
  expect(continuation).toBeTruthy();
  await expect(listItems(filters, 1, continuation)).resolves.toBeDefined();
  expect(fake.query.mock.calls[1][0].parameters).toContainEqual({ name: "@cursor", value: uuid("a") });
  await expect(listItems(filters, 1, continuation!.replace(uuid("a"), uuid("b")))).rejects.toMatchObject({ status: 400 });
  await expect(listItems({ region: "westus" }, 1, continuation)).rejects.toMatchObject({ status: 400 });
  expect(fake.query).toHaveBeenCalledTimes(2);
});

it("uses an item ETag and preserves a concurrent worker completion", async () => {
  const item = { id: uuid("a"), jobId: uuid("b"), status: "processing", _etag: "old" } as StoredItem;
  const completed = { ...item, status: "completed", _etag: "new" };
  fake.replace.mockRejectedValue({ statusCode: 412 });
  fake.read.mockResolvedValue({ resource: completed });
  await expect(failStuckItem(item, "now")).resolves.toEqual({ item: completed, changed: false });
  expect(fake.replace).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }), { accessCondition: { type: "IfMatch", condition: "old" } });
  await expect(failStuckItem(completed as StoredItem, "now")).resolves.toEqual({ item: completed, changed: false });
  expect(fake.replace).toHaveBeenCalledTimes(1);
});
