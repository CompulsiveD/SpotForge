from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any


DEFAULT_MODELS: dict[str, str] = {
    "image-generation": "stabilityai/sd-turbo",
    "text-extraction": "Qwen/Qwen2.5-0.5B-Instruct",
    "audio-transcription": "openai/whisper-tiny",
    "embeddings": "BAAI/bge-small-en-v1.5",
}


def _required(name: str) -> str:
    value = os.getenv(name)
    if not value:
        raise ValueError(f"Missing required environment variable: {name}")
    return value


@dataclass(frozen=True)
class WorkerConfig:
    job_id: str
    task_type: str
    model_id: str
    storage_account_name: str
    queue_name: str
    poison_queue_name: str
    artifacts_container: str
    cosmos_endpoint: str
    cosmos_database: str
    azure_client_id: str | None
    region: str
    architecture: str
    node_name: str
    pod_name: str
    hf_token: str | None
    spot_prices: dict[str, float]
    visibility_timeout_seconds: int
    max_attempts: int
    idle_exit_seconds: int
    poll_interval_seconds: float

    @classmethod
    def from_env(cls) -> "WorkerConfig":
        task_type = _required("TASK_TYPE")
        model_id = os.getenv("MODEL_ID") or DEFAULT_MODELS.get(task_type, "")
        if not model_id:
            raise ValueError(f"No model id provided for unsupported task type: {task_type}")
        return cls(
            job_id=_required("JOB_ID"),
            task_type=task_type,
            model_id=model_id,
            storage_account_name=_required("STORAGE_ACCOUNT_NAME"),
            queue_name=_required("QUEUE_NAME"),
            poison_queue_name=_required("POISON_QUEUE_NAME"),
            artifacts_container=os.getenv("ARTIFACTS_CONTAINER", "artifacts"),
            cosmos_endpoint=_required("COSMOS_ENDPOINT"),
            cosmos_database=os.getenv("COSMOS_DATABASE", "spotforge"),
            azure_client_id=os.getenv("AZURE_CLIENT_ID"),
            region=os.getenv("REGION", "unknown"),
            architecture=os.getenv("ARCHITECTURE", "unknown"),
            node_name=os.getenv("NODE_NAME", "unknown"),
            pod_name=os.getenv("POD_NAME", "unknown"),
            hf_token=os.getenv("HF_TOKEN"),
            spot_prices=_parse_spot_prices(os.getenv("SPOT_PRICES_JSON", "{}")),
            visibility_timeout_seconds=int(os.getenv("VISIBILITY_TIMEOUT_SECONDS", "300")),
            max_attempts=int(os.getenv("MAX_ATTEMPTS", "5")),
            idle_exit_seconds=int(os.getenv("IDLE_EXIT_SECONDS", "0")),
            poll_interval_seconds=float(os.getenv("POLL_INTERVAL_SECONDS", "2")),
        )


def _parse_spot_prices(raw: str) -> dict[str, float]:
    try:
        data: dict[str, Any] = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    parsed: dict[str, float] = {}
    for k, v in data.items():
        try:
            parsed[str(k)] = float(v)
        except (TypeError, ValueError):
            continue
    return parsed
