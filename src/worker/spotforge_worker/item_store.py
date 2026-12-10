from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from azure.core import MatchConditions
from azure.cosmos import CosmosClient
from azure.cosmos.exceptions import CosmosHttpResponseError


TERMINAL_STATUSES = {"completed", "failed"}


@dataclass(frozen=True)
class ItemDocument:
    data: dict[str, Any]
    etag: str


class ItemStore:
    def __init__(self, endpoint: str, database_name: str, credential: Any):
        client = CosmosClient(url=endpoint, credential=credential)
        database = client.get_database_client(database_name)
        self._container = database.get_container_client("items")

    def get(self, job_id: str, item_id: str) -> ItemDocument:
        doc = self._container.read_item(item=item_id, partition_key=job_id)
        return ItemDocument(data=doc, etag=doc["_etag"])

    def replace_if_match(self, job_id: str, item_id: str, body: dict[str, Any], etag: str) -> None:
        self._container.replace_item(
            item=item_id,
            body=body,
            etag=etag,
            match_condition=MatchConditions.IfNotModified,
            partition_key=job_id,
        )

    @staticmethod
    def is_precondition_failed(exc: Exception) -> bool:
        return isinstance(exc, CosmosHttpResponseError) and getattr(exc, "status_code", None) == 412

    @staticmethod
    def is_terminal(doc: dict[str, Any]) -> bool:
        return str(doc.get("status", "")).lower() in TERMINAL_STATUSES
