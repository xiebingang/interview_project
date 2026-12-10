"""Regression tests covering all post-review hardening fixes:
- 3.1a Stale PROCESSING recovery after kill -9 for idempotency_keys & import_jobs
- 3.1b Two-phase outbox Redis publish retry without lost events or duplicate seq numbers
- 3.3 Unhandled 500 exceptions counted in metrics_1s error_5xx_count with unified JSON envelope
- 3.4 Consistent global lock hierarchy (Order -> UserEventQuota -> Seat) preventing cancel/rebook deadlocks
- 3.5 Auth cache-aside race condition eliminated via unconditional SET on Admin update + SET NX on miss
- 3.6 Genuine incremental 10k-chunk seat import progress ticks
- 4.1 Idempotent /pay preventing double charges + webhook amount verification
- 4.2 Draft event visibility isolation across REST and WebSocket endpoints
"""

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import io
import json
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import select, update

from app.auth.dependencies import user_auth_cache_key
from app.config import get_settings
from app.db import async_session_factory
from app.models.import_job import ImportJob, ImportJobStatus
from app.models.monitoring import SeatEvent
from app.models.order import (
    IdempotencyKey,
    IdempotencyStatus,
    UserEventQuota,
)
from app.models.outbox import OutboxEvent, OutboxStatus
from app.redis_client import get_redis
from app.schemas.order import CreateOrderRequest
from app.services import seat_import as seat_import_svc
from app.services.booking import (
    IDEMPOTENCY_STALE_SECONDS,
    cancel_order_atomic,
    compute_request_hash,
    create_order_atomic,
)
from app.services.metrics import metrics_collector
from app.services.seat_import import process_import_job, process_pending_imports_once
from app.worker import process_outbox_once
from tests.requirements.test_phase4_realtime_monitoring import ASGIWebSocketSession


async def _login_headers(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _create_published_event(client: AsyncClient, headers: dict[str, str], seat_count: int = 6) -> tuple[int, list[int]]:
    now = datetime.now(timezone.utc)
    ev = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"Hardening-{uuid.uuid4().hex[:6]}",
                "description": "Hardening test event",
                "category": "music",
                "venue": "Arena",
                "sale_start_at": (now - timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [{"code": "VIP", "name": "VIP", "price": 2000}],
            },
            headers=headers,
        )
    ).json()
    ev_id = ev["id"]

    csv_lines = ["zone_code,row_label,seat_number"] + [f"VIP,A,{i}" for i in range(1, seat_count + 1)]
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("s.csv", ("\n".join(csv_lines) + "\n").encode(), "text/csv")},
        headers=headers,
    )
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])
    await client.post(f"/api/v1/events/{ev_id}/publish", headers=headers)
    seats = (await client.get(f"/api/v1/events/{ev_id}/seats", headers=headers)).json()["items"]
    return ev_id, [s["id"] for s in seats]


@pytest.mark.asyncio
async def test_3_1a_stale_processing_idempotency_key_recovered_after_crash(
    client: AsyncClient,
) -> None:
    """An orphaned PROCESSING idempotency key older than lease timeout is reclaimed cleanly on retry."""
    settings = get_settings()
    headers = await _login_headers(client, settings.seed_user_email, settings.seed_user_password)
    me = (await client.get("/api/v1/auth/me", headers=headers)).json()
    ev_id, seat_ids = await _create_published_event(client, headers, seat_count=2)

    key = f"crash-idem-{uuid.uuid4().hex}"
    body = {"event_id": ev_id, "seat_ids": [seat_ids[0]]}
    req_hash = compute_request_hash(CreateOrderRequest(**body))
    stale_ts = datetime.now(timezone.utc) - timedelta(seconds=IDEMPOTENCY_STALE_SECONDS + 15)

    async with async_session_factory() as session:
        session.add(
            IdempotencyKey(
                user_id=me["id"],
                key=key,
                request_hash=req_hash,
                status=IdempotencyStatus.PROCESSING,
                created_at=stale_ts,
                updated_at=stale_ts,
            )
        )
        await session.commit()

    # Retrying with the same key reclaims the orphaned PROCESSING row and succeeds (201)
    retry = await client.post(
        "/api/v1/orders",
        json=body,
        headers={**headers, "Idempotency-Key": key},
    )
    assert retry.status_code == 201, retry.text
    assert retry.json()["items"][0]["seat_id"] == seat_ids[0]


