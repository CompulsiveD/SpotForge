from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Any

import pytest

from spotforge_worker.config import WorkerConfig
from spotforge_worker.imds import InstanceMetadata
from spotforge_worker.processor import (
    PermanentProcessingError,
    StorageBundle,
    WorkerProcessor,
    validate_payload,
)
from spotforge_worker.storage import encode_queue_message


class NotFoundError(Exception):
    status_code = 404


class ConflictError(Exception):
    status_code = 412


class TransientReadError(Exception):
    status_code = 429


class StatusError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code


@dataclass
class FakeItem:
    data: dict[str, Any]
    etag: str


class FakeStore:
    def __init__(
        self,
        doc: dict[str, Any] | None = None,
        *,
        missing: bool = False,
        conflict_on_completion: bool = False,
        conflict_on_poison_replace: bool = False,
        become_terminal_before_completion: bool = False,
        terminal_on_mark_failed_read: bool = False,
        transient_get: bool = False,
        poison_replace_status_error: int | None = None,
        terminal_after_completion_conflict: bool = False,
    ):
        self.doc = dict(doc or {"id": "item-1", "jobId": "job-1", "status": "pending", "attempts": 0})
        self.etag = "v1"
        self.missing = missing
        self.conflict_on_completion = conflict_on_completion
        self.conflict_on_poison_replace = conflict_on_poison_replace
        self.become_terminal_before_completion = become_terminal_before_completion
        self.terminal_on_mark_failed_read = terminal_on_mark_failed_read
        self.transient_get = transient_get
        self.poison_replace_status_error = poison_replace_status_error
        self.terminal_after_completion_conflict = terminal_after_completion_conflict
        self.replace_calls: list[dict[str, Any]] = []
        self.get_calls = 0

    def get(self, job_id: str, item_id: str) -> FakeItem:
        self.get_calls += 1
        if self.transient_get:
            raise TransientReadError("throttled")
        if self.missing:
            raise NotFoundError("missing")
        if self.become_terminal_before_completion and self.get_calls >= 2:
            self.doc["status"] = "failed"
        if self.terminal_after_completion_conflict and self.get_calls >= 4:
            self.doc["status"] = "failed"
        if self.terminal_on_mark_failed_read and self.get_calls >= 2:
            self.doc["status"] = "completed"
        return FakeItem(data=dict(self.doc), etag=self.etag)

    def replace_if_match(self, job_id: str, item_id: str, body: dict[str, Any], etag: str) -> None:
        if etag != self.etag:
            raise ConflictError("etag mismatch")
        if self.conflict_on_completion and body.get("status") == "completed":
            raise ConflictError("completion conflict")
        if self.conflict_on_poison_replace and body.get("status") == "failed":
            raise ConflictError("poison conflict")
        if self.poison_replace_status_error and body.get("status") == "failed":
            raise StatusError(self.poison_replace_status_error, "poison transient")
        if self.doc.get("status") == "completed" and body.get("status") == "failed":
            raise AssertionError("completed -> failed overwrite is forbidden")
        self.replace_calls.append(dict(body))
        self.doc = dict(body)
        self.etag = f"{self.etag}-next"

    @staticmethod
    def is_precondition_failed(exc: Exception) -> bool:
        return isinstance(exc, ConflictError)

    @staticmethod
    def is_terminal(doc: dict[str, Any]) -> bool:
        return doc.get("status") in {"completed", "failed"}


class FakeUpdateResult:
    def __init__(self, pop_receipt: str):
        self.pop_receipt = pop_receipt


