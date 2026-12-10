import { beforeEach, expect, it, vi } from "vitest";
import { readConfig } from "../config";
import { Jobs } from "./jobs";
import { HttpError } from "./errors";
import type { JobStatus, RegionOption } from "../models";
import type { StoredJob } from "./store";

const fake = vi.hoisted(() => ({
  getJob: vi.fn(), mustJob: vi.fn(), replaceJob: vi.fn(), event: vi.fn(), jobItems: vi.fn(), queueCounts: vi.fn(), deleteQueues: vi.fn(), failStuckItem: vi.fn(),
  jobsReservingCredentials: vi.fn(), clusters: vi.fn(), credentialNames: vi.fn(), getCluster: vi.fn(), checkAdmission: vi.fn(), provision: vi.fn(),
  initQueues: vi.fn(), putInitialItem: vi.fn(), enqueue: vi.fn(),
  settleClusterCreate: vi.fn(), deleteCluster: vi.fn(), deleteCredential: vi.fn(), observe: vi.fn(),
}));
vi.mock("./azure", () => ({ requireAzure: () => { throw new Error("Live Azure call in offline test"); } }));
vi.mock("./store", () => fake);
vi.mock("./aks", () => ({
  Aks: class {
    settleClusterCreate = fake.settleClusterCreate;
    deleteCluster = fake.deleteCluster;
    deleteCredential = fake.deleteCredential;
    observe = fake.observe;
    clusters = fake.clusters;
    credentialNames = fake.credentialNames;
    getCluster = fake.getCluster;
    checkAdmission = fake.checkAdmission;
    provision = fake.provision;
  },
  jobHex: (id: string) => id.replaceAll("-", ""),
  clusterName: (id: string) => `sf-${id.replaceAll("-", "")}`,
}));

let job: StoredJob;
const cfg = readConfig({ AUTH_MODE: "none" });
beforeEach(() => {
  vi.resetAllMocks();
  job = {
    id: "ec1e9603-a3f0-4ccc-82ea-28e814b8c406", name: "fixture", taskType: "embeddings", modelId: "BAAI/bge-small-en-v1.5",
    useHfToken: false, status: "processing", queueName: "sample", poisonQueueName: "poison", _etag: "initial",
    compute: { mode: "basic", architecture: "amd", priority: 50, schedule: { type: "immediate" } },
    cluster: { nap: false, name: "sf-fixture", region: "eastus", resourceGroup: "compute", status: "Ready" },
    counts: { total: 2, pending: 2, completed: 0, failed: 0, inFlight: 0, retried: 0 },
    costs: { spotCost: 0, systemPoolCost: 0, paygEquivalentCost: 0, savingsPct: 0, nodeHours: 0 },
    evictions: 0, activeNodes: 0, activePods: 0, throughputPerMin: 0, avgSecondsPerItem: 0, createdAt: "2026-01-01T00:00:00Z",
  };
  fake.getJob.mockImplementation(async () => job);
  fake.mustJob.mockImplementation(async () => job);
  fake.replaceJob.mockImplementation(async (next: StoredJob) => {
    if (job._etag !== next._etag) throw Object.assign(new Error("Precondition failed"), { statusCode: 412 });
    job = { ...next, _etag: `${next._etag}!` };
    return job;
  });
  for (const fn of [fake.event, fake.deleteQueues, fake.deleteCluster, fake.deleteCredential, fake.enqueue, fake.initQueues, fake.putInitialItem]) {
    fn.mockResolvedValue(undefined);
  }
  fake.observe.mockResolvedValue({ nodes: [], activePods: 0 });
  fake.queueCounts.mockResolvedValue({ visible: 0, poison: 0 });
  fake.settleClusterCreate.mockResolvedValue(true);
  fake.jobsReservingCredentials.mockResolvedValue([]);
  fake.checkAdmission.mockResolvedValue(undefined);
  fake.clusters.mockResolvedValue([]);
  fake.credentialNames.mockResolvedValue([]);
});

it("resumes initialization with all item documents before enqueueing", async () => {
  job.status = "initializing";
  await new Jobs(cfg)["step"](job.id);
  expect(job.status).toBe("draft");
  expect(fake.putInitialItem).toHaveBeenCalledTimes(2);
  expect(fake.putInitialItem.mock.invocationCallOrder[1]).toBeLessThan(fake.enqueue.mock.invocationCallOrder[0]);
  expect(fake.enqueue.mock.calls.map(([item]) => item.id)).toEqual(fake.putInitialItem.mock.calls.map(([item]) => item.id));
});