@pytest.mark.asyncio
async def test_3_1a_and_3_6_stale_import_reclaimed_and_real_incremental_progress(
    client: AsyncClient,
) -> None:
    """Orphaned PROCESSING import jobs are reclaimed by worker, and chunked COPY emits real progress ticks."""
    settings = get_settings()
    headers = await _login_headers(client, settings.seed_user_email, settings.seed_user_password)
    now = datetime.now(timezone.utc)
    ev = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"ImpProg-{uuid.uuid4().hex[:6]}",
                "description": "Import progress test",
                "category": "music",
                "venue": "Dome",
                "sale_start_at": (now + timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [{"code": "VIP", "name": "VIP", "price": 1000}],
            },
            headers=headers,
        )
    ).json()
    ev_id = ev["id"]

    # 25,000 rows -> spans 3 x 10k COPY chunks
    buf = io.StringIO()
    buf.write("zone_code,row_label,seat_number\n")
    for i in range(1, 25_001):
        buf.write(f"VIP,R{(i // 100) + 1},{(i % 100) + 1}\n")

    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("25k.csv", buf.getvalue().encode("utf-8"), "text/csv")},
        headers=headers,
    )
    assert imp.status_code == 202
    job_id = imp.json()["id"]

    # Simulate a crashed worker that left the job stuck in PROCESSING 5 minutes ago
    stale_ts = datetime.now(timezone.utc) - timedelta(minutes=5)
    async with async_session_factory() as session:
        await session.execute(
            update(ImportJob)
            .where(ImportJob.id == job_id)
            .values(status=ImportJobStatus.PROCESSING, updated_at=stale_ts)
        )
        await session.commit()

    recorded_ticks: list[int] = []
    orig_tick = seat_import_svc._commit_progress_tick

    async def spy_tick(jid: str, total_rows: int, processed_rows: int) -> None:
        if str(jid) == str(job_id):
            recorded_ticks.append(processed_rows)
        await orig_tick(jid, total_rows, processed_rows)

    with patch.object(seat_import_svc, "_commit_progress_tick", side_effect=spy_tick):
        async with async_session_factory() as session:
            count = await process_pending_imports_once(session)
            assert count >= 1

    # Verify monotonic multi-step intermediate progress (0 -> 10000 -> 20000 -> 24999) before final 25000
    assert recorded_ticks == [0, 10000, 20000, 24999], f"Unexpected progress ticks: {recorded_ticks}"

    final_job = (await client.get(f"/api/v1/import-jobs/{job_id}", headers=headers)).json()
    assert final_job["status"] == ImportJobStatus.COMPLETED
    assert final_job["processed_rows"] == 25_000
    assert final_job["success_count"] == 25_000


@pytest.mark.asyncio
async def test_3_1b_outbox_retries_redis_publish_without_duplicate_seq(
    client: AsyncClient,
) -> None:
    """If Redis publish fails, OutboxEvent stays PENDING and retries delivery with the same seq."""
    settings = get_settings()
    headers = await _login_headers(client, settings.seed_user_email, settings.seed_user_password)
    ev_id, seat_ids = await _create_published_event(client, headers, seat_count=2)

    await client.post(
        "/api/v1/orders",
        json={"event_id": ev_id, "seat_ids": [seat_ids[0]]},
        headers=headers,
    )

    # First run: Redis publish throws ConnectionError -> SeatEvent(seq=1) saved, Outbox stays PENDING
    flaky_redis = MagicMock()
    flaky_redis.publish = AsyncMock(side_effect=ConnectionError("Redis pubsub blip"))
    async with async_session_factory() as session:
        published_1 = await process_outbox_once(session, flaky_redis)
        assert published_1 == 0

        outbox_row = await session.scalar(
            select(OutboxEvent)
            .where(OutboxEvent.aggregate_id == str(ev_id))
            .order_by(OutboxEvent.id.desc())
        )
        assert outbox_row is not None
        assert outbox_row.status == OutboxStatus.PENDING
        assert outbox_row.payload.get("assigned_seq") == 1

    # Second run: Healthy Redis -> publishes seq=1 and marks Outbox PUBLISHED without creating seq=2
    async with async_session_factory() as session:
        published_2 = await process_outbox_once(session, get_redis())
        assert published_2 >= 1

        seat_events = (
            await session.scalars(select(SeatEvent).where(SeatEvent.event_id == ev_id))
        ).all()
        assert [se.seq for se in seat_events] == [1]


