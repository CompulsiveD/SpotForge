import { createHash } from "node:crypto";
import type { TaskType, WorkItem } from "../models";

export function sampleItems(jobId: string, taskType: TaskType, count: number, theme?: string): WorkItem[] {
  const objects = ["microscope slide", "ultrasound phantom", "retinal model", "laboratory instrument", "prototype housing"];
  const materials = ["titanium", "clear polymer", "brushed aluminum", "matte ceramic"];
  return Array.from({ length: count }, (_, index) => {
    const digest = createHash("sha256").update(`${jobId}:${index}`).digest();
    const seed = digest.readUInt32BE(0);
    const bytes = Buffer.from(digest.subarray(0, 16));
    bytes[6] = (bytes[6] & 15) | 80;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = bytes.toString("hex");
    const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
    const object = objects[seed % objects.length];
    const material = materials[digest[5] % materials.length];
    const product = /product|design|industrial/i.test(theme ?? "");
    const dna = /dna|genom/i.test(theme ?? "") || (!theme && index % 2 === 0);
    let input: WorkItem["input"];
    switch (taskType) {
      case "image-generation":
        input = { prompt: `${product ? `Concept rendering of a ${material} ${object}` : `Synthetic research imaging illustration of a ${object}`}, specimen ${index + 1}, studio lighting`, negativePrompt: "text, watermark", steps: 1 + digest[4] % 4, width: 512, height: 512, seed };
        break;
      case "text-extraction":
        input = { text: `Synthetic clinical research abstract ${index + 1}. A simulated study enrolled ${20 + seed % 120} virtual participants and compared two ${object} workflows. The primary outcome was image readability at day ${7 + digest[4] % 24}.`, fields: ["study_size", "intervention", "primary_outcome"] };
        break;
      case "audio-transcription":
        input = { dataset: "hf-internal-testing/librispeech_asr_dummy", split: "validation", index: index % 73 };
        break;
      case "embeddings":
        input = { text: dna ? Array.from(digest, b => [0, 2, 4, 6].map(shift => "ACGT"[(b >> shift) & 3]).join("")).join("") : `Research note ${index + 1}: calibration and testing of a ${material} ${object} for reproducible imaging.`, kind: dna ? "dna" : "document" };
    }
    return { id, jobId, index, taskType, input, status: "pending", attempts: 0 };
  });
}
