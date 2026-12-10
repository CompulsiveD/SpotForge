import { describe, expect, it, vi } from "vitest";
import { readConfig } from "../config";
import { createThrottle, issueToken, verifyToken } from "../middleware/auth";
import type { RegionOption } from "../models";
import { aggregatePlacement, estimate, parsePriceMeters, placementBatches, quotaEligibility, quotaRemaining, rankOptions, skuAvailable } from "./arbitrage";
import { buildManifests, spotKey } from "./manifests";
import { sampleItems } from "./sample-data";
import { accrue, canTransition, isDone, meetsWindow, spotEvictions } from "./state";
import type { StoredJob } from "./store";

vi.mock("./azure", () => ({ requireAzure: () => { throw new Error("No live Azure calls permitted in unit tests"); } }));

const prices = { spot: .05, payg: .2 };
const base: RegionOption = {
  region: "eastus", vmSize: "Standard_D4ps_v5", architecture: "arm64", vcpusPerNode: 4,
  spotPricePerHour: prices.spot, paygPricePerHour: prices.payg, systemPoolPricePerHour: .1, placementScore: "High",
  spotQuotaAvailable: 20, regularQuotaAvailable: 8, nodeCount: 2, eligible: true, rank: 0,
  ...estimate("image-generation", "arm64", 40, 4, 2, prices, .1),
};
function job(nap = false): StoredJob {
  return {
    id: "ec1e9603-a3f0-4ccc-82ea-28e814b8c406", name: "test", taskType: "image-generation",
    modelId: "stabilityai/sd-turbo", useHfToken: true, status: "processing", queueName: "sample", poisonQueueName: "poison",
    compute: { mode: "advanced", architecture: "arm64", priority: 40, schedule: { type: "immediate" }, zones: ["1"] },
    selection: { ...base, selectedAt: "2026-01-01T00:00:00Z" },
    cluster: { nap, name: "sf-test", resourceGroup: "compute", region: "eastus", status: "Ready" },
    counts: { total: 10, pending: 0, completed: 7, failed: 2, inFlight: 1, retried: 0 },
    costs: { spotCost: 0, systemPoolCost: 0, paygEquivalentCost: 0, savingsPct: 0, nodeHours: 0 },
    evictions: 0, activeNodes: 0, activePods: 0, throughputPerMin: 0, avgSecondsPerItem: 0,
    systemPool: { vmSize: "Standard_D4as_v5", pricePerHour: .1 }, createdAt: "2026-01-01T00:00:00Z",
  };
}