it("drains without deleting in-flight work and leaves the job deleting if teardown fails", async () => {
  fake.jobItems.mockResolvedValue([{ status: "completed", attempts: 1 }, { status: "processing", attempts: 2 }]);
  await new Jobs(cfg)["step"](job.id);
  expect(job.status).toBe("draining");
  expect(job.counts).toMatchObject({ completed: 1, inFlight: 1, retried: 1 });
  expect(fake.deleteCluster).not.toHaveBeenCalled();

  fake.jobItems.mockResolvedValue([{ status: "completed", attempts: 1 }, { status: "failed", attempts: 6 }]);
  await new Jobs(cfg)["step"](job.id);
  expect(job.status).toBe("deleting");
  fake.deleteCredential.mockRejectedValueOnce(new Error("Credential still present"));
  await expect(new Jobs(cfg)["step"](job.id)).rejects.toThrow("Credential still present");
  expect(job.status).toBe("deleting");
  expect(fake.deleteQueues).not.toHaveBeenCalled();
  await new Jobs(cfg)["step"](job.id);
  expect(fake.deleteQueues).toHaveBeenCalled();
  expect(job.status).toBe("completed");
});

it("waits for cancelled provisioning to settle before deleting resources", async () => {
  job.status = "provisioning";
  job.cancelRequested = true;
  await new Jobs(cfg)["step"](job.id);
  expect(job.status).toBe("deleting");
  fake.settleClusterCreate.mockResolvedValueOnce(false);
  await new Jobs(cfg)["step"](job.id);
  expect(fake.deleteCluster).not.toHaveBeenCalled();
  await new Jobs(cfg)["step"](job.id);
  expect(job.status).toBe("cancelled");
});

it("preserves a batch finished before expiry even if the observer wakes after TTL", async () => {
  job.expiresAt = "2026-01-01T01:00:00Z";
  fake.jobItems.mockResolvedValue([
    { status: "completed", attempts: 1, completedAt: "2026-01-01T00:20:00Z" },
    { status: "failed", attempts: 6, completedAt: "2026-01-01T00:30:00Z" },
  ]);
  const restarted = new Jobs(cfg);
  await restarted["step"](job.id);
  expect(job.status).toBe("deleting");
  expect(job.error).toBeUndefined();
  await restarted["step"](job.id);
  expect(job.status).toBe("completed");
});

it.each<JobStatus>(["initializing", "draft", "scheduled", "provisioning", "pulling-model", "processing", "draining", "deleting", "completed", "failed", "cancelled"])(
  "handles cancel for %s", async status => {
    job.status = status;
    const jobs = new Jobs(cfg);
    if (status === "initializing") await expect(jobs.cancel(job.id)).rejects.toMatchObject({ status: 409 });
    else await expect(jobs.cancel(job.id)).resolves.toMatchObject({ status });
    const unchanged = ["initializing", "deleting", "completed", "failed", "cancelled"].includes(status);
    expect(fake.replaceJob).toHaveBeenCalledTimes(unchanged ? 0 : 1);
    expect(job.cancelRequested).toBe(unchanged ? undefined : true);
  },
);

it.each(["processing", "deleting"] as const)("re-reads a cancel 412 when the latest job is %s", async status => {
  fake.replaceJob.mockImplementationOnce(async () => {
    job = { ...job, status, _etag: "after-412" };
    throw { statusCode: 412 };
  });
  const updated = await new Jobs(cfg).cancel(job.id);
  expect(fake.mustJob).toHaveBeenCalledTimes(2);
  expect(updated.cancelRequested).toBe(status === "processing" ? true : undefined);
});

it("only fails stale pending or processing items when the queue has poison and no visible messages", async () => {
  fake.queueCounts.mockResolvedValue({ visible: 0, poison: 1 });
  job.counts.total = 4;
  const fresh = { id: "fresh", status: "processing", attempts: 2, _ts: Math.floor(Date.now()/1000) };
  const old = { id: "old", status: "pending", attempts: 1 };
  fake.jobItems.mockResolvedValue([fresh, old, { ...old, id: "processing", status: "processing" }, { ...old, id: "done", status: "completed" }]);
  fake.failStuckItem.mockImplementation(async item => ({ item: { ...item, status: "failed" }, changed: true }));
  await new Jobs(cfg)["step"](job.id);
  expect(fake.failStuckItem.mock.calls.map(([item]) => item.id)).toEqual(["old", "processing"]);
  expect(fake.event).toHaveBeenCalledWith(job.id, "error", expect.stringContaining("old"));
  expect(job.counts).toMatchObject({ failed: 2, completed: 1, inFlight: 1 });
});

