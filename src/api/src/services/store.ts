import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SqlParameter } from "@azure/cosmos";
import type { BatchJob, JobEvent, QueueMessage, WorkItem } from "../models";
import { requireAzure } from "./azure";
import { HttpError, ignoreMissing, statusOf } from "./errors";

export interface NodeObservation { name: string; vmSize: string; arch: string; priority: "Spot" | "Regular"; ready: boolean; estimated?: boolean }
export interface JobInternal {
  theme?: string;
  requested?: { region: string; vmSize: string };
  prices?: Record<string, { spot: number; payg: number }>;
  observation?: { at: string; nodes: NodeObservation[] };
  clusterDeletedAt?: string;
  removing?: boolean;
}
export type StoredJob = BatchJob & { internal?: JobInternal; _etag?: string };
export function publicJob(job: StoredJob): BatchJob {
  const { internal: _internal, _etag, ...view } = job;
  return clean(view);
}
function clean<T extends object>(document: T): T {
  return Object.fromEntries(Object.entries(document).filter(([key]) => !key.startsWith("_"))) as T;
}
const container = (name: string) => requireAzure("db").container(name);
export const snapshots = () => container("snapshots");

export async function getJob(id: string): Promise<StoredJob | undefined> {
  const response = await ignoreMissing(container("jobs").item(id, id).read<StoredJob>());
  return response?.resource;
}
export async function mustJob(id: string) {
  const job = await getJob(id);
  if (!job || job.internal?.removing) throw new HttpError(404, "Job not found");
  return job;
}
export async function createJob(job: StoredJob) {
  const { resource } = await container("jobs").items.create(job);
  if (!resource) throw new Error("No created job returned");
  return resource;
}
export async function replaceJob(job: StoredJob): Promise<StoredJob> {
  if (!job._etag) throw new Error("Job update requires an ETag");
  const { resource } = await container("jobs").item(job.id, job.id).replace(clean(job), {
    accessCondition: { type: "IfMatch", condition: job._etag },
  });
  if (!resource) throw new Error("No updated job returned");
  return resource;
}
export async function listJobs() {
  const { resources } = await container("jobs").items.query<StoredJob>("SELECT * FROM c ORDER BY c.createdAt DESC").fetchAll();
  return resources;
}
export async function jobsToReconcile() {
  const { resources } = await container("jobs").items.query<{ id: string }>(
    'SELECT c.id FROM c WHERE c.internal.removing = true OR (c.status = "draft" AND c.cancelRequested = true) OR c.status IN ("initializing", "scheduled", "provisioning", "pulling-model", "processing", "draining", "deleting")',
  ).fetchAll();
  return resources;
}
export async function jobsReservingCredentials() {
  const { resources } = await container("jobs").items.query<{ id: string }>(
    'SELECT c.id FROM c WHERE c.status IN ("provisioning", "pulling-model")',
  ).fetchAll();
  return resources.map(row => row.id);
}
export async function event(jobId: string, phase: JobEvent["phase"], message: string) {
  await container("events").items.create<JobEvent>({ id: randomUUID(), jobId, timestamp: new Date().toISOString(), phase, message });
}
export async function listEvents(jobId: string) {
  const { resources } = await container("events").items.query<JobEvent>(
    { query: "SELECT * FROM c WHERE c.jobId = @jobId ORDER BY c.timestamp", parameters: [{ name: "@jobId", value: jobId }] },
    { partitionKey: jobId },
  ).fetchAll();
  return resources.map(clean);
}
export async function getItem(jobId: string, id: string) {
  const response = await ignoreMissing(container("items").item(id, jobId).read<WorkItem>());
  return response?.resource ? clean(response.resource) : undefined;
}
export async function putInitialItem(item: WorkItem) {
  try { await container("items").items.create(item); }
  catch (error) { if (statusOf(error) !== 409) throw error; }
}
const filterKeys = ["jobId", "taskType", "architecture", "region", "modelId", "status"] as const;
export type ItemFilters = Partial<Record<typeof filterKeys[number], string>>;
const localContinuationKey = randomBytes(32);
export async function listItems(filters: ItemFilters, limit: number, continuation?: string, key: string | Buffer = localContinuationKey) {
  const parameters: SqlParameter[] = [];
  const clauses: string[] = [];
  for (const key of filterKeys) if (filters[key]) {
    parameters.push({ name: `@${key}`, value: filters[key] });
    clauses.push(`c.${key} = @${key}`);
  }
  // Keyset paging also works across partitions, where Cosmos JS cannot resume all queries.
  const filtersJson = JSON.stringify(parameters);
  const sign = (cursor: string) => createHmac("sha256", key).update(JSON.stringify(["items", filtersJson, cursor])).digest("base64url");
  if (continuation) {
    const [hash, cursor, extra] = continuation.split(".");
    if (!/^[\w-]{43}$/.test(hash) || !cursor || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cursor)
      || extra !== undefined || !timingSafeEqual(Buffer.from(hash), Buffer.from(sign(cursor)))) throw new HttpError(400, "Invalid continuation");
    clauses.push("c.id > @cursor");
    parameters.push({ name: "@cursor", value: cursor });
  }
  parameters.push({ name: "@size", value: limit + 1 });
  const result = await container("items").items.query<WorkItem>(
    { query: `SELECT TOP @size * FROM c${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY c.id`, parameters },
    { partitionKey: filters.jobId, maxItemCount: limit + 1 },
  ).fetchAll();
  const items = result.resources.slice(0, limit).map(clean);
  const last = items.at(-1)?.id;
  return { items, continuation: result.resources.length > limit && last ? `${sign(last)}.${last}` : undefined };
}
export type StoredItem = WorkItem & { _etag?: string; _ts?: number };
export async function jobItems(jobId: string) {
  const response = await container("items").items.query<StoredItem>("SELECT * FROM c ORDER BY c.index", { partitionKey: jobId }).fetchAll();
  return response.resources;
}
export async function allItems(jobId: string) {
  return (await jobItems(jobId)).map(clean);
}
export async function failStuckItem(item: StoredItem, at: string): Promise<{ item: StoredItem; changed: boolean }> {
  if (!item._etag || (item.status !== "pending" && item.status !== "processing")) return { item, changed: false };
  const target = container("items").item(item.id, item.jobId);
  const failed: WorkItem = { ...clean(item), status: "failed", error: "Item stalled after poison-queue delivery", completedAt: at };
  try {
    const { resource } = await target.replace(failed, { accessCondition: { type: "IfMatch", condition: item._etag } });
    return { item: resource ?? failed, changed: true };
  } catch (error) {
    if (statusOf(error) !== 412) throw error;
    return { item: (await target.read<StoredItem>()).resource ?? item, changed: false };
  }
}

