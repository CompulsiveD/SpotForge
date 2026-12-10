from __future__ import annotations

import io
import json
import logging
import os
import re
import threading
from dataclasses import dataclass
from typing import Any, Protocol

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf
from PIL import Image

LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class PipelineResult:
    content: bytes
    content_type: str
    extension: str
    output_preview: str | None = None


class TaskPipeline(Protocol):
    def run(self, payload: dict[str, Any]) -> PipelineResult: ...


class PipelineRegistry:
    def __init__(self, hf_token: str | None):
        self._hf_token = hf_token
        self._pipelines: dict[tuple[str, str], TaskPipeline] = {}
        self._lock = threading.Lock()

    def get(self, task_type: str, model_id: str) -> TaskPipeline:
        key = (task_type, model_id)
        with self._lock:
            if key in self._pipelines:
                return self._pipelines[key]
            LOGGER.info("Pulling Model", extra={"taskType": task_type, "modelId": model_id})
            pipeline = _build_pipeline(task_type, model_id, self._hf_token)
            self._pipelines[key] = pipeline
            return pipeline


def _build_pipeline(task_type: str, model_id: str, hf_token: str | None) -> TaskPipeline:
    if task_type == "image-generation":
        return ImageGenerationPipeline(model_id=model_id, hf_token=hf_token)
    if task_type == "text-extraction":
        return TextExtractionPipeline(model_id=model_id, hf_token=hf_token)
    if task_type == "audio-transcription":
        return AudioTranscriptionPipeline(model_id=model_id, hf_token=hf_token)
    if task_type == "embeddings":
        return EmbeddingsPipeline(model_id=model_id, hf_token=hf_token)
    raise ValueError(f"Unsupported task type: {task_type}")


class ImageGenerationPipeline:
    def __init__(self, model_id: str, hf_token: str | None):
        import torch
        from diffusers import AutoPipelineForText2Image

        self._torch = torch
        self._device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.float16 if self._device == "cuda" else torch.float32
        self._pipe = AutoPipelineForText2Image.from_pretrained(
            model_id,
            torch_dtype=dtype,
            use_safetensors=True,
            token=hf_token,
            trust_remote_code=False,
        )
        self._pipe = self._pipe.to(self._device)

    def run(self, payload: dict[str, Any]) -> PipelineResult:
        prompt = str(payload["prompt"])
        negative_prompt = payload.get("negativePrompt")
        seed = int(payload.get("seed", 0))
        width = int(payload.get("width", 512))
        height = int(payload.get("height", 512))
        steps = max(1, min(4, int(payload.get("steps", 1))))
        generator = self._torch.Generator(device=self._device).manual_seed(seed)
        image = self._pipe(
            prompt=prompt,
            negative_prompt=negative_prompt,
            width=width,
            height=height,
            guidance_scale=0.0,
            num_inference_steps=steps,
            generator=generator,
        ).images[0]
        buf = io.BytesIO()
        image.save(buf, format="PNG")
        return PipelineResult(content=buf.getvalue(), content_type="image/png", extension="png")


class TextExtractionPipeline:
    def __init__(self, model_id: str, hf_token: str | None):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self._torch = torch
        self._device = "cuda" if torch.cuda.is_available() else "cpu"
        self._tokenizer = AutoTokenizer.from_pretrained(model_id, token=hf_token, trust_remote_code=False)
        dtype = torch.float16 if self._device == "cuda" else torch.float32
        self._model = AutoModelForCausalLM.from_pretrained(
            model_id,
            token=hf_token,
            trust_remote_code=False,
            use_safetensors=True,
            torch_dtype=dtype,
        ).to(self._device)

    def run(self, payload: dict[str, Any]) -> PipelineResult:
        text = str(payload["text"])
        fields = [str(x) for x in payload.get("fields", [])]
        system = "Extract only requested fields. Reply with strict JSON object mapping field names to extracted values."
        user = f"Fields: {fields}\nText:\n{text}"
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        prompt = self._tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        model_inputs = self._tokenizer(prompt, return_tensors="pt").to(self._device)
        outputs = self._model.generate(
            **model_inputs,
            do_sample=False,
            max_new_tokens=256,
        )
        response_ids = outputs[0][model_inputs["input_ids"].shape[1] :]
        generated = self._tokenizer.decode(response_ids, skip_special_tokens=True)
        parsed = _parse_json_or_fallback(generated, fields)
        body = {"fields": parsed, "raw": generated}
        encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
        preview = generated[:180]
        return PipelineResult(content=encoded, content_type="application/json", extension="json", output_preview=preview)


def _parse_json_or_fallback(text: str, fields: list[str]) -> dict[str, Any]:
    matches = re.findall(r"\{.*\}", text, flags=re.DOTALL)
    for candidate in reversed(matches):
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return {field: obj.get(field) for field in fields}
        except json.JSONDecodeError:
            continue
    return {field: None for field in fields}