describe("arbitrage", () => {
  it("uses weighted normalized cost and speed while ranking qualified rows first", () => {
    const cheap = { ...base, region: "cheap", estimatedCost: 1, estimatedMinutes: 50 };
    const fast = { ...base, region: "fast", estimatedCost: 2, estimatedMinutes: 30 };
    const inadmissible = { ...base, eligible: false, estimatedCost: .5, estimatedMinutes: 20 };
    expect(rankOptions([cheap, inadmissible, fast], 0).map(row => row.region)).toEqual(["cheap", "fast", "eastus"]);
    expect(rankOptions([cheap, inadmissible, fast], 100)[0].region).toBe("fast");
    expect(rankOptions([{ ...cheap, placementScore: "Low" }, { ...cheap, region: "better", placementScore: "High" }], 0)[0].region).toBe("better");
    expect(base.estimatedMinutes).toBe(35);
    expect(base.estimatedCost).toBeCloseTo(35 / 60 * .2);
    expect(base.estimatedPaygCost).toBeCloseTo(35 / 60 * .5);
  });
  it("requires regional Spot and regular family headroom, without requiring a Spot worker family quota", () => {
    const quota = quotaRemaining([
      { name: { value: "lowPriorityCores" }, currentValue: 2, limit: 10 },
      { name: { value: "cores" }, currentValue: 2, limit: 6 },
      { name: { value: "standardDASv5Family" }, currentValue: 6, limit: 10 },
    ]);
    const pool = { family: "standardDASv5Family", vcpus: 4 };
    expect(quotaEligibility(quota, 2, 4, pool)).toEqual({ spot: 8, regular: 4, reason: undefined });
    expect(quotaEligibility(quota, 3, 4, pool).reason).toMatch(/Spot/);
    expect(quotaEligibility({ ...quota, cores: 3 }, 2, 4, pool).reason).toMatch(/regular/);
    expect(quotaEligibility({ ...quota, standarddasv5family: undefined } as unknown as typeof quota, 2, 4, pool).reason).toBe("quota unverified");
  });
  it.each([
    { type: "Location", values: ["eastus"], zones: [] as string[], allowed: false },
    { type: "Location", values: ["westus"], zones: [] as string[], allowed: true },
    { type: "Zone", values: ["eastus"], zones: ["1"], allowed: false },
    { type: "Zone", values: ["eastus"], zones: ["2"], allowed: true },
    { type: "Zone", values: ["westus"], zones: ["1"], allowed: true },
    { type: "Zone", values: ["westus"], zones: ["3"], allowed: false },
  ])("honors $type restriction in $values when requesting $zones", ({ type, values, zones, allowed }) => {
    const row = { name: base.vmSize, locationInfo: [{ location: "eastus", zones: ["1", "2"] }],
      restrictions: [{ type, values, restrictionInfo: { locations: values, zones: ["1"] } }] };
    expect(skuAvailable([row], base.vmSize, "eastus", zones)).toBe(allowed);
  });
  it("distinguishes Linux Spot and PAYG meters and never fabricates missing prices", () => {
    const spot = { productName: "Virtual Machines", skuName: "D4 Spot", retailPrice: .05 };
    expect(parsePriceMeters([spot, { ...spot, productName: "Virtual Machines Windows", retailPrice: .01 },
      { ...spot, skuName: "D4 Low Priority", retailPrice: .03 }, { ...spot, skuName: "D4", retailPrice: .2 }])).toEqual(prices);
    expect(parsePriceMeters([spot])).toEqual({ spot: .05, payg: null });
  });
  it("batches full region/SKU cross-products within service limits", () => {
    const regions = Array.from({ length: 9 }, (_, i) => `r${i}`), sizes = Array.from({ length: 6 }, (_, i) => `s${i}`);
    const batches = placementBatches(regions, sizes, 2, true);
    expect(batches.map(batch => [batch.desiredLocations.length, batch.desiredSizes.length])).toEqual([[8, 5], [8, 1], [1, 5], [1, 1]]);
    expect(batches[3]).toEqual({ desiredLocations: ["r8"], desiredSizes: [{ sku: "s5" }], desiredCount: 2, availabilityZones: true });
  });
  it("uses the weakest score among requested zones and ignores unrequested zones", () => {
    const scores = { "1": "High", "2": "Medium", "3": "RestrictedSkuNotAvailable" } as const;
    expect(aggregatePlacement(scores, ["1", "2"])).toBe("Medium");
    expect(aggregatePlacement(scores, ["1", "4"])).toBe("Unknown");
  });
});

describe("authentication", () => {
  it("rejects expired tokens, tampered signatures and wrong signing secrets", () => {
    const { token, expiresAt } = issueToken("operator key", 100);
    const expires = Date.parse(expiresAt);
    expect(verifyToken(token, "operator key", expires - 1)).toBe(true);
    expect(verifyToken(token, "operator key", expires)).toBe(false);
    expect(verifyToken(token, "different key", 200)).toBe(false);
    const [body, signature] = token.split(".");
    expect(verifyToken(`${body}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`, "operator key", 200)).toBe(false);
  });
  it("allows five attempts per rolling minute, independent for each IP", () => {
    const allow = createThrottle();
    for (let i = 0; i < 5; i++) expect(allow("a", 1000 + i)).toBe(true);
    expect(allow("a", 60_999)).toBe(false);
    expect(allow("b", 60_999)).toBe(true);
    expect(allow("a", 61_000)).toBe(true);
  });
});