@pytest.mark.asyncio
async def test_3_3_unhandled_500_exception_recorded_in_metrics_and_returns_unified_json(
    client: AsyncClient,
) -> None:
    """Unhandled Python exceptions return unified 500 JSON and increment metrics_1s error_5xx_count."""
    settings = get_settings()
    headers = await _login_headers(client, settings.seed_admin_email, settings.seed_admin_password)

    before_5xx = sum(b.error_5xx_count for b in metrics_collector._buckets.values())

    with patch("app.routers.monitoring.get_aggregated_metrics", side_effect=RuntimeError("boom")):
        resp = await client.get("/api/v1/monitoring/metrics?seconds=60", headers=headers)

    assert resp.status_code == 500
    body = resp.json()
    assert body["error"]["code"] == "INTERNAL_ERROR"
    assert body["error"]["request_id"]

    after_5xx = sum(b.error_5xx_count for b in metrics_collector._buckets.values())
    assert after_5xx == before_5xx + 1


@pytest.mark.asyncio
async def test_3_4_concurrent_cancel_and_repurchase_same_seats_zero_deadlock(
    client: AsyncClient,
) -> None:
    """Concurrent cancel + repurchase by the same user on the same seats never deadlocks."""
    ev_id, seat_ids = await _create_published_event(
        client,
        await _login_headers(client, get_settings().seed_admin_email, get_settings().seed_admin_password),
        seat_count=4,
    )
    email = f"lockorder-{uuid.uuid4().hex[:6]}@example.com"
    uid = (
        await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    ).json()["id"]

    # Run 8 rounds of simultaneous cancel + repurchase on overlapping seats [0, 1]
    for rnd in range(8):
        async with async_session_factory() as s_init:
            ord_resp, _ = await create_order_atomic(
                s_init,
                user_id=uid,
                payload=CreateOrderRequest(event_id=ev_id, seat_ids=[seat_ids[0], seat_ids[1]]),
                idempotency_key=f"init-{rnd}-{uuid.uuid4().hex}",
                request_id=f"req-init-{rnd}",
            )

        async def do_cancel(oid: str) -> None:
            async with async_session_factory() as s_c:
                await cancel_order_atomic(s_c, order_id=oid)

        async def do_rebook(r: int) -> None:
            async with async_session_factory() as s_b:
                try:
                    o2, _ = await create_order_atomic(
                        s_b,
                        user_id=uid,
                        payload=CreateOrderRequest(event_id=ev_id, seat_ids=[seat_ids[1], seat_ids[0]]),
                        idempotency_key=f"rebook-{r}-{uuid.uuid4().hex}",
                        request_id=f"req-rebook-{r}",
                    )
                    await cancel_order_atomic(s_b, order_id=o2.id)
                except Exception as exc:
                    # Business 409 SEAT_UNAVAILABLE if rebook ran before cancel is normal; DB deadlock is NOT
                    assert "deadlock" not in str(exc).lower(), f"Deadlock occurred: {exc}"

        await asyncio.gather(do_cancel(ord_resp.id), do_rebook(rnd))

    async with async_session_factory() as s_chk:
        quota = await s_chk.scalar(
            select(UserEventQuota).where(UserEventQuota.user_id == uid, UserEventQuota.event_id == ev_id)
        )
        assert quota is not None and quota.active_count == 0


@pytest.mark.asyncio
async def test_3_5_auth_cache_aside_race_cannot_poison_redis_after_deactivation(
    client: AsyncClient,
) -> None:
    """Slow cache-miss reader reading v1 cannot overwrite Admin's v2 deactivation in Redis."""
    settings = get_settings()
    admin_headers = await _login_headers(client, settings.seed_admin_email, settings.seed_admin_password)

    email = f"cacherace-{uuid.uuid4().hex[:6]}@example.com"
    reg = await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    uid = reg.json()["id"]
    user_headers = await _login_headers(client, email, "Password123!")

    redis = get_redis()
    await redis.delete(user_auth_cache_key(uid))

    # Simulate Admin deactivation completing right BEFORE a stale cache-miss reader tries SET NX
    deact = await client.patch(
        f"/api/v1/admin/users/{uid}",
        json={"is_active": False},
        headers=admin_headers,
    )
    assert deact.status_code == 200

    # Stale reader attempting SET NX with old v1 active state must NOT overwrite v2 in Redis
    stale_v1 = json.dumps({"is_active": True, "role": "user", "auth_version": 1})
    wrote = await redis.set(user_auth_cache_key(uid), stale_v1, ex=300, nx=True)
    assert not wrote, "SET NX overwrote fresh v2 cache entry"

    me_resp = await client.get("/api/v1/auth/me", headers=user_headers)
    assert me_resp.status_code == 401


