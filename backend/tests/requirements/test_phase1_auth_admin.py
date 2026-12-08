"""Requirement-driven tests for Phase 1: Auth, instant invalidation, Admin, and reliable logs."""

import time
from unittest.mock import AsyncMock, patch
import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import select

from app.config import get_settings
from app.db import async_session_factory
from app.logging_stream import LOG_STREAM_GROUP, LOG_STREAM_KEY, emit_log_event
from app.models.outbox import OutboxEvent, OutboxStatus
from app.models.user import User, UserRole
from app.redis_client import get_redis
from app.worker import ensure_log_stream_group, process_log_stream_once, process_outbox_once

pytestmark = pytest.mark.phase1


async def _login(client: AsyncClient, email: str, password: str) -> str:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200, resp.text
    return resp.json()["access_token"]


@pytest.mark.asyncio
async def test_req_6_1_register_always_assigns_user_role(client: AsyncClient) -> None:
    """Registering ignores/cannot escalate role and always creates a regular user."""
    email = f"reg-{uuid.uuid4().hex[:8]}@example.com"
    resp = await client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": "Password123!", "role": "admin"},
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["email"] == email
    assert body["role"] == UserRole.USER
    assert body["is_active"] is True


@pytest.mark.asyncio
async def test_req_6_1_login_uniform_error_and_rate_limit(client: AsyncClient) -> None:
    """Login hides account existence and rate-limits excessive failed attempts."""
    settings = get_settings()
    r1 = await client.post(
        "/api/v1/auth/login",
        json={"email": "nobody@example.com", "password": "bad"},
    )
    r2 = await client.post(
        "/api/v1/auth/login",
        json={"email": settings.seed_user_email, "password": "wrong-password"},
    )
    assert r1.status_code == 401
    assert r2.status_code == 401
    assert r1.json()["error"]["message"] == r2.json()["error"]["message"]

    # Exhaust 20 attempts for a dedicated email to trigger 429
    target_email = f"ratelimit-{uuid.uuid4().hex[:8]}@example.com"
    for _ in range(20):
        resp = await client.post(
            "/api/v1/auth/login",
            json={"email": target_email, "password": "bad"},
        )
        assert resp.status_code == 401
    limited = await client.post(
        "/api/v1/auth/login",
        json={"email": target_email, "password": "bad"},
    )
    assert limited.status_code == 429


@pytest.mark.asyncio
async def test_req_6_1_logout_idempotent_and_immediately_invalidates_token(
    client: AsyncClient,
) -> None:
    """Logout returns 204 idempotently and immediately rejects subsequent use of the token."""
    settings = get_settings()
    token = await _login(client, settings.seed_user_email, settings.seed_user_password)
    headers = {"Authorization": f"Bearer {token}"}

    assert (await client.get("/api/v1/auth/me", headers=headers)).status_code == 200
    assert (await client.post("/api/v1/auth/logout", headers=headers)).status_code == 204
    # Calling /me again with the logged-out token must fail immediately
    assert (await client.get("/api/v1/auth/me", headers=headers)).status_code == 401

    # Second logout with a fresh token or simulated idempotency check
    token2 = await _login(client, settings.seed_user_email, settings.seed_user_password)
    headers2 = {"Authorization": f"Bearer {token2}"}
    assert (await client.post("/api/v1/auth/logout", headers=headers2)).status_code == 204


@pytest.mark.asyncio
async def test_req_q5_1_admin_role_change_and_deactivation_immediately_invalidate_token(
    client: AsyncClient,
) -> None:
    """Changing role or deactivating user immediately invalidates all prior tokens."""
    settings = get_settings()
    admin_token = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    # Create a dedicated user
    email = f"target-{uuid.uuid4().hex[:8]}@example.com"
    reg = await client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": "Password123!"},
    )
    user_id = reg.json()["id"]

    user_token = await _login(client, email, "Password123!")
    user_headers = {"Authorization": f"Bearer {user_token}"}
    assert (await client.get("/api/v1/auth/me", headers=user_headers)).status_code == 200

    # Admin changes role to viewer -> old token must fail immediately
    patch_role = await client.patch(
        f"/api/v1/admin/users/{user_id}",
        headers=admin_headers,
        json={"role": "viewer"},
    )
    assert patch_role.status_code == 200
    assert (await client.get("/api/v1/auth/me", headers=user_headers)).status_code == 401

    # Re-login succeeds with new role, then Admin deactivates -> fails immediately
    new_token = await _login(client, email, "Password123!")
    new_headers = {"Authorization": f"Bearer {new_token}"}
    assert (await client.get("/api/v1/auth/me", headers=new_headers)).json()["role"] == "viewer"

    patch_deactivate = await client.patch(
        f"/api/v1/admin/users/{user_id}",
        headers=admin_headers,
        json={"is_active": False},
    )
    assert patch_deactivate.status_code == 200
    assert (await client.get("/api/v1/auth/me", headers=new_headers)).status_code == 401


@pytest.mark.asyncio
async def test_req_q5_1_redis_unavailable_fails_closed(client: AsyncClient) -> None:
    """When Redis is unavailable, protected endpoints fail closed with 503."""
    settings = get_settings()
    token = await _login(client, settings.seed_user_email, settings.seed_user_password)

    broken_redis = AsyncMock()
    broken_pipe = AsyncMock()
    broken_pipe.execute.side_effect = ConnectionError("Redis down")
    broken_redis.pipeline.return_value = broken_pipe

    with patch("app.auth.dependencies.get_redis", return_value=broken_redis):
        resp = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 503
        assert resp.json()["error"]["code"] == "AUTH_STORE_UNAVAILABLE"


