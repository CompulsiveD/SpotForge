from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from typing import Any

from azure.storage.blob import BlobServiceClient
from azure.storage.queue import QueueServiceClient


@dataclass(frozen=True)
class QueuePayload:
    item_id: str
    job_id: str
    index: int
    task_type: str
    payload: dict[str, Any]


@dataclass(frozen=True)
class StorageClients:
    queue_client: Any
    poison_queue_client: Any
    blob_container_client: Any


def build_storage_clients(account_name: str, queue_name: str, poison_queue_name: str, container: str, credential: Any) -> StorageClients:
    account_url = f"https://{account_name}.queue.core.windows.net"
    blob_url = f"https://{account_name}.blob.core.windows.net"
    queue_service = QueueServiceClient(account_url=account_url, credential=credential)
    blob_service = BlobServiceClient(account_url=blob_url, credential=credential)
    queue_client = queue_service.get_queue_client(queue_name)
    poison_client = queue_service.get_queue_client(poison_queue_name)
    container_client = blob_service.get_container_client(container)
    return StorageClients(queue_client=queue_client, poison_queue_client=poison_client, blob_container_client=container_client)


def decode_queue_message(message_content: str) -> QueuePayload:
    decoded = base64.b64decode(message_content)
    data = json.loads(decoded.decode("utf-8"))
    return QueuePayload(
        item_id=data["itemId"],
        job_id=data["jobId"],
        index=int(data["index"]),
        task_type=data["taskType"],
        payload=data.get("payload", {}),
    )


def encode_queue_message(data: dict[str, Any]) -> str:
    return base64.b64encode(json.dumps(data).encode("utf-8")).decode("utf-8")