class AudioTranscriptionPipeline:
    def __init__(self, model_id: str, hf_token: str | None):
        from huggingface_hub import HfApi, hf_hub_download
        from transformers import pipeline

        self._api = HfApi(token=hf_token) if hf_token else HfApi()
        self._download = hf_hub_download
        self._token = hf_token
        self._cache_dir = os.getenv("HF_HOME")
        self._asr = pipeline(
            task="automatic-speech-recognition",
            model=model_id,
            token=hf_token,
            trust_remote_code=False,
        )
        self._sample_cache: dict[tuple[str, str, int], tuple[np.ndarray, int, str | None]] = {}
        self._table_cache: dict[tuple[str, str], Any] = {}

    def run(self, payload: dict[str, Any]) -> PipelineResult:
        dataset = str(payload.get("dataset", "hf-internal-testing/librispeech_asr_dummy"))
        split = str(payload.get("split", "validation"))
        index = int(payload["index"])
        audio, sample_rate, reference = self._load_sample(dataset=dataset, split=split, index=index)
        output = self._asr({"array": audio, "sampling_rate": sample_rate})
        body = {"text": output.get("text", ""), "reference": reference}
        encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
        return PipelineResult(
            content=encoded,
            content_type="application/json",
            extension="json",
            output_preview=body["text"][:180],
        )

    def _load_sample(self, dataset: str, split: str, index: int) -> tuple[np.ndarray, int, str | None]:
        cache_key = (dataset, split, index)
        if cache_key in self._sample_cache:
            return self._sample_cache[cache_key]
        table_key = (dataset, split)
        table = self._table_cache.get(table_key)
        if table is None:
            files = self._api.list_repo_files(repo_id=dataset, repo_type="dataset")
            parquet_paths = [p for p in files if p.endswith(".parquet")]
            parquet_paths.sort()
            split_hint = f"{split}-"
            matched = [
                p
                for p in parquet_paths
                if split_hint in p or f"/{split}/" in p or p.startswith(f"{split}.") or p.startswith(f"{split}_")
            ]
            parquet_path = (matched or parquet_paths)[0] if parquet_paths else ""
            if not parquet_path:
                raise ValueError(f"No parquet files found for split {split} in dataset {dataset}")
            local_path = self._download(
                repo_id=dataset,
                repo_type="dataset",
                filename=parquet_path,
                token=self._token,
                cache_dir=self._cache_dir,
            )
            table = pq.read_table(local_path)
            self._table_cache[table_key] = table
        if index < 0 or index >= table.num_rows:
            raise IndexError(f"Index out of range: {index}")
        row = table.slice(index, 1).to_pylist()[0]
        audio_col = row.get("audio")
        reference = row.get("text")
        if isinstance(audio_col, dict) and "bytes" in audio_col and audio_col["bytes"] is not None:
            with io.BytesIO(audio_col["bytes"]) as stream:
                audio, sample_rate = sf.read(stream, dtype="float32")
        elif isinstance(audio_col, dict) and audio_col.get("path"):
            path = audio_col["path"]
            local_audio = self._download(repo_id=dataset, repo_type="dataset", filename=path, token=self._token, cache_dir=self._cache_dir)
            audio, sample_rate = sf.read(local_audio, dtype="float32")
        else:
            raise ValueError("Unsupported audio column format in dataset row")
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        if int(sample_rate) != 16000:
            audio = _resample_linear(audio.astype(np.float32), int(sample_rate), 16000)
            sample_rate = 16000
        result = (audio.astype(np.float32), int(sample_rate), reference)
        self._sample_cache[cache_key] = result
        return result


class EmbeddingsPipeline:
    def __init__(self, model_id: str, hf_token: str | None):
        import torch
        from transformers import AutoModel, AutoTokenizer

        self._torch = torch
        self._device = "cuda" if torch.cuda.is_available() else "cpu"
        self._tokenizer = AutoTokenizer.from_pretrained(model_id, token=hf_token, trust_remote_code=False)
        self._model = AutoModel.from_pretrained(
            model_id,
            token=hf_token,
            trust_remote_code=False,
            use_safetensors=True,
        ).to(self._device)

    def run(self, payload: dict[str, Any]) -> PipelineResult:
        text = str(payload["text"])
        kind = str(payload.get("kind", "document"))
        if kind == "dna":
            text = _to_kmers(text, k=6)
        encoded = self._tokenizer(text, return_tensors="pt", truncation=True, max_length=512).to(self._device)
        with self._torch.no_grad():
            outputs = self._model(**encoded)
            vector = outputs.last_hidden_state[:, 0, :][0].detach().cpu().numpy()
        norm = float(np.linalg.norm(vector))
        if norm > 0:
            vector = vector / norm
        body = {"dimensions": int(vector.shape[0]), "vector": vector.tolist(), "norm": float(np.linalg.norm(vector))}
        data = json.dumps(body).encode("utf-8")
        return PipelineResult(content=data, content_type="application/json", extension="json")


def _to_kmers(sequence: str, k: int) -> str:
    seq = "".join(ch for ch in sequence.upper() if ch in {"A", "C", "G", "T", "N"})
    if len(seq) <= k:
        return seq
    return " ".join(seq[i : i + k] for i in range(len(seq) - k + 1))


def _resample_linear(audio: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    if src_rate == dst_rate:
        return audio
    if audio.size == 0:
        return audio
    duration = audio.shape[0] / float(src_rate)
    target_len = max(1, int(round(duration * dst_rate)))
    src_positions = np.linspace(0.0, duration, num=audio.shape[0], endpoint=False)
    dst_positions = np.linspace(0.0, duration, num=target_len, endpoint=False)
    return np.interp(dst_positions, src_positions, audio).astype(np.float32)
