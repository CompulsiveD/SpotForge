import { randomUUID } from "node:crypto";
import type { Config } from "../config";
import type { ComputeConfig, RegionOption, TaskType } from "../models";
import { Aks, clusterName, jobHex } from "./aks";
import { Arbitrage } from "./arbitrage";
import { taskTypes } from "./catalog";
import { HttpError, statusOf } from "./errors";
import { maxAttempts, visibilityTimeoutSeconds } from "./manifests";
import { sampleItems } from "./sample-data";
import { accrue, canTransition, expiryError, isDone, meetsWindow, spotEvictions, terminal, terminalOutcome } from "./state";
import * as store from "./store";
import type { NodeObservation, StoredJob } from "./store";

type Point = { t: string; completed: number; throughputPerMin: number; spotCost: number };
type ReaperCluster = { name: string; jobId: string; expiresAt: string; status: string };
type SelectionRequest = { region: string; vmSize: string };
const nowIso = () => new Date().toISOString();
const capHistory = 240;
const stalledMs = visibilityTimeoutSeconds * maxAttempts * 1000;

export class Jobs {
  readonly arbitrary: Arbitrage;
  private aks: Aks;
  private active = new Map<string, Promise<unknown>>();
  private series = new Map<string, Point[]>();
  private scheduledCheck = new Map<string, { next: number; overdue: boolean }>();
  private reaper = { lastRunAt: null as string | null, clusters: [] as ReaperCluster[] };
  private kickPending = false;
  private ticking = false;
  private reaping = false;
  private launchedValidation = new Set<string>();
  private admission: Promise<unknown> = Promise.resolve();
  constructor(private config: Config) {
    this.arbitrary = new Arbitrage(config);
    this.aks = new Aks(config);
  }
  start() {
    setInterval(() => this.kick(), this.config.monitorSeconds * 1000).unref();
    if (this.config.features.aks) {
      setInterval(() => void this.reap().catch(this.report), this.config.reaperSeconds * 1000).unref();
      void this.reap().catch(this.report);
    }
    this.kick();
  }
  private report = (error: unknown) => {
    if (statusOf(error) !== 412) console.error("SpotForge background operation failed:", error instanceof Error ? error.name : "unknown", statusOf(error) || "");
  };
  private exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const running = this.active.get(id);
    if (running) return running.then(() => this.exclusive(id, fn), () => this.exclusive(id, fn));
    const next = Promise.resolve().then(fn).finally(() => this.active.delete(id));
    this.active.set(id, next);
    return next;
  }
  kick() {
    if (this.kickPending) return;
    this.kickPending = true;
    setImmediate(() => {
      this.kickPending = false;
      void this.tick().catch(this.report);
    });
  }
  private async tick() {
    if (this.ticking || !this.config.cosmosEndpoint) return;
    this.ticking = true;
    try {
      for (const { id } of await store.jobsToReconcile()) {
        if (this.active.has(id)) continue;
        void this.exclusive(id, () => this.step(id)).catch(this.report);
      }
    } finally { this.ticking = false; }
  }
  private async transition(job: StoredJob, status: StoredJob["status"], message: string, patch: Partial<StoredJob> = {}) {
    if (!canTransition(job.status, status)) throw new HttpError(409, `Cannot transition from ${job.status} to ${status}`);
    const updated = await store.replaceJob({ ...job, ...patch, status });
    await store.event(job.id, status, message).catch(this.report);
    return updated;
  }
  private async admit<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = this.admission.then(async () => {
      await this.aks.checkAdmission(id, await store.jobsReservingCredentials());
      return action();
    });
    this.admission = next.catch(() => undefined);
    return next;
  }
  async create(taskType: TaskType, count: number, name?: string, theme?: string) {
    if (!this.config.storage || !this.config.cosmosEndpoint) throw new HttpError(503, "Storage and Cosmos DB are not configured");
    const id = randomUUID();
    return this.exclusive(id, async () => {
      const job = await store.createJob({
        id, name: name ?? `${taskType} batch`, taskType, modelId: taskTypes[taskType].defaultModel, useHfToken: false,
        status: "initializing", queueName: `job-${jobHex(id)}`, poisonQueueName: `job-${jobHex(id)}-poison`,
        compute: { mode: "basic", architecture: "amd", priority: 50, schedule: { type: "immediate" } },
        counts: { total: count, pending: count, inFlight: 0, completed: 0, failed: 0, retried: 0 },
        costs: { spotCost: 0, systemPoolCost: 0, paygEquivalentCost: 0, savingsPct: 0, nodeHours: 0 },
        activeNodes: 0, activePods: 0, avgSecondsPerItem: 0, evictions: 0, throughputPerMin: 0,
        createdAt: nowIso(), internal: { theme },
      });
      await store.event(job.id, "initializing", "Creating and enqueuing work items").catch(this.report);
      return this.initialize(job);
    });
  }
  private async initialize(job: StoredJob) {
    const items = sampleItems(job.id, job.taskType, job.counts.total, job.internal?.theme);
    await store.initQueues(job);
    for (let i = 0; i < items.length; i += 12) await Promise.all(items.slice(i, i + 12).map(store.putInitialItem));
    for (let i = 0; i < items.length; i += 12) await Promise.all(items.slice(i, i + 12).map(item => store.enqueue(item, job.queueName)));
    return this.transition(job, "draft", "Work items queued; ready to launch");
  }
  async launch(id: string, compute: ComputeConfig, modelId: string, useHfToken: boolean, requested?: SelectionRequest) {
    if (!this.config.features.aks) throw new HttpError(503, "AKS is not configured");
    const job = await store.mustJob(id);
    if (job.status !== "draft") throw new HttpError(409, "Only draft jobs can be launched");
    if (requested && !this.config.regions.includes(requested.region)) throw new HttpError(400, "Selection region is not configured");
    const intent: StoredJob = { ...job, compute, modelId, useHfToken, internal: { ...job.internal, requested } };
    let updated: StoredJob;
    if (compute.schedule.type === "spot-window") {
      updated = await this.admit(id, () => this.transition(intent, "scheduled", "Waiting for the configured Spot window"));
    } else {
      const selected = await this.select(intent, false);
      if (!selected) throw new HttpError(409, "No eligible selection; refresh arbitrage and try another option");
      updated = await this.admit(id, () => this.transition(intent, "provisioning", "Launch intent accepted", selected));
      this.launchedValidation.add(id);
      await store.event(id, "quota-checked", "Selected region, worker SKU and system pool passed admission").catch(this.report);
    }
    this.kick();
    return updated;
  }
  private async select(job: StoredJob, scheduled: boolean): Promise<Partial<StoredJob> | undefined> {
    const requested = job.internal?.requested;
    const { result, pools } = await this.arbitrary.evaluate(job.taskType, job.counts.total, job.compute, true, requested?.region);
    const filter = (row: RegionOption) => row.eligible
      && (!requested || (requested.region === row.region && requested.vmSize === row.vmSize))
      && (!scheduled || meetsWindow(job.compute.schedule, row.spotPricePerHour, row.stale ? "Unknown" : row.placementScore));
    const choice = result.options.find(filter);
    if (!choice) return;
    const nap = Boolean(job.compute.napEnabled);
    const selectedAt = nowIso();
    const candidates = nap ? result.options.filter(row => row.eligible && row.region === choice.region
      && row.vcpusPerNode <= choice.nodeCount * choice.vcpusPerNode) : [choice];
    const prices = Object.fromEntries(candidates.map(row => [row.vmSize, { spot: row.spotPricePerHour!, payg: row.paygPricePerHour! }]));
    return {
      compute: { ...job.compute, nodeCount: choice.nodeCount, maxSpotPricePerHour: job.compute.maxSpotPricePerHour ?? -1 },
      cluster: { name: clusterName(job.id), resourceGroup: this.config.resourceGroup!, region: choice.region, nap, status: "Pending" },
      selection: { ...choice, selectedAt }, systemPool: pools.get(choice.region)!, effectiveSkus: candidates.map(row => row.vmSize),
      launchedAt: selectedAt, expiresAt: new Date(Date.parse(selectedAt) + this.config.clusterTtlMinutes * 60_000).toISOString(),
      internal: { ...job.internal, prices },
    };
  }
  async cancel(id: string) {
    for (let attempt = 0;; attempt++) {
      const job = await store.mustJob(id);
      if (job.status === "deleting" || terminal(job.status) || job.cancelRequested) return job;
      if (job.status === "initializing") throw new HttpError(409, "Job is still initializing");
      try {
        const updated = await store.replaceJob({ ...job, cancelRequested: true });
        this.kick();
        return updated;
      } catch (error) {
        if (statusOf(error) !== 412 || attempt === 2) throw error;
      }
    }
  }
  async remove(id: string) {
    await this.exclusive(id, async () => {
      const job = await store.getJob(id);
      if (!job) throw new HttpError(404, "Job not found");
      if (!terminal(job.status) && job.status !== "draft") throw new HttpError(409, "Only draft or terminal jobs can be deleted");
      const intent = job.internal?.removing ? job : await store.replaceJob({ ...job, internal: { ...job.internal, removing: true } });
      await store.removeJob(intent);
      this.series.delete(id);
    });
  }
  async metrics(job: StoredJob) {
    return { job: store.publicJob(job), queue: terminal(job.status) ? { visible: 0, poison: 0 } : await store.queueCounts(job),
      nodes: terminal(job.status) ? [] : (job.internal?.observation?.nodes ?? []).filter(node => !node.estimated), series: this.series.get(job.id) ?? [] };
  }
  reaperStatus() { return this.reaper; }
  private async beginCleanup(job: StoredJob, error?: string) {
    return this.transition(job, "deleting", "Tearing down ephemeral job resources", { error: error ?? job.error });
  }
  private async step(id: string) {
    let job = await store.getJob(id);
    if (!job) return;
    if (job.internal?.removing) { await store.removeJob(job); this.series.delete(id); return; }
    if (job.status === "initializing") { await this.initialize(job); return; }
    if (job.status === "deleting") {
      if (job.cluster) {
        const name = job.cluster.name;
        if (!job.internal?.clusterDeletedAt) {
          if (!await this.aks.settleClusterCreate(name)) return;
          await this.aks.deleteCluster(name);
          const clusterDeletedAt = nowIso();
          job = await store.replaceJob({ ...job, costs: accrue(job, clusterDeletedAt),
            internal: { ...job.internal, clusterDeletedAt, observation: undefined } });
        }
        await this.aks.deleteCredential(name);
      }
      await store.deleteQueues(job);
      const outcome = terminalOutcome(job);
      await this.transition(job, outcome, job.error ?? `Job ${outcome}; resources removed`, {
        completedAt: nowIso(), activeNodes: 0, activePods: 0, cluster: job.cluster && { ...job.cluster, status: "Deleted" },
      });
      this.scheduledCheck.delete(id);
      this.launchedValidation.delete(id);
      return;
    }
    if (job.cancelRequested) { await this.beginCleanup(job); this.kick(); return; }
    if (job.expiresAt && Date.now() >= Date.parse(job.expiresAt)) {
      if (job.status === "pulling-model" || job.status === "processing" || job.status === "draining") await this.observe(job, true);
      else await this.beginCleanup(job, expiryError);
      this.kick();
      return;
    }
    if (job.status === "scheduled") {
      const time = Date.now();
      const overdue = Boolean(job.compute.schedule.deadline && time >= Date.parse(job.compute.schedule.deadline));
      const prior = this.scheduledCheck.get(id);
      if (prior && time < prior.next && (!overdue || prior.overdue)) return;
      this.scheduledCheck.set(id, { next: time + this.config.schedulerSeconds * 1000, overdue });
      const selection = await this.select(job, true);
      if (!selection) return;
      const scheduled = job;
      try { await this.admit(id, () => this.transition(scheduled, "provisioning", "Spot window met; quota and prices checked", selection)); }
      catch (error) { if (statusOf(error) === 409) return; throw error; }
      this.launchedValidation.add(id);
      this.scheduledCheck.delete(id);
      await store.event(id, "quota-checked", "Selected region, worker SKU and system pool passed admission").catch(this.report);
      this.kick();
      return;
    }
    if (job.status === "provisioning") {
      await this.provision(job);
      return;
    }
    if (job.status === "pulling-model" || job.status === "processing" || job.status === "draining") await this.observe(job);
  }
  private async provision(job: StoredJob) {
    let current = job;
    try {
      if (!this.launchedValidation.has(job.id) && !await this.aks.getCluster(job.cluster!.name)) {
        const { region, vmSize } = job.selection!;
        const selection = await this.select({ ...job, internal: { ...job.internal, requested: { region, vmSize } } }, false);
        if (!selection) { await this.beginCleanup(job, "Launch selection no longer eligible"); return; }
        current = await this.admit(job.id, () => store.replaceJob({ ...job, ...selection, launchedAt: job.launchedAt, expiresAt: job.expiresAt }));
        await store.event(job.id, "quota-checked", "Launch quota, restrictions and prices revalidated").catch(this.report);
      }
      if ((await store.getJob(current.id))?._etag !== current._etag) return;
      const resourceId = await this.aks.provision(current);
      this.launchedValidation.add(job.id);
      if (resourceId) {
        const selection = current.selection!;
        const node = (name: string, vmSize: string, arch: string, priority: NodeObservation["priority"]): NodeObservation =>
          ({ name, vmSize, arch, priority, ready: false, estimated: true });
        const nodes = [node("estimated-system", current.systemPool!.vmSize, "amd64", "Regular"),
          ...Array.from({ length: selection.nodeCount }, (_, i) => node(`estimated-spot-${i}`, selection.vmSize, selection.architecture, "Spot"))];
        await this.transition(current, "pulling-model", "Workers deployed; downloading model and starting inference", {
          cluster: { ...current.cluster!, resourceId, status: "Ready" },
          internal: { ...current.internal, observation: { at: current.launchedAt ?? nowIso(), nodes } },
        });
        this.launchedValidation.delete(job.id);
        this.kick();
      }
    } catch (error) {
      const code = statusOf(error);
      if (code === 412 || code === 429 || code >= 500 || code === 409 && !(error instanceof HttpError)) throw error;
      // Provider errors can contain resource URLs or request bodies; do not persist them.
      await this.beginCleanup(current, error instanceof HttpError ? error.message : "AKS provisioning or workload deployment failed");
      this.kick();
    }
  }
  private async observe(job: StoredJob, expired = false) {
    const at = nowIso();
    const items = await store.jobItems(job.id);
    const queue = !expired && items.some(item => item.status === "pending" || item.status === "processing")
      ? await store.queueCounts(job) : undefined;
    if (queue?.visible === 0 && queue.poison > 0) {
      for (const [index, item] of items.entries()) {
        if (item.status !== "pending" && item.status !== "processing") continue;
        const lastActivity = Math.max(item._ts ? item._ts * 1000 : 0, Date.parse(item.startedAt ?? job.launchedAt ?? job.createdAt));
        if (Date.parse(at) - lastActivity <= stalledMs) continue;
        const result = await store.failStuckItem(item, at);
        items[index] = result.item;
        if (result.changed) await store.event(job.id, "error", `Marked stalled item ${item.id} failed after poison-queue delivery`).catch(this.report);
      }
    }
    const counts = { ...job.counts, pending: 0, inFlight: 0, completed: 0, failed: 0, retried: 0 };
    let inference = 0, timed = 0;
    for (const item of items) {
      counts[item.status === "processing" ? "inFlight" : item.status]++;
      counts.retried += Math.max(0, item.attempts - 1);
      if (item.status === "completed" && item.inferenceMs !== undefined) { inference += item.inferenceMs; timed++; }
    }
    const first = items.map(item => item.startedAt).filter((value): value is string => Boolean(value)).sort()[0];
    const start = job.processingStartedAt ?? first;
    const seconds = start ? Math.max(1, (Date.parse(at) - Date.parse(start)) / 1000) : 0;
    let nodes: NodeObservation[] = job.internal?.observation?.nodes ?? [];
    let activePods = job.activePods;
    let observed = false;
    if (!expired) {
      try {
        ({ nodes, activePods } = await this.aks.observe(job));
        observed = true;
      } catch (error) { this.report(error); }
    }
    const evictions = observed && job.status === "processing" && queue && queue.visible > 0 ? spotEvictions(job.internal?.observation?.nodes ?? [], nodes) : [];
    const costs = expired || observed || counts.completed + counts.failed === counts.total ? accrue(job, at) : job.costs;
    const observation = observed || job.internal?.observation && costs !== job.costs ? { at, nodes } : job.internal?.observation;
    const updated: StoredJob = {
      ...job, counts, costs, activePods, activeNodes: nodes.filter(n => n.priority === "Spot" && !n.estimated).length,
      evictions: job.evictions + evictions.length, processingStartedAt: start,
      throughputPerMin: seconds ? (counts.completed * 60 / seconds) : 0, avgSecondsPerItem: timed ? inference / timed / 1000 : 0,
      internal: { ...job.internal, observation },
    };
    let saved: StoredJob;
    const doneAtExpiry = expired && isDone(updated) && items.every(item => item.completedAt && Date.parse(item.completedAt) <= Date.parse(job.expiresAt!));
    if (expired && !doneAtExpiry) {
      saved = await this.transition(updated, "deleting", "Maximum cluster lifetime reached; tearing down", {
        error: expiryError,
      });
      this.kick();
    } else if (isDone(updated)) {
      saved = await this.transition(updated, "deleting", "All work item records are terminal; tearing down");
      this.kick();
    } else if (queue?.visible === 0) {
      saved = job.status === "draining" ? await store.replaceJob(updated) : await this.transition(updated, "draining", "Queue is empty; waiting for in-flight work");
    } else if (start && job.status !== "processing") {
      saved = await this.transition(updated, "processing", "Workers are processing batch items");
    } else saved = await store.replaceJob(updated);
    for (const node of evictions) await store.event(job.id, "eviction", `Observed Spot node disappear: ${node.name}`).catch(this.report);
    const points = this.series.get(job.id) ?? [];
    points.push({ t: at, completed: saved.counts.completed, throughputPerMin: saved.throughputPerMin, spotCost: saved.costs.spotCost });
    if (points.length > capHistory) points.shift();
    if (this.series.size >= 200 && !this.series.has(job.id)) this.series.delete(this.series.keys().next().value!);
    this.series.set(job.id, points);
  }
  private async reap() {
    if (this.reaping || !this.config.cosmosEndpoint) return;
    this.reaping = true;
    try {
      const clusters = await this.aks.clusters();
      const known = new Set(clusters.map(cluster => cluster.name));
      const status: ReaperCluster[] = [];
      const actions: Promise<unknown>[] = [];
      for (const cluster of clusters) {
        const name = cluster.name!, tags = cluster.tags ?? {};
        const jobId = tags["spotforge-job"] ?? "", expiresAt = tags["spotforge-expires-at"] ?? "";
        status.push({ name, jobId, expiresAt, status: cluster.provisioningState ?? "Unknown" });
        const identifiable = /^[0-9a-f-]{36}$/.test(jobId) && clusterName(jobId) === name;
        const job = identifiable ? await store.getJob(jobId) : undefined;
        const expired = Date.parse(expiresAt) <= Date.now();
        const lock = identifiable ? jobId : name;
        if ((expired || !job || terminal(job.status)) && !this.active.has(lock)) {
          actions.push(this.exclusive(lock, async () => {
            const latest = identifiable ? await store.getJob(jobId) : undefined;
            if (latest && !terminal(latest.status)) {
              if (expired && latest.cluster && latest.status !== "deleting") {
                if (latest.status === "pulling-model" || latest.status === "processing" || latest.status === "draining") {
                  await this.observe({ ...latest, expiresAt }, true);
                } else await this.beginCleanup(latest, expiryError);
              }
              this.kick();
              return;
            }
            if (!await this.aks.settleClusterCreate(name)) return;
            await this.aks.deleteCluster(name);
            if (/^sf-[0-9a-f]{32}$/.test(name)) await this.aks.deleteCredential(name);
          }).catch(this.report));
        }
      }
      for (const name of await this.aks.credentialNames()) {
        if (!/^sf-[0-9a-f]{32}$/.test(name) || known.has(name)) continue;
        const hex = name.slice(3);
        const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
        if (this.active.has(id)) continue;
        actions.push(this.exclusive(id, async () => {
          const job = await store.getJob(id);
          if ((!job || terminal(job.status)) && !await this.aks.getCluster(name)) await this.aks.deleteCredential(name);
        }).catch(this.report));
      }
      this.reaper = { lastRunAt: nowIso(), clusters: status };
      await Promise.all(actions);
    } finally { this.reaping = false; }
  }
}