class FakeQueue:
    def __init__(self):
        self.deleted: list[tuple[str, str]] = []
        self.updated: list[tuple[str, str, int]] = []
        self.sent: list[str] = []
        self.hidden_count = 0
        self.hidden_per_receive_call: list[int] = []
        self._receipts = ["r2", "r3", "r4", "r5"]
        self.last_issued_receipt = "r1"
        self._messages: list[FakeMessage] = []
        self.delete_404 = False

    def delete_message(self, message_id: str, pop_receipt: str) -> None:
        if self.delete_404:
            raise NotFoundError("already gone")
        self.deleted.append((message_id, pop_receipt))

    def update_message(self, message: str, pop_receipt: str, visibility_timeout: int) -> FakeUpdateResult:
        self.updated.append((message, pop_receipt, visibility_timeout))
        next_receipt = self._receipts[min(len(self.updated) - 1, len(self._receipts) - 1)]
        self.last_issued_receipt = next_receipt
        return FakeUpdateResult(next_receipt)

    def send_message(self, content: str) -> None:
        self.sent.append(content)

    def receive_messages(self, *, max_messages: int, visibility_timeout: int):
        call_hidden = 0

        def _gen():
            nonlocal call_hidden
            while self._messages:
                msg = self._messages.pop(0)
                self.hidden_count += 1
                call_hidden += 1
                yield msg
            self.hidden_per_receive_call.append(call_hidden)

        return _gen()

    def push(self, msg: "FakeMessage") -> None:
        self._messages.append(msg)

    @property
    def remaining(self) -> int:
        return len(self._messages)


class FakeBlob:
    def __init__(self, *, fail: bool = False):
        self.uploads: list[dict[str, Any]] = []
        self.deletes: list[str] = []
        self.fail = fail

    def upload_blob(self, name: str, data: bytes, overwrite: bool, content_type: str) -> None:
        if self.fail:
            raise RuntimeError("blob upload failed")
        self.uploads.append({"name": name, "data": data, "overwrite": overwrite, "content_type": content_type})

    def delete_blob(self, blob: str) -> None:
        self.deletes.append(blob)


class FakePipelineResult:
    def __init__(self, content=b"{}", content_type="application/json", extension="json", output_preview="preview"):
        self.content = content
        self.content_type = content_type
        self.extension = extension
        self.output_preview = output_preview


class FakePipeline:
    def __init__(
        self,
        *,
        sleep_seconds: float = 0.0,
        fail: bool = False,
        result: FakePipelineResult | None = None,
        on_run: Any = None,
    ):
        self.sleep_seconds = sleep_seconds
        self.fail = fail
        self.result = result or FakePipelineResult()
        self.calls = 0
        self._on_run = on_run

    def run(self, payload: dict[str, Any]) -> FakePipelineResult:
        self.calls += 1
        if self._on_run:
            self._on_run()
        if self.sleep_seconds:
            time.sleep(self.sleep_seconds)
        if self.fail:
            raise RuntimeError("inference failed")
        return self.result


class FakeRegistry:
    def __init__(self, pipeline: FakePipeline):
        self.pipeline = pipeline

    def get(self, task_type: str, model_id: str) -> FakePipeline:
        return self.pipeline


class FakeMessage:
    def __init__(
        self,
        *,
        dequeue_count: int = 1,
        payload: dict[str, Any] | None = None,
        raw_content: str | None = None,
        task_type: str = "text-extraction",
    ):
        self.id = "mid-1"
        self.pop_receipt = "r1"
        self.dequeue_count = dequeue_count
        if raw_content is not None:
            self.content = raw_content
            return
        body = {
            "itemId": "item-1",
            "jobId": "job-1",
            "index": 0,
            "taskType": task_type,
            "payload": payload or {"text": "hello", "fields": ["name"]},
        }
        self.content = encode_queue_message(body)


def make_cfg(**overrides: Any) -> WorkerConfig:
    base = dict(
        job_id="job-1",
        task_type="text-extraction",
        model_id="Qwen/Qwen2.5-0.5B-Instruct",
        storage_account_name="storage",
        queue_name="q",
        poison_queue_name="pq",
        artifacts_container="artifacts",
        cosmos_endpoint="https://example.documents.azure.com:443/",
        cosmos_database="spotforge",
        azure_client_id=None,
        region="eastus",
        architecture="amd64",
        node_name="node-a",
        pod_name="pod-a",
        hf_token=None,
        spot_prices={"Standard_D4as_v5": 0.034},
        visibility_timeout_seconds=2,
        max_attempts=5,
        idle_exit_seconds=0,
        poll_interval_seconds=0.1,
    )
    base.update(overrides)
    return WorkerConfig(**base)


