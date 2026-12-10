from __future__ import annotations

import base64
import binascii
import json
import logging
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Protocol

from azure.core.exceptions import HttpResponseError, ResourceNotFoundError, ServiceRequestError, ServiceResponseError

from .config import WorkerConfig
from .imds import InstanceMetadata
from .storage import QueuePayload, decode_queue_message

LOGGER = logging.getLogger(__name__)

TERMINAL_STATUSES = {"completed", "failed"}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class ItemStoreLike(Protocol):
    def get(self, job_id: str, item_id: str): ...
    def replace_if_match(self, job_id: str, item_id: str, body: dict[str, Any], etag: str) -> None: ...
    def is_precondition_failed(self, exc: Exception) -> bool: ...
    def is_terminal(self, doc: dict[str, Any]) -> bool: ...


class QueueMessageLike(Protocol):
    content: str
    id: str
    pop_receipt: str
    dequeue_count: int


class QueueClientLike(Protocol):
    def delete_message(self, message: QueueMessageLike | str, pop_receipt: str | None = None): ...
    def update_message(self, message: str, pop_receipt: str, visibility_timeout: int): ...
    def send_message(self, content: str): ...
    def receive_messages(self, *, max_messages: int, visibility_timeout: int): ...


class BlobContainerLike(Protocol):
    def upload_blob(self, name: str, data: bytes, overwrite: bool, content_type: str): ...
    def delete_blob(self, blob: str): ...


class PipelineRegistryLike(Protocol):
    def get(self, task_type: str, model_id: str): ...


@dataclass(frozen=True)
class StorageBundle:
    queue_client: QueueClientLike
    poison_queue_client: QueueClientLike
    blob_container_client: BlobContainerLike


@dataclass(frozen=True)
class ItemRead:
    data: dict[str, Any]
    etag: str


@dataclass(frozen=True)
class DecodedMessage:
    payload: QueuePayload
    item: ItemRead | None
    item_read_state: str = "ok"


class PermanentProcessingError(Exception):
    def __init__(self, message: str, decoded: DecodedMessage | None = None):
        super().__init__(message)
        self.decoded = decoded


class TransientProcessingError(Exception):
    def __init__(self, message: str, decoded: DecodedMessage | None = None):
        super().__init__(message)
        self.decoded = decoded


