import type { Architecture, TaskType } from "../models";

export interface Sku { name: string; vcpus: number; memoryGiB: number; family: string; arch: Architecture }
const sku = (name: string, vcpus: number, memoryGiB: number, family: string, arch: Architecture): Sku =>
  ({ name: `Standard_${name}`, vcpus, memoryGiB, family: `standard${family}Family`, arch });
export const skus = [
  sku("D4s_v5", 4, 16, "DSv5", "intel"), sku("D8s_v5", 8, 32, "DSv5", "intel"), sku("F8s_v2", 8, 16, "FSv2", "intel"),
  sku("D4as_v5", 4, 16, "DASv5", "amd"), sku("D8as_v5", 8, 32, "DASv5", "amd"), sku("D4as_v6", 4, 16, "DASv6", "amd"),
  sku("D4ps_v5", 4, 16, "DPSv5", "arm64"), sku("D8ps_v5", 8, 32, "DPSv5", "arm64"), sku("D4ps_v6", 4, 16, "DPSv6", "arm64"),
  sku("NC4as_T4_v3", 4, 28, "NCASv3_T4", "gpu"), sku("NC8as_T4_v3", 8, 56, "NCASv3_T4", "gpu"),
  sku("NC24ads_A100_v4", 24, 220, "NCADSA100v4", "gpu"),
];
export const architectures = Object.fromEntries(
  (["intel", "amd", "arm64", "gpu"] as const).map(arch => [arch, skus.filter(s => s.arch === arch).map(s => s.name)]),
) as Record<Architecture, string[]>;
const models = (...curatedModels: string[]) => ({ defaultModel: curatedModels[0], curatedModels });
export const taskTypes: Record<TaskType, ReturnType<typeof models>> = {
  "image-generation": models("stabilityai/sd-turbo", "stabilityai/sdxl-turbo", "segmind/tiny-sd"),
  "text-extraction": models("Qwen/Qwen2.5-0.5B-Instruct", "HuggingFaceTB/SmolLM2-360M-Instruct"),
  "audio-transcription": models("openai/whisper-tiny", "distil-whisper/distil-small.en"),
  embeddings: models("BAAI/bge-small-en-v1.5", "sentence-transformers/all-MiniLM-L6-v2"),
};
export const secondsPerItem: Record<TaskType, Record<Architecture, number>> = {
  "image-generation": { intel: 65, amd: 60, arm64: 75, gpu: 4 },
  "text-extraction": { intel: 18, amd: 16, arm64: 21, gpu: 2 },
  "audio-transcription": { intel: 8, amd: 7, arm64: 9, gpu: 1 },
  embeddings: { intel: 2, amd: 1.8, arm64: 2.4, gpu: 0.5 },
};
