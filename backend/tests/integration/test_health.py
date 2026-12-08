"""Integration tests for health check, request_id, error format, and default seeds."""

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.db import async_session_factory
from app.models.user import User, UserRole


@pytest.mark.asyncio
async def test_health_endpoint_returns_ok_and_request_id(client: AsyncClient) -> None:
    """Health endpoint returns 200 and echoes X-Request-Id header."""
    resp = await client.get("/api/v1/health", headers={"X-Request-Id": "req-health-123"})
    assert resp.status_code == 200
    assert resp.headers.get("X-Request-Id") == "req-health-123"
    body = resp.json()
    assert body["status"] == "ok"
    assert body["request_id"] == "req-health-123"


@pytest.mark.asyncio
async def test_unknown_route_returns_unified_error_envelope(client: AsyncClient) -> None:
    """Missing endpoints return a structured error response with request_id."""
    resp = await client.get("/api/v1/nonexistent")
    assert resp.status_code == 404
    body = resp.json()
    assert "error" in body
    assert body["error"]["code"] == "HTTP_404"
    assert body["error"]["request_id"]


@pytest.mark.asyncio
async def test_default_accounts_are_seeded() -> None:
    """Admin, User, and Viewer accounts exist after startup seeding."""
    async with async_session_factory() as session:
        users = (await session.scalars(select(User))).all()
        roles = {u.role for u in users}
        assert {UserRole.ADMIN, UserRole.USER, UserRole.VIEWER}.issubset(roles)