class WorkerProcessor:
    def __init__(
        self,
        config: WorkerConfig,
        item_store: ItemStoreLike,
        storage: StorageBundle,
        pipeline_registry: PipelineRegistryLike,
        metadata: InstanceMetadata,
        preempting_event: threading.Event | None = None,
    ):
        self._cfg = config
        self._store = item_store
        self._storage = storage
        self._registry = pipeline_registry
        self._metadata = metadata
        self._shutdown = threading.Event()
        self._preempting = threading.Event()
        self._external_preempting = preempting_event

    def request_shutdown(self) -> None:
        self._shutdown.set()

    def set_preempting(self) -> None:
        self._preempting.set()

    @property
    def should_stop_receiving(self) -> bool:
        external = self._external_preempting.is_set() if self._external_preempting else False
        return self._shutdown.is_set() or self._preempting.is_set() or external

    def run_loop(self) -> None:
        idle_start = time.monotonic()
        idle_backoff = max(self._cfg.poll_interval_seconds, 0.1)
        while True:
            if self.should_stop_receiving:
                LOGGER.info("Stopping receives", extra={"reason": "shutdown_or_preempt"})
                return

            message = next(
                iter(
                    self._storage.queue_client.receive_messages(
                        max_messages=1,
                        visibility_timeout=self._cfg.visibility_timeout_seconds,
                    )
                ),
                None,
            )
            if message is None:
                if self._cfg.idle_exit_seconds > 0 and (time.monotonic() - idle_start) >= self._cfg.idle_exit_seconds:
                    LOGGER.info("Idle exit reached", extra={"idleSeconds": self._cfg.idle_exit_seconds})
                    return
                sleep_for = min(self._cfg.poll_interval_seconds * 4, idle_backoff)
                time.sleep(max(sleep_for, 0.05))
                idle_backoff = min(idle_backoff * 1.5, max(self._cfg.poll_interval_seconds * 4, 0.5))
                continue

            idle_start = time.monotonic()
            idle_backoff = max(self._cfg.poll_interval_seconds, 0.1)
            self._process_message_safe(message)

    def _process_message_safe(self, message: QueueMessageLike) -> None:
        decoded_best_effort = self._try_decode_for_error_path(message.content)
        if int(message.dequeue_count) > self._cfg.max_attempts:
            try:
                self._handle_exceeded_attempts(message, decoded_best_effort)
            except TransientProcessingError as exc:
                LOGGER.warning("Transient poison handling failure; leaving message for retry", extra={"error": str(exc), "messageId": message.id})
            return

        try:
            self.process_message(message)
        except PermanentProcessingError as exc:
            LOGGER.error("Permanent message failure", extra={"error": str(exc), "messageId": message.id})
            self._storage.poison_queue_client.send_message(message.content)
            decoded = exc.decoded or decoded_best_effort
            if decoded and decoded.item:
                self._mark_failed(decoded=decoded, message=message, error=str(exc), pop_receipt=message.pop_receipt)
            self._delete_message(message.id, message.pop_receipt)
        except TransientProcessingError as exc:
            LOGGER.warning("Transient message failure; leaving message for retry", extra={"error": str(exc), "messageId": message.id})
            return
        except Exception as exc:  # noqa: BLE001
            if _is_transient_exception(exc):
                LOGGER.warning("Transient worker error; leaving message for retry", extra={"error": str(exc), "messageId": message.id})
                return
            LOGGER.error("Unhandled worker error; treating as transient", extra={"error": str(exc), "messageId": message.id})
            return

    def process_message(self, message: QueueMessageLike) -> None:
        decoded_payload = _decode_or_raise(message.content)
        validate_payload(decoded_payload.task_type, decoded_payload.payload)
        item = self._read_item_or_raise(decoded_payload)
        decoded = DecodedMessage(payload=decoded_payload, item=item)

        if self._store.is_terminal(item.data):
            LOGGER.info("Skipping terminal item duplicate", extra={"jobId": decoded_payload.job_id, "itemId": decoded_payload.item_id})
            self._delete_message(message.id, message.pop_receipt)
            return

        processing_doc = dict(item.data)
        processing_doc["status"] = "processing"
        processing_doc["attempts"] = max(int(message.dequeue_count), int(item.data.get("attempts", 0)))
        processing_doc["startedAt"] = utc_now_iso()
        processing_doc["modelId"] = self._cfg.model_id
        try:
            self._store.replace_if_match(decoded_payload.job_id, decoded_payload.item_id, processing_doc, item.etag)
        except Exception as exc:  # noqa: BLE001
            if self._store.is_precondition_failed(exc):
                latest = self._store.get(decoded_payload.job_id, decoded_payload.item_id)
                if self._store.is_terminal(latest.data):
                    self._delete_message(message.id, message.pop_receipt)
                    return
                raise TransientProcessingError("Item changed during processing state transition", decoded=decoded) from exc
            if _is_transient_exception(exc):
                raise TransientProcessingError("Transient failure writing processing state", decoded=decoded) from exc
            raise

        receipt_ref = _PopReceiptRef(message.pop_receipt)
        stop_renewal = threading.Event()
        renewer = threading.Thread(
            target=self._renew_visibility,
            args=(message.id, receipt_ref, stop_renewal),
            name=f"renew-{decoded_payload.item_id}",
            daemon=True,
        )
        renewer.start()
        inference_ms = 0
        result = None
        inference_error: Exception | None = None
        blob_name: str | None = None
        try:
            started_perf = time.perf_counter()
            pipeline = self._registry.get(decoded_payload.task_type, self._cfg.model_id)
            result = pipeline.run(decoded_payload.payload)
            inference_ms = int((time.perf_counter() - started_perf) * 1000)
        except Exception as exc:  # noqa: BLE001
            inference_error = exc
        try:
            if inference_error is not None:
                if int(message.dequeue_count) >= self._cfg.max_attempts:
                    self._storage.poison_queue_client.send_message(message.content)
                    self._mark_failed(decoded=decoded, message=message, error=str(inference_error), pop_receipt=receipt_ref.get())
                    self._delete_message(message.id, receipt_ref.get())
                else:
                    raise TransientProcessingError("Inference failure; message left for retry", decoded=decoded) from inference_error
                return

            assert result is not None
            latest_pre_upload = self._store.get(decoded_payload.job_id, decoded_payload.item_id)
            if self._store.is_terminal(latest_pre_upload.data):
                self._delete_message(message.id, receipt_ref.get())
                return

            attempt_id = uuid.uuid4().hex[:8]
            blob_name = f"jobs/{decoded_payload.job_id}/{decoded_payload.item_id}-{attempt_id}.{result.extension}"
            try:
                # SIGTERM/preempt only stops new receives; in-flight uploads continue for idempotent completion.
                self._storage.blob_container_client.upload_blob(
                    name=blob_name,
                    data=result.content,
                    overwrite=True,
                    content_type=result.content_type,
                )
            except Exception as exc:  # noqa: BLE001
                raise TransientProcessingError("Blob upload failed", decoded=decoded) from exc

            latest_read = self._store.get(decoded_payload.job_id, decoded_payload.item_id)
            if self._store.is_terminal(latest_read.data):
                self._best_effort_delete_blob(blob_name)
                self._delete_message(message.id, receipt_ref.get())
                return

            completed_doc = dict(latest_read.data)
            completed_doc["status"] = "completed"
            completed_doc["completedAt"] = utc_now_iso()
            completed_doc["attempts"] = max(int(message.dequeue_count), int(completed_doc.get("attempts", 0)))
            completed_doc["modelId"] = self._cfg.model_id
            completed_doc["inferenceMs"] = inference_ms
            completed_doc["outputBlob"] = blob_name
            completed_doc["outputContentType"] = result.content_type
            completed_doc["outputPreview"] = result.output_preview
            completed_doc["nodeName"] = self._cfg.node_name
            completed_doc["podName"] = self._cfg.pod_name
            completed_doc["vmSize"] = self._metadata.vm_size
            completed_doc["architecture"] = self._cfg.architecture
            completed_doc["region"] = self._metadata.location or self._cfg.region
            completed_doc["priority"] = self._metadata.priority
            completed_doc["spotPricePerHour"] = self._cfg.spot_prices.get(self._metadata.vm_size)
            try:
                self._store.replace_if_match(decoded_payload.job_id, decoded_payload.item_id, completed_doc, latest_read.etag)
            except Exception as exc:  # noqa: BLE001
                if self._store.is_precondition_failed(exc):
                    current = self._store.get(decoded_payload.job_id, decoded_payload.item_id)
                    if self._store.is_terminal(current.data):
                        self._best_effort_delete_blob(blob_name)
                        self._delete_message(message.id, receipt_ref.get())
                        return
                    raise TransientProcessingError("Completion write conflict on non-terminal doc", decoded=decoded) from exc
                if _is_transient_exception(exc):
                    raise TransientProcessingError("Transient completion write failure", decoded=decoded) from exc
                raise
            self._delete_message(message.id, receipt_ref.get())
        finally:
            stop_renewal.set()
            renewer.join()

    def _delete_message(self, message_id: str, pop_receipt: str) -> None:
        try:
            self._storage.queue_client.delete_message(message_id, pop_receipt)
        except Exception as exc:  # noqa: BLE001
            if _is_not_found(exc):
                return
            raise

    def _handle_exceeded_attempts(self, message: QueueMessageLike, decoded: DecodedMessage | None) -> None:
        if decoded is None:
            self._storage.poison_queue_client.send_message(message.content)
            self._delete_message(message.id, message.pop_receipt)
            return

        if decoded.item is None:
            if decoded.item_read_state == "transient":
                raise TransientProcessingError("Transient item read during poison check", decoded=decoded)
            self._storage.poison_queue_client.send_message(message.content)
            self._delete_message(message.id, message.pop_receipt)
            return

        if self._store.is_terminal(decoded.item.data):
            self._delete_message(message.id, message.pop_receipt)
            return

        if not self._store.is_terminal(decoded.item.data):
            failed_doc = dict(decoded.item.data)
            failed_doc["status"] = "failed"
            failed_doc["attempts"] = max(int(message.dequeue_count), int(decoded.item.data.get("attempts", 0)))
            failed_doc["error"] = f"Exceeded max attempts ({self._cfg.max_attempts})"
            failed_doc["completedAt"] = utc_now_iso()
            try:
                self._store.replace_if_match(decoded.payload.job_id, decoded.payload.item_id, failed_doc, decoded.item.etag)
            except Exception as exc:  # noqa: BLE001
                if self._store.is_precondition_failed(exc):
                    current = self._store.get(decoded.payload.job_id, decoded.payload.item_id)
                    if self._store.is_terminal(current.data):
                        pass
                    else:
                        raise TransientProcessingError("Poison write conflict on non-terminal doc", decoded=decoded) from exc
                elif _is_transient_exception(exc):
                    raise TransientProcessingError("Transient poison write failure", decoded=decoded) from exc
                else:
                    raise
        self._storage.poison_queue_client.send_message(message.content)
        self._delete_message(message.id, message.pop_receipt)

    def _mark_failed(self, decoded: DecodedMessage, message: QueueMessageLike, error: str, pop_receipt: str) -> None:
        latest = self._store.get(decoded.payload.job_id, decoded.payload.item_id)
        if self._store.is_terminal(latest.data):
            return
        failed_doc = dict(latest.data)
        failed_doc["status"] = "failed"
        failed_doc["error"] = error
        failed_doc["attempts"] = max(int(message.dequeue_count), int(latest.data.get("attempts", 0)))
        failed_doc["completedAt"] = utc_now_iso()
        failed_doc["nodeName"] = self._cfg.node_name
        failed_doc["podName"] = self._cfg.pod_name
        failed_doc["vmSize"] = self._metadata.vm_size
        failed_doc["architecture"] = self._cfg.architecture
        failed_doc["region"] = self._metadata.location or self._cfg.region
        failed_doc["priority"] = self._metadata.priority
        failed_doc["spotPricePerHour"] = self._cfg.spot_prices.get(self._metadata.vm_size)
        try:
            self._store.replace_if_match(decoded.payload.job_id, decoded.payload.item_id, failed_doc, latest.etag)
        except Exception as exc:  # noqa: BLE001
            if self._store.is_precondition_failed(exc):
                current = self._store.get(decoded.payload.job_id, decoded.payload.item_id)
                if self._store.is_terminal(current.data):
                    return
            raise

    def _renew_visibility(self, message_id: str, pop_receipt_ref: "_PopReceiptRef", stop_event: threading.Event) -> None:
        interval = max(1.0, self._cfg.visibility_timeout_seconds / 2)
        while not stop_event.wait(interval):
            try:
                pop_receipt_ref.update_from_result(
                    lambda receipt: self._storage.queue_client.update_message(
                        message=message_id,
                        pop_receipt=receipt,
                        visibility_timeout=self._cfg.visibility_timeout_seconds,
                    )
                )
            except Exception as exc:  # noqa: BLE001
                LOGGER.warning("Visibility renewal failed", extra={"messageId": message_id, "error": str(exc)})

    def _best_effort_delete_blob(self, blob_name: str | None) -> None:
        if not blob_name:
            return
        try:
            self._storage.blob_container_client.delete_blob(blob=blob_name)
        except Exception as exc:  # noqa: BLE001
            if _is_not_found(exc):
                return
            LOGGER.warning("Best-effort orphan blob delete failed", extra={"blob": blob_name, "error": str(exc)})

    def _try_decode_for_error_path(self, content: str) -> DecodedMessage | None:
        try:
            payload = _decode_or_raise(content)
        except PermanentProcessingError:
            return None
        try:
            item_read = self._store.get(payload.job_id, payload.item_id)
            return DecodedMessage(payload=payload, item=ItemRead(data=item_read.data, etag=item_read.etag), item_read_state="ok")
        except Exception as exc:  # noqa: BLE001
            if _is_not_found(exc):
                return DecodedMessage(payload=payload, item=None, item_read_state="notfound")
            return DecodedMessage(payload=payload, item=None, item_read_state="transient")

    def _read_item_or_raise(self, decoded_payload: QueuePayload):
        try:
            item = self._store.get(decoded_payload.job_id, decoded_payload.item_id)
            return ItemRead(data=item.data, etag=item.etag)
        except Exception as exc:  # noqa: BLE001
            if _is_not_found(exc):
                raise PermanentProcessingError("Item document not found") from exc
            if _is_transient_exception(exc):
                raise TransientProcessingError("Transient item read failure") from exc
            raise


