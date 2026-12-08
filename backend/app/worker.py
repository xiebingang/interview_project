"""Background worker entrypoint for outbox publishing, seat expiration, and imports."""

import asyncio
import logging
import signal

from app.config import get_settings
from app.db import engine
from app.logging_config import configure_logging
from app.redis_client import close_redis, get_redis

logger = logging.getLogger("app.worker")


async def run_worker() -> None:
    """Run the worker loop until SIGTERM or SIGINT is received."""
    configure_logging()
    settings = get_settings()
    get_redis()

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop_event.set)

    logger.info("Worker started (poll_interval=%.2fs)", settings.worker_poll_interval_seconds)
    try:
        while not stop_event.is_set():
            # Phase 3/4 will plug outbox, lock expiration, and import job runners here
            try:
                await asyncio.wait_for(
                    stop_event.wait(),
                    timeout=settings.worker_poll_interval_seconds,
                )
            except TimeoutError:
                pass
    finally:
        logger.info("Worker shutting down...")
        await close_redis()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(run_worker())
