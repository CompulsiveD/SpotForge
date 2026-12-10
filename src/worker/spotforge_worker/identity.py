from __future__ import annotations

import logging
import os
import time
from urllib.parse import urlparse
from typing import Protocol

from azure.identity import DefaultAzureCredential, WorkloadIdentityCredential

LOGGER = logging.getLogger(__name__)


class TokenCredential(Protocol):
    def get_token(self, *scopes: str): ...


def build_credential(client_id: str | None) -> TokenCredential:
    if os.getenv("AZURE_FEDERATED_TOKEN_FILE"):
        tenant_id = os.getenv("AZURE_TENANT_ID")
        if not tenant_id:
            raise ValueError("AZURE_TENANT_ID is required when AZURE_FEDERATED_TOKEN_FILE is set")
        if not client_id:
            raise ValueError("AZURE_CLIENT_ID is required when AZURE_FEDERATED_TOKEN_FILE is set")
        return WorkloadIdentityCredential(client_id=client_id, tenant_id=tenant_id)
    return DefaultAzureCredential(managed_identity_client_id=client_id)


def ensure_first_token_exchange(
    credential: TokenCredential,
    scopes: list[str] | tuple[str, ...],
    attempts: int = 6,
    base_delay_seconds: float = 2.0,
) -> None:
    last_error: Exception | None = None
    for idx in range(attempts):
        try:
            for scope in scopes:
                credential.get_token(scope)
            return
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            if idx == attempts - 1:
                break
            delay = min(base_delay_seconds * (2**idx), 30.0)
            LOGGER.warning(
                "Initial token exchange failed; retrying",
                extra={"attempt": idx + 1, "sleepSeconds": delay, "error": str(exc)},
            )
            time.sleep(delay)
    if last_error:
        raise last_error


def cosmos_scope(endpoint: str) -> str:
    parsed = urlparse(endpoint)
    if not parsed.scheme or not parsed.netloc:
        raise ValueError(f"Invalid cosmos endpoint: {endpoint}")
    return f"{parsed.scheme}://{parsed.netloc}/.default"