const row: RegionOption = { region: "eastus", vmSize: "Standard_D4as_v5", architecture: "amd", vcpusPerNode: 4, nodeCount: 2,
  spotPricePerHour: 0.05, paygPricePerHour: 0.1, systemPoolPricePerHour: 0.2, placementScore: "High", eligible: true,
  estimatedMinutes: 15, estimatedCost: 1, estimatedPaygCost: 2, savingsPct: 50, spotQuotaAvailable: 20, regularQuotaAvailable: 8, rank: 1 };
function selectionFor(jobs: Jobs, options: RegionOption[] = [row]) {
  return vi.spyOn(jobs.arbitrary, "evaluate").mockResolvedValue({
    result: { generatedAt: job.createdAt, taskType: job.taskType, architecture: "amd", itemCount: 2, options, warnings: [] },
    pools: new Map([["eastus", { vmSize: row.vmSize, pricePerHour: .2 }]]),
  });
}
function provisioning() {
  job.status = "provisioning";
  job.selection = { ...row, selectedAt: job.createdAt };
  job.launchedAt = job.createdAt;
}

it("revalidates a restart before submission, waits, then seeds provisioning cost on readiness", async () => {
  provisioning();
  const jobs = new Jobs(cfg);
  const evaluate = selectionFor(jobs);
  const intent = job.compute;
  fake.provision.mockResolvedValueOnce(undefined).mockResolvedValueOnce("/clusters/sf-fixture");
  await jobs["step"](job.id);
  expect(job.status).toBe("provisioning");
  expect(evaluate).toHaveBeenCalledWith(job.taskType, 2, intent, true, "eastus");
  await jobs["step"](job.id);
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(job.status).toBe("pulling-model");
  expect(job.internal?.observation).toMatchObject({ at: job.launchedAt, nodes: [expect.objectContaining({ priority: "Regular" }), expect.objectContaining({ priority: "Spot" }), expect.objectContaining({ priority: "Spot" })] });
});

it.each([412, 429, 503, 409, 403])("classifies provisioning failure %i", async code => {
  provisioning();
  const jobs = new Jobs(cfg);
  fake.getCluster.mockResolvedValue({ id: "/cluster" });
  fake.provision.mockRejectedValue({ statusCode: code, message: "provider detail" });
  if (code === 403) {
    await jobs["step"](job.id);
    expect(job).toMatchObject({ status: "deleting", error: "AKS provisioning or workload deployment failed" });
  } else {
    await expect(jobs["step"](job.id)).rejects.toMatchObject({ statusCode: code });
    expect(job.status).toBe("provisioning");
  }
});

it("does not submit an ineligible restart or one denied admission", async () => {
  provisioning();
  const jobs = new Jobs(cfg);
  selectionFor(jobs, []);
  await jobs["step"](job.id);
  expect(job).toMatchObject({ status: "deleting", error: "Launch selection no longer eligible" });
  provisioning();
  selectionFor(jobs);
  fake.checkAdmission.mockRejectedValue(new HttpError(409, "No credential slots"));
  await jobs["step"](job.id);
  expect(job).toMatchObject({ status: "deleting", error: "No credential slots" });
  expect(fake.provision).not.toHaveBeenCalled();
});

it("persists only eligible same-region NAP SKUs within the CPU limit", async () => {
  const jobs = new Jobs(cfg);
  job.compute.napEnabled = true;
  const fallback = { ...row, vmSize: "Standard_D8as_v5", vcpusPerNode: 8 };
  selectionFor(jobs, [row, fallback, { ...fallback, vmSize: "oversized", vcpusPerNode: 12 },
    { ...fallback, vmSize: "over-cap", eligible: false }, { ...fallback, vmSize: "wrong-region", region: "westus" }]);
  const selected = await jobs["select"](job, false);
  expect(selected?.effectiveSkus).toEqual([row.vmSize, fallback.vmSize]);
  expect(Object.keys(selected?.internal?.prices ?? {})).toEqual([row.vmSize, fallback.vmSize]);
});

it("does not satisfy a scheduled score threshold with a stale score before the deadline", async () => {
  const jobs = new Jobs(cfg);
  job.compute.schedule = { type: "spot-window", minPlacementScore: "High", deadline: "2099-01-01T00:00:00Z" };
  selectionFor(jobs, [{ ...row, stale: true }]);
  expect(await jobs["select"](job, true)).toBeUndefined();
  job.compute.schedule.deadline = "2000-01-01T00:00:00Z";
  expect(await jobs["select"](job, true)).toMatchObject({ selection: { stale: true } });
});

