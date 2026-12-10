import { afterEach, expect, it, vi } from "vitest";
import { validateModel } from "./validation";

afterEach(() => vi.unstubAllGlobals());
const model = "test/model";

it.each([
  { pipeline_tag: "text2text-generation" },
  { pipeline_tag: "text-generation", config: { is_encoder_decoder: true } },
  { pipeline_tag: "text-generation", config: { architectures: ["T5ForConditionalGeneration"] } },
  { pipeline_tag: "text-generation", architectures: ["BartForConditionalGeneration"] },
])("rejects incompatible text extraction metadata %j", async metadata => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(metadata)));
  await expect(validateModel(model, "text-extraction")).rejects.toMatchObject({ status: 400 });
});

it.each([
  { pipeline_tag: "text-generation", config: { is_encoder_decoder: false, architectures: ["Qwen2ForCausalLM"] } },
  { pipeline_tag: "text-generation" },
])("accepts causal text generation metadata without requiring a second lookup", async metadata => {
  const fetch = vi.fn().mockResolvedValue(Response.json(metadata));
  vi.stubGlobal("fetch", fetch);
  await expect(validateModel(model, "text-extraction")).resolves.toBe(model);
  expect(fetch).toHaveBeenCalledTimes(1);
});
