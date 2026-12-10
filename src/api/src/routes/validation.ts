import type { ComputeConfig, TaskType } from "../models";
import { architectures, taskTypes } from "../services/catalog";
import { HttpError } from "../services/errors";

export function invalid(message: string): never { throw new HttpError(400, message); }
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("Expected a JSON object");
  return value as Record<string, unknown>;
}
export function string(value: unknown, field: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max) return invalid(`Invalid ${field}`);
  return value.trim();
}
export const optionalString = (value: unknown, field: string, max: number) => value === undefined ? undefined : string(value, field, max);
export function number(value: unknown, field: string, min: number, max: number, integer = false) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) return invalid(`Invalid ${field}`);
  return value;
}
export function bool(value: unknown, field: string) {
  if (typeof value !== "boolean") return invalid(`Invalid ${field}`);
  return value;
}
export const itemCount = (value: unknown) => number(value, "itemCount", 10, 200, true);
export function task(value: unknown): TaskType {
  if (typeof value !== "string" || !Object.hasOwn(taskTypes, value)) return invalid("Invalid taskType");
  return value as TaskType;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function id(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) return invalid("Invalid UUID");
  return value.toLowerCase();
}
function array(value: unknown, name: string, allowed: string[]) {
  if (!Array.isArray(value) || !value.length || value.length > allowed.length || value.some(entry => !allowed.includes(entry))) return invalid(`Invalid ${name}`);
  return [...new Set(value as string[])];
}
export function computeConfig(input: unknown): ComputeConfig {
  const value = object(input);
  if (value.mode !== "basic" && value.mode !== "advanced") return invalid("Invalid compute mode");
  if (typeof value.architecture !== "string" || !Object.hasOwn(architectures, value.architecture)) return invalid("Invalid architecture");
  const architecture = value.architecture as ComputeConfig["architecture"];
  const schedule = object(value.schedule);
  if (schedule.type !== "immediate" && schedule.type !== "spot-window") return invalid("Invalid schedule type");
  const minPlacementScore = schedule.minPlacementScore;
  if (minPlacementScore !== undefined && minPlacementScore !== "High" && minPlacementScore !== "Medium" && minPlacementScore !== "Low") return invalid("Invalid minPlacementScore");
  const deadline = optionalString(schedule.deadline, "deadline", 64);
  if (deadline && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(deadline) || !Number.isFinite(Date.parse(deadline)))) return invalid("Invalid deadline");
  const price = value.maxSpotPricePerHour;
  return {
    mode: value.mode, architecture, priority: number(value.priority, "priority", 0, 100),
    vmSkus: value.vmSkus === undefined ? undefined : array(value.vmSkus, "vmSkus", architectures[architecture]),
    maxSpotPricePerHour: price === undefined || price === -1 ? price : number(price, "maxSpotPricePerHour", 0, Number.MAX_VALUE),
    nodeCount: value.nodeCount === undefined ? undefined : number(value.nodeCount, "nodeCount", 1, 10, true),
    zones: value.zones === undefined || Array.isArray(value.zones) && value.zones.length === 0 ? undefined : array(value.zones, "zones", ["1", "2", "3"]),
    napEnabled: value.napEnabled === undefined ? undefined : bool(value.napEnabled, "napEnabled"),
    schedule: { type: schedule.type, minPlacementScore, deadline, targetMaxPricePerHour: schedule.targetMaxPricePerHour === undefined ? undefined : number(schedule.targetMaxPricePerHour, "targetMaxPricePerHour", 0, Number.MAX_VALUE) },
  };
}
const pipelines: Record<TaskType, string[]> = {
  "image-generation": ["text-to-image"],
  "text-extraction": ["text-generation"],
  "audio-transcription": ["automatic-speech-recognition"],
  embeddings: ["feature-extraction", "sentence-similarity"],
};
export async function validateModel(model: unknown, taskType: TaskType, token?: string) {
  const modelId = string(model, "modelId", 192);
  if (!/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(modelId) || [".", ".."].includes(modelId.split("/")[1])) return invalid("Invalid Hugging Face model ID");
  if (taskTypes[taskType].curatedModels.includes(modelId)) return modelId;
  let response: Response;
  try {
    response = await fetch(`https://huggingface.co/api/models/${modelId}`, {
      ...(token && { headers: { Authorization: `Bearer ${token}` } }), signal: AbortSignal.timeout(5_000), redirect: "manual",
    });
  } catch { return modelId; }
  if (response.status === 404) return invalid("Hugging Face model not found");
  if (response.ok) {
    const data = await response.json().catch(() => undefined) as {
      pipeline_tag?: string; architectures?: unknown; config?: { is_encoder_decoder?: boolean; architectures?: unknown };
    } | undefined;
    if (data && !pipelines[taskType].includes(data.pipeline_tag ?? "")) return invalid("Model pipeline does not match task type");
    if (taskType === "text-extraction" && (data?.config?.is_encoder_decoder === true ||
      [data?.config?.architectures, data?.architectures].some(values => Array.isArray(values) &&
        values.some(value => typeof value === "string" && value.endsWith("ForConditionalGeneration"))))) {
      return invalid("Text extraction requires a causal language model");
    }
  }
  return modelId;
}