describe("reconciliation", () => {
  it("requires cleanup before terminal status and all items to be terminal before completion", () => {
    expect(canTransition("initializing", "provisioning")).toBe(false);
    expect(canTransition("processing", "completed")).toBe(false);
    expect(canTransition("deleting", "completed")).toBe(true);
    expect(canTransition("failed", "processing")).toBe(false);
    const run = job();
    expect(isDone(run)).toBe(false);
    run.counts.failed++;
    expect(isDone(run)).toBe(true);
  });
  it("does not treat unknown scores as acceptable until the deadline", () => {
    const deadline = "2026-01-01T00:00:00Z";
    const schedule = { type: "spot-window", minPlacementScore: "Low", targetMaxPricePerHour: .1, deadline } as const;
    expect(meetsWindow(schedule, .08, "DataNotFoundOrStale", Date.parse(deadline) - 1)).toBe(false);
    expect(meetsWindow(schedule, .15, "Unknown", Date.parse(deadline))).toBe(true);
  });
  it("charges observed node-hours at persisted rates and recognizes disappeared Spot nodes", () => {
    const run = job();
    const spot = { name: "spot", priority: "Spot", vmSize: base.vmSize, arch: "arm64", ready: true } as const;
    const regular = { ...spot, name: "regular", priority: "Regular" } as const;
    run.internal = { observation: { at: "2026-01-01T00:00:00Z", nodes: [spot, regular] } };
    expect(accrue(run, "2026-01-01T01:00:00Z")).toMatchObject({ spotCost: .05, systemPoolCost: .1, nodeHours: 1 });
    expect(spotEvictions([spot, regular], [])).toEqual([spot]);
  });
});

describe("fixtures and Kubernetes objects", () => {
  it("generates deterministic IDs and task-compatible payloads without external data", () => {
    const id = job().id;
    const image = sampleItems(id, "image-generation", 10, "product design");
    expect(image).toEqual(sampleItems(id, "image-generation", 10, "product design"));
    expect(new Set(image.map(item => item.id)).size).toBe(10);
    expect(image[0].input).toMatchObject({ width: 512, height: 512, seed: expect.any(Number) });
    expect(image.every(item => Number(item.input.steps) >= 1 && Number(item.input.steps) <= 4)).toBe(true);
    expect(sampleItems(id, "text-extraction", 1)[0].input).toMatchObject({ fields: expect.any(Array) });
    expect(sampleItems(id, "audio-transcription", 74)[73].input.index).toBe(0);
    const dna = sampleItems(id, "embeddings", 1, "genomic")[0].input;
    expect(dna).toMatchObject({ kind: "dna", text: expect.stringMatching(/^[ACGT]+$/) });
  });
  it("keeps fixed and NAP workload selectors and GPU resources consistent", () => {
    const cfg = readConfig({ AUTH_MODE: "none", HF_TOKEN: "test-only", ACR_LOGIN_SERVER: "example.azurecr.io" });
    const fixed = buildManifests(job(), cfg);
    expect(fixed.deployment.spec?.template.spec?.nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", [spotKey]: "spot" });
    expect(fixed.nodePool).toBeUndefined();
    const gpuJob = job(true);
    gpuJob.selection = { ...gpuJob.selection!, vmSize: "Standard_NC4as_T4_v3", architecture: "gpu" };
    gpuJob.effectiveSkus = ["Standard_NC4as_T4_v3"];
    const nap = buildManifests(gpuJob, cfg);
    const pod = nap.deployment.spec?.template.spec;
    expect(pod?.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64", "karpenter.sh/capacity-type": "spot", "karpenter.sh/nodepool": "spotforge-spot" });
    expect(pod?.containers[0].resources?.requests?.["nvidia.com/gpu"]).toBe("1");
    expect(nap.nodePool?.spec.template.spec.requirements).toContainEqual({ key: "topology.kubernetes.io/zone", operator: "In", values: ["eastus-1"] });
    expect(nap.nodePool?.spec.disruption).toEqual({ consolidationPolicy: "WhenEmpty", consolidateAfter: "5m" });
    expect(nap.deployment.spec?.template.metadata?.annotations?.["karpenter.sh/do-not-disrupt"]).toBe("true");
    expect(nap.plugin?.spec?.template.spec?.tolerations?.map(t => t.key)).toEqual([spotKey, "sku"]);
    expect(pod?.containers[0].env?.find(env => env.name === "HF_TOKEN")?.valueFrom?.secretKeyRef?.name).toBe("spotforge-hf");
  });
});