const queue = (name: string) => requireAzure("queues").getQueueClient(name);
export async function initQueues(job: BatchJob) {
  await Promise.all([queue(job.queueName).createIfNotExists(), queue(job.poisonQueueName).createIfNotExists()]);
}
export async function enqueue(item: WorkItem, name: string) {
  const body: QueueMessage = { itemId: item.id, jobId: item.jobId, index: item.index, taskType: item.taskType, payload: item.input };
  await queue(name).sendMessage(Buffer.from(JSON.stringify(body)).toString("base64"), { messageTimeToLive: -1 });
}
export async function queueCounts(job: BatchJob) {
  const workQueue = queue(job.queueName);
  const [work, peek, poison] = await Promise.all([
    ignoreMissing(workQueue.getProperties()), ignoreMissing(workQueue.peekMessages({ numberOfMessages: 1 })),
    ignoreMissing(queue(job.poisonQueueName).getProperties()),
  ]);
  return { visible: peek?.peekedMessageItems.length ? Math.max(1, work?.approximateMessagesCount ?? 0) : 0, poison: poison?.approximateMessagesCount ?? 0 };
}
export async function deleteQueues(job: BatchJob) {
  await Promise.all([queue(job.queueName).deleteIfExists(), queue(job.poisonQueueName).deleteIfExists()]);
}
export function output(blobName: string) { return requireAzure("blobs").getBlobClient(blobName).download(); }
export async function removeJob(job: StoredJob) {
  await deleteQueues(job);
  const blobs = requireAzure("blobs");
  for await (const blob of blobs.listBlobsFlat({ prefix: `jobs/${job.id}/` })) await blobs.deleteBlob(blob.name, { deleteSnapshots: "include" });
  for (const name of ["items", "events"]) {
    const target = container(name);
    const { resources } = await target.items.query<{ id: string }>("SELECT c.id FROM c", { partitionKey: job.id }).fetchAll();
    for (const item of resources) await ignoreMissing(target.item(item.id, job.id).delete());
  }
  await ignoreMissing(container("jobs").item(job.id, job.id).delete({ accessCondition: { type: "IfMatch", condition: job._etag! } }));
}