class _PopReceiptRef:
    def __init__(self, value: str):
        self._value = value
        self._lock = threading.Lock()

    def get(self) -> str:
        with self._lock:
            return self._value

    def update_from_result(self, updater):
        with self._lock:
            result = updater(self._value)
            if hasattr(result, "pop_receipt") and result.pop_receipt:
                self._value = result.pop_receipt


def _decode_or_raise(content: str) -> QueuePayload:
    try:
        return decode_queue_message(content)
    except (ValueError, KeyError, TypeError, json.JSONDecodeError, binascii.Error) as exc:
        raise PermanentProcessingError("Queue message decode failed") from exc


def _is_not_found(exc: Exception) -> bool:
    if isinstance(exc, (ResourceNotFoundError, KeyError)):
        return True
    status_code = getattr(exc, "status_code", None)
    return status_code == 404


def _is_transient_exception(exc: Exception) -> bool:
    if isinstance(exc, (ServiceRequestError, ServiceResponseError, TimeoutError, ConnectionError)):
        return True
    if isinstance(exc, HttpResponseError):
        return getattr(exc, "status_code", None) in {408, 409, 425, 429, 500, 502, 503, 504}
    status_code = getattr(exc, "status_code", None)
    return status_code in {408, 409, 425, 429, 500, 502, 503, 504}


