"""FastAPI application entrypoint with 1s metrics flusher and Redis Pub/Sub WebSocket hub."""

import asyncio
from contextlib import asynccontextmanager
import logging

from fastapi import FastAPI

from app.config import get_settings
from app.db import async_session_factory, engine
from app.errors import register_exception_handlers
from app.logging_config import configure_logging
from app.middleware import RequestContextMiddleware
from app.redis_client import close_redis, get_redis
from app.routers import admin, auth, events, health, monitoring, orders, reports
from app.seed import seed_default_users, seed_demo_data
from app.services.metrics import metrics_collector
from app.services.realtime import realtime_hub

logger = logging.getLogger("app.main")


async def _metrics_flush_loop() -> None:
    """Periodically flush completed 1-second telemetry buckets to PostgreSQL."""
    settings = get_settings()
    while True:
        try:
            await asyncio.sleep(settings.metrics_flush_interval_seconds)
            async with async_session_factory() as session:
                await metrics_collector.flush_to_db(
                    session,
                    replica_id=settings.replica_id,
                    ws_connections=realtime_hub.active_connection_count,
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Metrics flush iteration failed: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize logging, Redis, seeds, Pub/Sub hub, and metrics flusher; clean up on shutdown."""
    configure_logging()
    settings = get_settings()
    get_redis()
    async with async_session_factory() as session:
        await seed_default_users(session)
        if settings.app_env != "test":
            await seed_demo_data(session)

    flush_task: asyncio.Task | None = None
    if settings.app_env != "test":
        realtime_hub.start()
        flush_task = asyncio.create_task(_metrics_flush_loop())

    yield

    if flush_task is not None:
        flush_task.cancel()
        try:
            await flush_task
        except asyncio.CancelledError:
            pass
    await realtime_hub.stop()
    await close_redis()
    await engine.dispose()


app = FastAPI(
    title="High-Concurrency Ticketing & Monitoring API",
    version="0.4.0",
    lifespan=lifespan,
)

app.add_middleware(RequestContextMiddleware)
register_exception_handlers(app)
app.include_router(health.router)
app.include_router(auth.router)
app.include_router(admin.router)
app.include_router(events.router)
app.include_router(orders.router)
app.include_router(monitoring.router)
app.include_router(reports.router)
