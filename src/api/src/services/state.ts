import type { JobStatus, JobCosts, PlacementScore, ScheduleConfig } from "../models";
import type { StoredJob, NodeObservation } from "./store";

export const terminal = (status: JobStatus) => status === "completed" || status === "failed" || status === "cancelled";
const transitions: Record<JobStatus, readonly JobStatus[]> = {
  initializing: ["draft"], draft: ["scheduled", "provisioning", "deleting"],
  scheduled: ["provisioning", "deleting"], provisioning: ["pulling-model", "deleting"],
  "pulling-model": ["processing", "draining", "deleting"], processing: ["draining", "deleting"],
  draining: ["processing", "deleting"], deleting: ["completed", "failed", "cancelled"],
  completed: [], failed: [], cancelled: [],
};
export const canTransition = (from: JobStatus, to: JobStatus) => transitions[from].includes(to);
export const isDone = (job: StoredJob) => job.counts.completed + job.counts.failed === job.counts.total;
export const expiryError = "max TTL expired";
export function terminalOutcome(job: StoredJob) {
  if (job.cancelRequested) return "cancelled";
  if (job.error || job.counts.completed === 0) return "failed";
  return "completed";
}
const scoreRank = new Map<PlacementScore, number>([["High", 3], ["Medium", 2], ["Low", 1]]);
export function meetsWindow(schedule: ScheduleConfig, price: number | null, score: PlacementScore, now = Date.now()) {
  if (schedule.deadline && now >= Date.parse(schedule.deadline)) return true;
  return (schedule.targetMaxPricePerHour === undefined || (price !== null && price <= schedule.targetMaxPricePerHour))
    && (schedule.minPlacementScore === undefined || (scoreRank.get(score) ?? 0) >= scoreRank.get(schedule.minPlacementScore)!);
}
export function accrue(job: StoredJob, now: string): JobCosts {
  const last = job.internal?.observation;
  if (!last) return job.costs;
  const end = Date.parse(job.internal?.clusterDeletedAt ?? now);
  const hours = Math.max(0, end - Date.parse(last.at)) / 3_600_000;
  const costs = { ...job.costs };
  for (const node of last.nodes) {
    if (node.priority === "Spot") {
      const prices = job.internal?.prices?.[node.vmSize];
      costs.spotCost += hours * (prices?.spot ?? job.selection?.spotPricePerHour ?? 0);
      costs.paygEquivalentCost += hours * (prices?.payg ?? job.selection?.paygPricePerHour ?? 0);
      costs.nodeHours += hours;
    } else {
      const price = job.systemPool?.pricePerHour ?? 0;
      costs.systemPoolCost += hours * price;
      costs.paygEquivalentCost += hours * price;
    }
  }
  costs.savingsPct = costs.paygEquivalentCost ? 100 * (1 - (costs.spotCost + costs.systemPoolCost) / costs.paygEquivalentCost) : 0;
  return costs;
}
export function spotEvictions(old: NodeObservation[], current: NodeObservation[]) {
  const names = new Set(current.map(node => node.name));
  return old.filter(node => node.priority === "Spot" && !node.estimated && !names.has(node.name));
}
