import { Router } from "express";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { Response } from "express";
import archiver from "archiver";
import type { Config } from "../config";
import type { ArbitrageStreamEvent } from "../models";
import { authHandlers } from "../middleware/auth";
import { architectures, taskTypes } from "../services/catalog";
import { HttpError } from "../services/errors";
import { portalResources } from "../services/resources";
import type { Jobs } from "../services/jobs";
import { terminal } from "../services/state";
import * as store from "../services/store";
import * as validate from "./validation";

const checkJob = (value: unknown) => store.mustJob(validate.id(value));
const artifactTypes = new Set(["image/png", "application/json", "text/plain"]);
async function zip(jobId: string, res: Response) {
  const items = await store.allItems(jobId);
  const archive = archiver("zip", { zlib: { level: 3 } });
  const handleFailure = (error: Error) => archive.destroy(error);
  archive.on("warning", handleFailure);
  archive.on("error", error => { if (res.headersSent && !res.destroyed) res.destroy(error); });
  res.once("close", () => { if (!res.writableEnded) archive.destroy(); });
  res.type("application/zip").attachment(`spotforge-${jobId}.zip`);
  archive.pipe(res);
  try {
    for (const item of items) if (item.outputBlob) {
      if (res.destroyed) return;
      const blob = await store.output(item.outputBlob);
      if (!blob.readableStreamBody) throw new Error("Output blob is not readable");
      const signal = new AbortController();
      const stream = blob.readableStreamBody instanceof Readable ? blob.readableStreamBody : new Readable().wrap(blob.readableStreamBody);
      stream.once("error", handleFailure);
      const abort = () => { if (!res.writableEnded) stream.destroy(); };
      res.once("close", abort);
      try {
        const done = Promise.race([once(archive, "entry", { signal: signal.signal }), once(res, "close", { signal: signal.signal })]);
        try {
          archive.append(stream, { name: `outputs/${item.outputBlob.split("/").at(-1)}` });
          await done;
        } catch (error) {
          void done.catch(() => undefined);
          throw error;
        }
      } finally { signal.abort(); res.removeListener("close", abort); if (!stream.readableEnded) stream.destroy(); }
    }
    if (!res.destroyed) {
      const manifest = Readable.from(items.map(item => `${JSON.stringify(item)}\n`));
      archive.append(manifest, { name: "manifest.jsonl" });
      const signal = new AbortController();
      try {
        await Promise.race([archive.finalize(), once(res, "close", { signal: signal.signal })]);
      } finally { signal.abort(); }
    }
  } catch (error) {
    archive.destroy();
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) { res.removeHeader("Content-Disposition"); res.removeHeader("Content-Type"); throw error; }
  }
}
export function api(config: Config, jobs: Jobs) {
  const router = Router();
  const auth = authHandlers(config.auth);
  router.get("/health", (_req, res) => { res.json({ status: "ok" }); });
  router.get("/auth/status", auth.status);
  router.post("/auth/unlock", auth.unlock);
  router.use(auth.requireAuth);
  router.get("/config", (_req, res) => {
    res.json({ regions: config.regions, architectures, taskTypes, features: config.features, portalResources: portalResources(config) });
  });
  router.post("/jobs", async (req, res): Promise<void> => {
    const body = validate.object(req.body);
    const job = await jobs.create(validate.task(body.taskType), validate.itemCount(body.itemCount),
      validate.optionalString(body.name, "name", 160), validate.optionalString(body.theme, "theme", 120));
    res.status(201).json(store.publicJob(job));
  });
  router.get("/jobs", async (_req, res): Promise<void> => {
    const jobs = await store.listJobs();
    res.json(jobs.filter(job => !job.internal?.removing).map(store.publicJob));
  });
  router.get("/jobs/:id", async (req, res): Promise<void> => { res.json(store.publicJob(await checkJob(req.params.id))); });
  router.delete("/jobs/:id", async (req, res): Promise<void> => {
    await jobs.remove(validate.id(req.params.id));
    res.status(204).end();
  });
  router.post("/arbitrage", async (req, res): Promise<void> => {
    const body = validate.object(req.body);
    const task = validate.task(body.taskType), count = validate.itemCount(body.itemCount), compute = validate.computeConfig(body.compute);
    if (!req.get("Accept")?.split(",").some(value => value.trim().split(";")[0] === "application/x-ndjson")) {
      const { result } = await jobs.arbitrary.evaluate(task, count, compute);
      res.json(result);
      return;
    }
    res.set({ "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const send = (event: ArbitrageStreamEvent) => {
      if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
    };
    const heartbeat = setInterval(() => send({ type: "heartbeat" }), 10_000);
    res.once("close", () => clearInterval(heartbeat));
    try {
      const { result } = await jobs.arbitrary.evaluate(task, count, compute, false, undefined, step => send({ type: "progress", step }));
      send({ type: "result", result });
    } catch (error) {
      console.error("SpotForge discovery failed:", error instanceof Error ? error.name : "unknown");
      send({ type: "error", message: error instanceof HttpError ? error.message : "Region discovery failed. Retry or inspect the API logs in Azure." });
    } finally {
      clearInterval(heartbeat);
      if (!res.destroyed) res.end();
    }
  });
  router.post("/jobs/:id/launch", async (req, res): Promise<void> => {
    if (!config.features.aks) throw new HttpError(503, "AKS is not configured");
    const job = await checkJob(req.params.id);
    if (job.status !== "draft") throw new HttpError(409, "Only draft jobs can be launched");
    const body = validate.object(req.body);
    if ("hfToken" in body || "HF_TOKEN" in body || "token" in body) throw new HttpError(400, "Per-run Hugging Face tokens are not supported");
    const compute = validate.computeConfig(body.compute);
    const useHfToken = validate.bool(body.useHfToken, "useHfToken");
    if (useHfToken && !config.hfToken) throw new HttpError(400, "An operator-provisioned Hugging Face token is not configured");
    const selected = body.selection === undefined ? undefined : validate.object(body.selection);
    const selection = selected && { region: validate.string(selected.region, "selection.region", 40), vmSize: validate.string(selected.vmSize, "selection.vmSize", 80) };
    if (selection && (!config.regions.includes(selection.region) || !(compute.vmSkus ?? architectures[compute.architecture]).includes(selection.vmSize))) {
      throw new HttpError(400, "Selection is outside the configured regions or SKUs");
    }
    const modelId = await validate.validateModel(body.modelId, job.taskType, useHfToken ? config.hfToken : undefined);
    res.json(store.publicJob(await jobs.launch(job.id, compute, modelId, useHfToken, selection)));
  });
  router.post("/jobs/:id/cancel", async (req, res): Promise<void> => {
    res.json(store.publicJob(await jobs.cancel(validate.id(req.params.id))));
  });
  router.get("/jobs/:id/events", async (req, res): Promise<void> => {
    res.json(await store.listEvents((await checkJob(req.params.id)).id));
  });
  router.get("/jobs/:id/metrics", async (req, res): Promise<void> => {
    res.json(await jobs.metrics(await checkJob(req.params.id)));
  });
  router.get("/items", async (req, res): Promise<void> => {
    const filters: store.ItemFilters = {};
    for (const key of ["jobId", "taskType", "architecture", "region", "modelId", "status"] as const) if (req.query[key] !== undefined) {
      filters[key] = key === "jobId" ? validate.id(req.query[key]) : key === "taskType" ? validate.task(req.query[key]) : validate.string(req.query[key], key, 192);
    }
    if (filters.architecture && !Object.hasOwn(architectures, filters.architecture)) validate.invalid("Invalid architecture");
    if (filters.status && !["pending", "processing", "completed", "failed"].includes(filters.status)) validate.invalid("Invalid item status");
    const limit = req.query.limit === undefined ? 40 : validate.number(Number(validate.string(req.query.limit, "limit", 4)), "limit", 1, 200, true);
    const continuation = validate.optionalString(req.query.continuation, "continuation", 16_384);
    res.json(await store.listItems(filters, limit, continuation, config.auth.secret ?? config.auth.proxyKey));
  });
  router.get("/items/:jobId/:itemId/output", async (req, res): Promise<void> => {
    const item = await store.getItem(validate.id(req.params.jobId), validate.id(req.params.itemId));
    if (!item?.outputBlob) throw new HttpError(404, "Item output not found");
    const blob = await store.output(item.outputBlob);
    if (!blob.readableStreamBody) throw new HttpError(404, "Item output not found");
    const contentType = (item.outputContentType ?? blob.contentType)?.split(";")[0].trim().toLowerCase();
    res.set({
      "Content-Type": contentType && artifactTypes.has(contentType) ? contentType : "application/octet-stream",
      "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff",
    });
    if (blob.contentLength !== undefined) res.set("Content-Length", String(blob.contentLength));
    await pipeline(blob.readableStreamBody, res);
  });
  router.get("/jobs/:id/export", async (req, res): Promise<void> => { await zip((await checkJob(req.params.id)).id, res); });
  router.get("/benchmarks", async (_req, res): Promise<void> => {
    const jobs = await store.listJobs();
    res.json(jobs.filter(job => !job.internal?.removing && terminal(job.status) && job.selection && job.completedAt).map(job => ({
      jobId: job.id, name: job.name, taskType: job.taskType, architecture: job.selection!.architecture,
      region: job.selection!.region, vmSize: job.selection!.vmSize, modelId: job.modelId, items: job.counts.completed,
      costPer100: job.counts.completed ? 100 * (job.costs.spotCost + job.costs.systemPoolCost) / job.counts.completed : 0,
      avgSecondsPerItem: job.avgSecondsPerItem,
      runtimeMinutes: job.launchedAt ? (Date.parse(job.completedAt!) - Date.parse(job.launchedAt)) / 60_000 : 0,
      savingsPct: job.costs.savingsPct, completedAt: job.completedAt,
    })));
  });
  router.get("/spot/reaper", (_req, res) => { res.json(jobs.reaperStatus()); });
  return router;
}