def validate_payload(task_type: str, payload: dict[str, Any]) -> None:
    if task_type == "image-generation":
        if "prompt" not in payload:
            raise PermanentProcessingError("image-generation payload missing prompt")
        steps = int(payload.get("steps", 1))
        if steps < 1 or steps > 4:
            raise PermanentProcessingError("image-generation steps must be in [1,4]")
        _must_int(payload, "seed")
    elif task_type == "text-extraction":
        if "text" not in payload:
            raise PermanentProcessingError("text-extraction payload missing text")
        fields = payload.get("fields")
        if not isinstance(fields, list) or not all(isinstance(v, str) for v in fields):
            raise PermanentProcessingError("text-extraction fields must be string[]")
    elif task_type == "audio-transcription":
        if payload.get("dataset") != "hf-internal-testing/librispeech_asr_dummy":
            raise PermanentProcessingError("audio-transcription dataset must be librispeech_asr_dummy")
        if "index" not in payload:
            raise PermanentProcessingError("audio-transcription payload missing index")
        _must_int(payload, "index")
    elif task_type == "embeddings":
        if "text" not in payload:
            raise PermanentProcessingError("embeddings payload missing text")
        kind = payload.get("kind")
        if kind not in {"document", "dna"}:
            raise PermanentProcessingError("embeddings kind must be document|dna")
    else:
        raise PermanentProcessingError(f"Unknown task type: {task_type}")


def _must_int(payload: dict[str, Any], field: str) -> None:
    try:
        int(payload[field])
    except Exception as exc:  # noqa: BLE001
        raise PermanentProcessingError(f"{field} must be an integer") from exc