def build_processor(
    store: FakeStore,
    queue: FakeQueue,
    poison: FakeQueue,
    blob: FakeBlob,
    pipeline: FakePipeline,
    **cfg_overrides: Any,
) -> WorkerProcessor:
    return WorkerProcessor(
        config=make_cfg(**cfg_overrides),
        item_store=store,
        storage=StorageBundle(queue_client=queue, poison_queue_client=poison, blob_container_client=blob),
        pipeline_registry=FakeRegistry(pipeline),
        metadata=InstanceMetadata(vm_size="Standard_D4as_v5", location="eastus", priority="Spot"),
    )


def test_happy_path_marks_completed_uploads_and_deletes():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline(result=FakePipelineResult(content=b'{"ok":1}', content_type="application/json", extension="json", output_preview="ok"))
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage(dequeue_count=2))
    assert pipeline.calls == 1
    assert blob.uploads and blob.uploads[0]["name"].startswith("jobs/job-1/item-1-")
    assert blob.uploads[0]["name"].endswith(".json")
    assert store.doc["status"] == "completed"
    assert store.doc["attempts"] == 2
    assert store.doc["spotPricePerHour"] == 0.034
    assert queue.deleted[-1][1].startswith("r")


def test_run_loop_receive_only_hides_one_message_per_call():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    processor_ref: dict[str, WorkerProcessor] = {}
    pipeline = FakePipeline(on_run=lambda: processor_ref["p"].request_shutdown())
    processor = build_processor(store, queue, poison, blob, pipeline, idle_exit_seconds=5)
    processor_ref["p"] = processor
    queue.push(FakeMessage())
    queue.push(FakeMessage())
    queue.push(FakeMessage())
    processor.run_loop()
    assert queue.hidden_count == 1
    assert queue.remaining == 2


def test_duplicate_completed_skips_inference_and_deletes():
    store = FakeStore({"id": "item-1", "jobId": "job-1", "status": "completed", "attempts": 1})
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage())
    assert pipeline.calls == 0
    assert len(queue.deleted) == 1
    assert not blob.uploads


def test_poison_path_marks_failed_and_sends_to_poison():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=3)
    msg = FakeMessage(dequeue_count=4)
    queue.push(msg)
    processor._process_message_safe(msg)
    assert poison.sent, "message should go to poison queue"
    assert store.doc["status"] == "failed"
    assert "Exceeded max attempts" in store.doc["error"]


def test_poison_path_conflict_412_non_terminal_treated_transient_no_delete():
    store = FakeStore(conflict_on_poison_replace=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=3)
    msg = FakeMessage(dequeue_count=4)
    processor._process_message_safe(msg)
    assert not poison.sent
    assert not queue.deleted


@pytest.mark.parametrize("status_code", [429, 503])
def test_poison_path_transient_cosmos_error_leaves_message_for_retry(status_code: int):
    store = FakeStore(poison_replace_status_error=status_code)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=3)
    msg = FakeMessage(dequeue_count=4)
    processor._process_message_safe(msg)
    assert not poison.sent
    assert not queue.deleted


def test_exceeded_attempts_with_transient_item_read_leaves_message_for_retry():
    store = FakeStore(transient_get=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=3)
    msg = FakeMessage(dequeue_count=4)
    processor._process_message_safe(msg)
    assert not poison.sent
    assert not queue.deleted


def test_exceeded_attempts_with_missing_item_poison_and_delete():
    store = FakeStore(missing=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=3)
    msg = FakeMessage(dequeue_count=4)
    processor._process_message_safe(msg)
    assert poison.sent
    assert queue.deleted