it.each([
  { status: "processing", expired: false, deleteNow: false, cleanup: false },
  { status: "processing", expired: true, deleteNow: false, cleanup: true },
  { status: "completed", expired: false, deleteNow: true, cleanup: false },
  { status: "missing", expired: false, deleteNow: true, cleanup: false },
  { status: "missing", expired: true, deleteNow: false, cleanup: false, locked: true },
] as const)("reaps status=$status expired=$expired locked=$locked", async scenario => {
  const jobs = new Jobs(readConfig({ AUTH_MODE: "none", COSMOS_ENDPOINT: "https://example.invalid" }));
  vi.spyOn(jobs, "kick").mockImplementation(() => {});
  const name = `sf-${job.id.replaceAll("-", "")}`;
  const expiresAt = scenario.expired ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z";
  fake.clusters.mockResolvedValue([{ name, tags: { "spotforge-job": job.id, "spotforge-expires-at": expiresAt } }]);
  if (scenario.status === "missing") fake.getJob.mockResolvedValue(undefined);
  else job.status = scenario.status;
  fake.jobItems.mockResolvedValue([]);
  if ("locked" in scenario) jobs["active"].set(job.id, Promise.resolve());
  await jobs["reap"]();
  expect(fake.deleteCluster).toHaveBeenCalledTimes(scenario.deleteNow ? 1 : 0);
  expect(fake.deleteCredential).toHaveBeenCalledTimes(scenario.deleteNow ? 1 : 0);
  expect(job.error).toBe(scenario.cleanup ? "max TTL expired" : undefined);
  expect(jobs.reaperStatus().clusters).toMatchObject([{ name, expiresAt }]);
});

it("removes only orphan job credentials after confirming that the cluster is absent", async () => {
  const jobs = new Jobs(readConfig({ AUTH_MODE: "none", COSMOS_ENDPOINT: "https://example.invalid" }));
  const orphan = `sf-${"a".repeat(32)}`, existing = `sf-${"b".repeat(32)}`, live = `sf-${job.id.replaceAll("-", "")}`;
  fake.credentialNames.mockResolvedValue(["external-credential", live, orphan, existing]);
  fake.getJob.mockImplementation(async id => id === job.id ? job : undefined);
  fake.getCluster.mockImplementation(async name => name === existing ? { name } : undefined);
  await jobs["reap"]();
  expect(fake.deleteCredential.mock.calls).toEqual([[orphan]]);
});

it("charges provisioned nodes through cluster deletion, not later credential retries", async () => {
  vi.useFakeTimers();
  try {
    const launch = new Date("2026-01-01T00:00:00Z");
    vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
    provisioning();
    job.launchedAt = launch.toISOString();
    job.expiresAt = "2026-01-01T01:30:00Z";
    job.systemPool = { vmSize: row.vmSize, pricePerHour: 0.2 };
    fake.getCluster.mockResolvedValue({ id: "/cluster" });
    fake.provision.mockResolvedValue("/cluster");
    const jobs = new Jobs(cfg);
    vi.spyOn(jobs, "kick").mockImplementation(() => {});
    await jobs["step"](job.id);
    expect(job.status).toBe("pulling-model");
    job.cancelRequested = true;
    await jobs["step"](job.id);
    vi.setSystemTime(new Date("2026-01-01T02:00:00Z"));
    fake.deleteCredential.mockRejectedValueOnce(new Error("Retry deletion"));
    await expect(jobs["step"](job.id)).rejects.toThrow("Retry deletion");
    expect(job.costs).toMatchObject({ spotCost: 0.2, systemPoolCost: 0.4, nodeHours: 4 });
    vi.setSystemTime(new Date("2026-01-01T03:00:00Z"));
    await jobs["step"](job.id);
    expect(job.costs.nodeHours).toBe(4);
    expect(fake.deleteCluster).toHaveBeenCalledTimes(1);
    expect(job.status).toBe("cancelled");
  } finally { vi.useRealTimers(); }
});

it.each([["draining", 1, 0], ["processing", 0, 0], ["processing", 1, 1]] as const)(
  "only counts removed Spot nodes while processing and not draining (%s visible=%i)", async (status, visible, evictions) => {
    job.status = status;
    job.internal = { observation: { at: job.createdAt, nodes: [{ name: "gone", vmSize: row.vmSize, arch: "amd64", ready: true, priority: "Spot" }] } };
    fake.queueCounts.mockResolvedValue({ visible, poison: 0 });
    fake.jobItems.mockResolvedValue([{ status: "processing", attempts: 1, startedAt: job.createdAt }]);
    await new Jobs(cfg)["step"](job.id);
    expect(job.evictions).toBe(evictions);
  },
);
