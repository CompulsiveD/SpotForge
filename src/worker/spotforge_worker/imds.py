from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass

import requests

LOGGER = logging.getLogger(__name__)
IMDS_COMPUTE_URL = "http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01"
IMDS_EVENTS_URL = "http://169.254.169.254/metadata/scheduledevents?api-version=2020-07-01"
IMDS_HEADERS = {"Metadata": "true"}


@dataclass(frozen=True)
class InstanceMetadata:
    vm_size: str
    location: str
    priority: str


def read_instance_metadata(timeout_seconds: float = 1.5) -> InstanceMetadata:
    vm_size = os.getenv("VM_SIZE", "unknown")
    location = os.getenv("REGION", "unknown")
    priority = os.getenv("VM_PRIORITY", os.getenv("PRIORITY", "Spot"))
    try:
        response = requests.get(IMDS_COMPUTE_URL, headers=IMDS_HEADERS, timeout=timeout_seconds)
        response.raise_for_status()
        payload = response.json()
        return InstanceMetadata(
            vm_size=payload.get("vmSize") or vm_size,
            location=payload.get("location") or location,
            priority=payload.get("priority") or priority,
        )
    except Exception:  # noqa: BLE001
        return InstanceMetadata(vm_size=vm_size, location=location, priority=priority)


class ScheduledEventsMonitor:
    def __init__(self, poll_seconds: float = 5.0, timeout_seconds: float = 1.5):
        self._poll_seconds = poll_seconds
        self._timeout_seconds = timeout_seconds
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.preempting = threading.Event()

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, name="imds-scheduled-events", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                response = requests.get(IMDS_EVENTS_URL, headers=IMDS_HEADERS, timeout=self._timeout_seconds)
                response.raise_for_status()
                payload = response.json()
                for event in payload.get("Events", []):
                    if str(event.get("EventType", "")).lower() == "preempt":
                        self.preempting.set()
                        LOGGER.warning("IMDS preempt event observed; stopping new receives")
                        return
            except Exception as exc:  # noqa: BLE001
                LOGGER.debug("Scheduled events polling failed", extra={"error": str(exc)})
            self._stop.wait(self._poll_seconds)
