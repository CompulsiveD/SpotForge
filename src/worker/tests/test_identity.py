from __future__ import annotations

import runpy
import sys
from types import ModuleType

import pytest

from spotforge_worker import identity, imds, logging_utils


@pytest.mark.parametrize(
    "endpoint",
    ["https://fixture.documents.azure.com:443/", "https://fixture.documents.azure.com/"],
)
def test_worker_startup_authenticates_with_service_audiences(monkeypatch, endpoint):
    class ReachedWorkerInitialization(Exception):
        pass

    requested_scopes = []

    class Credential:
        def get_token(self, scope):
            if scope not in {"https://storage.azure.com/.default", "https://cosmos.azure.com/.default"}:
                raise ValueError("AADSTS500011: invalid_resource")
            requested_scopes.append(scope)

    def initialize_worker():
        raise ReachedWorkerInitialization

    for name, value in {
        "JOB_ID": "fixture",
        "TASK_TYPE": "embeddings",
        "STORAGE_ACCOUNT_NAME": "fixture",
        "QUEUE_NAME": "fixture",
        "POISON_QUEUE_NAME": "fixture-poison",
        "COSMOS_ENDPOINT": endpoint,
    }.items():
        monkeypatch.setenv(name, value)

    pipelines = ModuleType("spotforge_worker.pipelines")
    pipelines.PipelineRegistry = object
    monkeypatch.setitem(sys.modules, pipelines.__name__, pipelines)
    monkeypatch.setattr(identity, "build_credential", lambda _: Credential())
    monkeypatch.setattr(identity.time, "sleep", lambda _: pytest.fail("Startup requested an invalid token audience"))
    monkeypatch.setattr(imds, "read_instance_metadata", initialize_worker)
    monkeypatch.setattr(logging_utils, "configure_json_logging", lambda: None)

    with pytest.raises(ReachedWorkerInitialization):
        runpy.run_module("spotforge_worker", run_name="__main__")

    assert len(requested_scopes) == 2
