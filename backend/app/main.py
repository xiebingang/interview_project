"""FastAPI application entrypoint."""

from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.db import async_session_factory, engine
from app.errors import register_exception_handlers
from app.logging_config import configure_logging
from app.middleware import RequestContextMiddleware
from app.redis_client import close_redis, get_redis
from app.routers import admin, auth, events, health, orders
from app.seed import seed_default_users


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize logging, Redis, and seed accounts on startup; clean up on shutdown."""
    configure_logging()
    get_redis()
    async with async_session_factory() as session:
        await seed_default_users(session)
    yield
    await close_redis()
    await engine.dispose()


app = FastAPI(
    title="High-Concurrency Ticketing & Monitoring API",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(RequestContextMiddleware)
register_exception_handlers(app)
app.include_router(health.router)
app.include_router(auth.router)
app.include_router(admin.router)
app.include_router(events.router)
app.include_router(orders.router)