@pytest.mark.asyncio
async def test_4_1_pay_idempotency_prevents_double_charge_and_webhook_verifies_amount(
    client: AsyncClient,
) -> None:
    """Duplicate POST /orders/{id}/pay returns same payment_id without calling gateway twice, and webhook checks amount."""
    settings = get_settings()
    headers = await _login_headers(client, settings.seed_user_email, settings.seed_user_password)
    ev_id, seat_ids = await _create_published_event(client, headers, seat_count=2)

    order = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": ev_id, "seat_ids": [seat_ids[0]]},
            headers=headers,
        )
    ).json()

    mock_pay_resp = MagicMock()
    mock_pay_resp.raise_for_status.return_value = None
    mock_pay_resp.json.return_value = {
        "payment_id": "pay_once_123",
        "order_id": order["id"],
        "status": "ACCEPTED",
    }
    post_mock = AsyncMock(return_value=mock_pay_resp)
    mock_http_ctx = AsyncMock()
    mock_http_ctx.__aenter__.return_value.post = post_mock

    with patch("app.routers.orders.httpx.AsyncClient", return_value=mock_http_ctx):
        p1 = await client.post(f"/api/v1/orders/{order['id']}/pay", headers=headers)
        p2 = await client.post(f"/api/v1/orders/{order['id']}/pay", headers=headers)

    assert p1.status_code == 202 and p2.status_code == 202
    assert p1.json()["payment_id"] == "pay_once_123"
    assert p2.json()["payment_id"] == "pay_once_123"
    assert post_mock.call_count == 1, f"Expected gateway called once, got {post_mock.call_count}"

    # Webhook with tampered/mismatched amount must be rejected with 422
    secret = settings.payment_webhook_secret.encode("utf-8")
    bad_amt_body = json.dumps(
        {
            "order_id": order["id"],
            "payment_id": "pay_once_123",
            "amount": order["total_amount"] - 500,
            "status": "success",
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    sig = hmac.new(secret, bad_amt_body, hashlib.sha256).hexdigest()
    wh_bad = await client.post(
        "/api/v1/payments/webhook",
        content=bad_amt_body,
        headers={"Content-Type": "application/json", "X-Webhook-Signature": sig},
    )
    assert wh_bad.status_code == 422
    assert wh_bad.json()["error"]["code"] == "PAYMENT_AMOUNT_MISMATCH"


@pytest.mark.asyncio
async def test_4_2_draft_events_hidden_from_viewer_and_other_users_on_rest_and_ws(
    client: AsyncClient,
) -> None:
    """Unpublished DRAFT events are accessible only to their creator or Admin across REST and WebSocket."""
    settings = get_settings()
    owner_headers = await _login_headers(client, settings.seed_user_email, settings.seed_user_password)
    viewer_resp = await client.post(
        "/api/v1/auth/login",
        json={"email": settings.seed_viewer_email, "password": settings.seed_viewer_password},
    )
    viewer_tok = viewer_resp.json()["access_token"]
    viewer_headers = {"Authorization": f"Bearer {viewer_tok}"}

    other_email = f"other-draft-{uuid.uuid4().hex[:6]}@example.com"
    await client.post("/api/v1/auth/register", json={"email": other_email, "password": "Password123!"})
    other_headers = await _login_headers(client, other_email, "Password123!")

    now = datetime.now(timezone.utc)
    draft = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"SecretDraft-{uuid.uuid4().hex[:6]}",
                "description": "Private draft",
                "category": "music",
                "venue": "Secret Venue",
                "sale_start_at": (now + timedelta(hours=2)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [{"code": "VIP", "name": "VIP", "price": 3000}],
            },
            headers=owner_headers,
        )
    ).json()
    draft_id = draft["id"]

    # Owner sees it; Viewer and Other User do NOT see it in list_events and get 403 on detail/seats
    assert (await client.get(f"/api/v1/events/{draft_id}", headers=owner_headers)).status_code == 200
    for h in (viewer_headers, other_headers):
        listed = (await client.get(f"/api/v1/events?q={draft['title']}", headers=h)).json()["items"]
        assert all(e["id"] != draft_id for e in listed)
        assert (await client.get(f"/api/v1/events/{draft_id}", headers=h)).status_code == 403
        assert (await client.get(f"/api/v1/events/{draft_id}/seats", headers=h)).status_code == 403
        assert (await client.get(f"/api/v1/events/{draft_id}/seat-events", headers=h)).status_code == 403

    # WebSocket subscription by Viewer to DRAFT event must close with 4003 FORBIDDEN
    async with ASGIWebSocketSession(f"/ws/events/{draft_id}") as ws:
        await ws.send_json({"type": "auth", "token": viewer_tok})
        close_frame = await ws.receive_message()
        assert close_frame["type"] == "websocket.close"
        assert close_frame["code"] == 4003