def test_permanent_bad_base64_goes_to_poison_and_deleted():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    msg = FakeMessage(raw_content="not-base64")
    processor._process_message_safe(msg)
    assert poison.sent
    assert queue.deleted


def test_permanent_invalid_payload_goes_to_poison_and_marks_failed():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    msg = FakeMessage(payload={"text": "hello", "fields": "bad"})
    processor._process_message_safe(msg)
    assert poison.sent
    assert queue.deleted
    assert store.doc["status"] == "failed"


def test_missing_item_goes_to_poison_and_deleted():
    store = FakeStore(missing=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    msg = FakeMessage()
    processor._process_message_safe(msg)
    assert poison.sent
    assert queue.deleted


def test_etag_412_on_completion_terminal_doc_skips_write_and_deletes():
    store = FakeStore(conflict_on_completion=True, become_terminal_before_completion=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage())
    assert store.doc["status"] == "failed"
    assert queue.deleted


def test_etag_412_after_upload_deletes_orphan_blob():
    store = FakeStore(conflict_on_completion=True, terminal_after_completion_conflict=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage())
    assert queue.deleted
    assert blob.uploads
    assert blob.deletes


def test_re_read_terminal_before_completion_skips_write():
    store = FakeStore(become_terminal_before_completion=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage())
    assert queue.deleted
    assert store.doc["status"] == "failed"


def test_inference_failure_before_max_attempts_leaves_message_undeleted():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline(fail=True)
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=5)
    msg = FakeMessage(dequeue_count=2)
    processor._process_message_safe(msg)
    assert not queue.deleted
    assert not poison.sent


def test_inference_failure_after_renewal_uses_newest_receipt_for_delete():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline(sleep_seconds=2.2, fail=True)
    processor = build_processor(store, queue, poison, blob, pipeline, visibility_timeout_seconds=2, max_attempts=2)
    msg = FakeMessage(dequeue_count=2)
    processor._process_message_safe(msg)
    assert poison.sent
    assert queue.updated
    assert queue.deleted[-1][1] == queue.last_issued_receipt


def test_mark_failed_with_completed_doc_never_overwrites():
    store = FakeStore(terminal_on_mark_failed_read=True)
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    pipeline = FakePipeline(fail=True)
    processor = build_processor(store, queue, poison, blob, pipeline, max_attempts=2)
    msg = FakeMessage(dequeue_count=2)
    processor._process_message_safe(msg)
    assert store.doc["status"] == "completed"


def test_delete_message_404_is_ignored():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    queue.delete_404 = True
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.process_message(FakeMessage())


def test_preempt_flag_stops_receiving():
    store = FakeStore()
    queue, poison, blob = FakeQueue(), FakeQueue(), FakeBlob()
    queue.push(FakeMessage())
    pipeline = FakePipeline()
    processor = build_processor(store, queue, poison, blob, pipeline)
    processor.set_preempting()
    processor.run_loop()
    assert pipeline.calls == 0
    assert not queue.deleted


@pytest.mark.parametrize(
    ("task_type", "payload", "valid"),
    [
        ("image-generation", {"prompt": "x", "steps": 1, "seed": 1}, True),
        ("image-generation", {"prompt": "x", "steps": 6, "seed": 1}, False),
        ("text-extraction", {"text": "x", "fields": ["a"]}, True),
        ("text-extraction", {"text": "x", "fields": "a"}, False),
        ("audio-transcription", {"dataset": "hf-internal-testing/librispeech_asr_dummy", "split": "validation", "index": 1}, True),
        ("audio-transcription", {"dataset": "wrong", "split": "validation", "index": 1}, False),
        ("embeddings", {"text": "ACGT", "kind": "dna"}, True),
        ("embeddings", {"text": "x", "kind": "other"}, False),
    ],
)
def test_payload_validation(task_type: str, payload: dict[str, Any], valid: bool):
    if valid:
        validate_payload(task_type, payload)
    else:
        with pytest.raises(PermanentProcessingError):
            validate_payload(task_type, payload)
