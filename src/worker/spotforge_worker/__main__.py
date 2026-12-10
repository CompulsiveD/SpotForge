from __future__ import annotations

import logging
import signal

from .config import WorkerConfig
from .identity import build_credential, cosmos_scope, ensure_first_token_exchange
from .imds import ScheduledEventsMonitor, read_instance_metadata
from .item_store import ItemStore
from .logging_utils import configure_json_logging
from .pipelines import PipelineRegistry
from .processor import StorageBundle, WorkerProcessor
from .storage import build_storage_clients


def main() -> None:
    configure_json_logging()
    logger = logging.getLogger("spotforge_worker")
    cfg = WorkerConfig.from_env()
    credential = build_credential(cfg.azure_client_id)
    ensure_first_token_exchange(
        credential,
        scopes=[
            "https://storage.azure.com/.default",
            cosmos_scope(cfg.cosmos_endpoint),
        ],
    )
    metadata = read_instance_metadata()
    monitor = ScheduledEventsMonitor()
    monitor.start()

    storage_clients = build_storage_clients(
        account_name=cfg.storage_account_name,
        queue_name=cfg.queue_name,
        poison_queue_name=cfg.poison_queue_name,
        container=cfg.artifacts_container,
        credential=credential,
    )
    item_store = ItemStore(endpoint=cfg.cosmos_endpoint, database_name=cfg.cosmos_database, credential=credential)
    processor = WorkerProcessor(
        config=cfg,
        item_store=item_store,
        storage=StorageBundle(
            queue_client=storage_clients.queue_client,
            poison_queue_client=storage_clients.poison_queue_client,
            blob_container_client=storage_clients.blob_container_client,
        ),
        pipeline_registry=PipelineRegistry(hf_token=cfg.hf_token),
        metadata=metadata,
        preempting_event=monitor.preempting,
    )

    def handle_term(_signum, _frame) -> None:
        # Graceful shutdown: stop receiving new messages; allow in-flight item completion.
        logger.warning("SIGTERM received; stopping new receives")
        processor.request_shutdown()

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGINT, handle_term)
    try:
        processor.run_loop()
    finally:
        monitor.stop()


if __name__ == "__main__":
    main()