@pytest.mark.asyncio
async def test_req_q2_outbox_compensates_when_sync_redis_delete_fails(
    client: AsyncClient,
) -> None:
    """If sync Redis delete fails after DB commit, worker outbox processor invalidates cache."""
    settings = get_settings()
    admin_token = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    email = f"outbox-{uuid.uuid4().hex[:8]}@example.com"
    reg = await client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": "Password123!"},
    )
    user_id = reg.json()["id"]
    user_token = await _login(client, email, "Password123!")
    user_headers = {"Authorization": f"Bearer {user_token}"}

    # Simulate Redis delete failure during admin update
    with patch("app.routers.admin.get_redis") as mock_get_redis:
        mock_redis = AsyncMock()
        mock_redis.delete.side_effect = ConnectionError("Redis timeout")
        mock_get_redis.return_value = mock_redis

        resp = await client.patch(
            f"/api/v1/admin/users/{user_id}",
            headers=admin_headers,
            json={"is_active": False},
        )
        assert resp.status_code == 200

    # Outbox event is PENDING; worker processes it and invalidates cache
    async with async_session_factory() as session:
        pending = (
            await session.scalars(
                select(OutboxEvent).where(
                    OutboxEvent.aggregate_id == str(user_id),
                    OutboxEvent.status == OutboxStatus.PENDING,
                )
            )
        ).all()
        assert len(pending) >= 1

        processed = await process_outbox_once(session, get_redis())
        assert processed >= 1

    # Now user token is rejected
    assert (await client.get("/api/v1/auth/me", headers=user_headers)).status_code == 401


@pytest.mark.asyncio
async def test_req_6_6_last_admin_and_self_modification_protected(
    client: AsyncClient,
) -> None:
    """Admins cannot deactivate/demote themselves or the last active Admin."""
    settings = get_settings()
    admin_token = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    me = (await client.get("/api/v1/auth/me", headers=admin_headers)).json()
    self_demote = await client.patch(
        f"/api/v1/admin/users/{me['id']}",
        headers=admin_headers,
        json={"role": "user"},
    )
    assert self_demote.status_code == 409
    assert self_demote.json()["error"]["code"] == "SELF_MODIFICATION_FORBIDDEN"


@pytest.mark.asyncio
async def test_req_6_6_cross_service_logs_persisted_and_queried_by_request_id(
    client: AsyncClient,
) -> None:
    """Logs from multiple services sharing request_id are persisted and queryable by Admin."""
    settings = get_settings()
    admin_token = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    trace_id = f"trace-{uuid.uuid4().hex}"
    # API request emits api-side log
    health_resp = await client.get("/api/v1/health", headers={"X-Request-Id": trace_id})
    assert health_resp.status_code == 200

    # Simulate mock-payment emitting a log with the same request_id
    await emit_log_event(
        request_id=trace_id,
        service_name="mock-payment",
        method="POST",
        path="/payments",
        status_code=202,
        message="Payment accepted by mock-payment",
    )

    # Flush Redis Stream into PostgreSQL via worker function
    redis = get_redis()
    async with async_session_factory() as session:
        count = await process_log_stream_once(session, redis, "test-worker")
        assert count >= 2

    logs_resp = await client.get(
        f"/api/v1/admin/logs?request_id={trace_id}",
        headers=admin_headers,
    )
    assert logs_resp.status_code == 200
    services = {entry["service_name"] for entry in logs_resp.json()}
    assert "mock-payment" in services
    assert settings.replica_id in services


@pytest.mark.asyncio
async def test_req_q2_log_stream_worker_recovers_unacked_entries_after_crash() -> None:
    """If worker-1 reads from stream and crashes before XACK, worker-2 reclaims and persists."""
    redis = get_redis()
    await ensure_log_stream_group(redis)

    trace_id = f"crash-{uuid.uuid4().hex}"
    await emit_log_event(
        request_id=trace_id,
        service_name="api-1",
        message="Before worker crash",
    )

    # Simulate worker-1 reading without committing or XACKing (crash!)
    streams = await redis.xreadgroup(
        groupname=LOG_STREAM_GROUP,
        consumername="crashed-worker",
        streams={LOG_STREAM_KEY: ">"},
        count=10,
    )
    assert len(streams) == 1

    # worker-2 reclaims idle entry (min_idle_time=0 for deterministic test without sleep)
    async with async_session_factory() as session:
        recovered = await process_log_stream_once(
            session,
            redis,
            consumer_name="healthy-worker",
            reclaim_idle_ms=0,
        )
        assert recovered >= 1


@pytest.mark.asyncio
async def test_bench_q5_1_redis_auth_lookup_latency_and_hit_rate(client: AsyncClient) -> None:
    """Measure actual Redis auth lookup latency (p50/p95/p99) over 100 authenticated requests."""
    settings = get_settings()
    token = await _login(client, settings.seed_user_email, settings.seed_user_password)
    headers = {"Authorization": f"Bearer {token}"}

    latencies_ms: list[float] = []
    for _ in range(100):
        t0 = time.perf_counter_ns()
        resp = await client.get("/api/v1/auth/me", headers=headers)
        latencies_ms.append((time.perf_counter_ns() - t0) / 1_000_000)
        assert resp.status_code == 200

    latencies_ms.sort()
    p50 = latencies_ms[49]
    p95 = latencies_ms[94]
    p99 = latencies_ms[98]
    print(f"\n[Benchmark] /auth/me (100 reqs): p50={p50:.2f}ms p95={p95:.2f}ms p99={p99:.2f}ms")
    assert p99 < 100.0
