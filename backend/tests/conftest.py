"""Pytest fixtures for unit, integration, and concurrency tests."""

from collections.abc import AsyncGenerator

import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from httpx import ASGITransport, AsyncClient

from app.db import async_session_factory
from app.main import app
from app.redis_client import close_redis, get_redis
from app.seed import seed_default_users


@pytest.fixture(scope="session", autouse=True)
def apply_migrations() -> None:
    """Run Alembic migrations once against the isolated test database."""
    alembic_cfg = Config("alembic.ini")
    command.upgrade(alembic_cfg, "head")


@pytest_asyncio.fixture(autouse=True)
async def seed_and_reset_redis() -> AsyncGenerator[None, None]:
    """Ensure default users are seeded and Redis is clean for each test."""
    redis = get_redis()
    await redis.flushdb()
    async with async_session_factory() as session:
        await seed_default_users(session)
    yield
    await close_redis()


@pytest_asyncio.fixture
async def client() -> AsyncGenerator[AsyncClient, None]:
    """Return an async HTTP test client wired directly to the FastAPI app."""
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
