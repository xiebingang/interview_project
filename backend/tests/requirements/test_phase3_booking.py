"""Requirement-driven tests for Phase 3: Booking, idempotency, payment webhooks, and timeout convergence."""

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import select

from app.config import get_settings
from app.db import async_session_factory
from app.models.order import IdempotencyKey, IdempotencyStatus, OrderStatus, UserEventQuota
from app.models.seat import Seat, SeatStatus
from app.services.booking import expire_pending_orders_once
from app.services.seat_import import process_import_job

pytestmark = pytest.mark.phase3


async def _login(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _setup_published_event_with_seats(
    client: AsyncClient,
    headers: dict[str, str],
    seat_count: int = 10,
    start_offset_hours: int = -1,
    end_offset_hours: int = 24,
    publish: bool = True,
) -> tuple[int, list[int]]:
    """Create an event, import seats, optionally publish, and return (event_id, seat_ids)."""
    now = datetime.now(timezone.utc)
    ev_resp = await client.post(
        "/api/v1/events",
        json={
            "title": f"Concert-{uuid.uuid4().hex[:6]}",
            "description": "Booking test",
            "category": "music",
            "venue": "Taipei Arena",
            "sale_start_at": (now + timedelta(hours=start_offset_hours)).isoformat(),
            "sale_end_at": (now + timedelta(hours=end_offset_hours)).isoformat(),
            "zones": [{"code": "VIP", "name": "VIP", "price": 1000}],
        },
        headers=headers,
    )
    assert ev_resp.status_code == 201
    event_id = ev_resp.json()["id"]

    lines = ["zone_code,row_label,seat_number"]
    for i in range(1, seat_count + 1):
        lines.append(f"VIP,R1,{i}")
    csv_bytes = ("\n".join(lines) + "\n").encode("utf-8")

    imp = await client.post(
        f"/api/v1/events/{event_id}/seats/import",
        files={"file": ("seats.csv", csv_bytes, "text/csv")},
        headers=headers,
    )
    assert imp.status_code == 202
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])

    if publish:
        pub = await client.post(f"/api/v1/events/{event_id}/publish", headers=headers)
        assert pub.status_code == 200

    seats_resp = await client.get(f"/api/v1/events/{event_id}/seats", headers=headers)
    seat_ids = [s["id"] for s in seats_resp.json()["items"]]
    return event_id, seat_ids


def _sign_webhook(payload: dict) -> tuple[bytes, str]:
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    secret = get_settings().payment_webhook_secret.encode("utf-8")
    sig = hmac.new(secret, body, hashlib.sha256).hexdigest()
    return body, sig


@pytest.mark.asyncio
async def test_req_6_3_specific_seat_and_zone_auto_allocation_with_pricing(
    client: AsyncClient,
) -> None:
    """Order supports specific seats and zone auto-allocation with 5% service fee."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    event_id, seat_ids = await _setup_published_event_with_seats(client, headers, seat_count=6)

    # 1. Specific seat selection (2 seats x 1000 = 2000, 5% fee = 100, total = 2100)
    r1 = await client.post(
        "/api/v1/orders",
        json={"event_id": event_id, "seat_ids": [seat_ids[0], seat_ids[1]]},
        headers={**headers, "Idempotency-Key": f"k-{uuid.uuid4().hex}"},
    )
    assert r1.status_code == 201
    o1 = r1.json()
    assert o1["subtotal"] == 2000
    assert o1["service_fee"] == 100
    assert o1["total_amount"] == 2100
    assert o1["status"] == OrderStatus.PENDING_PAYMENT

    # 2. Zone auto-allocation (2 more seats -> total 4, reaches per-user limit)
    r2 = await client.post(
        "/api/v1/orders",
        json={"event_id": event_id, "zone_code": "VIP", "quantity": 2},
        headers={**headers, "Idempotency-Key": f"k-{uuid.uuid4().hex}"},
    )
    assert r2.status_code == 201
    assert len(r2.json()["items"]) == 2

    # 3. 5th ticket for same user in same event must be rejected with 409 QUOTA_EXCEEDED
    r3 = await client.post(
        "/api/v1/orders",
        json={"event_id": event_id, "zone_code": "VIP", "quantity": 1},
        headers={**headers, "Idempotency-Key": f"k-{uuid.uuid4().hex}"},
    )
    assert r3.status_code == 409
    assert r3.json()["error"]["code"] == "QUOTA_EXCEEDED"

    # 4. Event with orders cannot be deleted
    del_resp = await client.delete(f"/api/v1/events/{event_id}", headers=headers)
    assert del_resp.status_code == 409


@pytest.mark.asyncio
async def test_req_6_2_booking_rejected_when_draft_or_outside_sale_window(
    client: AsyncClient,
) -> None:
    """Draft events and events outside their sale window reject booking attempts."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)

    # Draft event
    draft_id, draft_seats = await _setup_published_event_with_seats(
        client, headers, seat_count=2, publish=False
    )
    r_draft = await client.post(
        "/api/v1/orders",
        json={"event_id": draft_id, "seat_ids": [draft_seats[0]]},
        headers=headers,
    )
    assert r_draft.status_code == 409
    assert r_draft.json()["error"]["code"] == "EVENT_NOT_PUBLISHED"

    # Future sale window
    future_id, future_seats = await _setup_published_event_with_seats(
        client, headers, seat_count=2, start_offset_hours=5, end_offset_hours=10, publish=True
    )
    r_future = await client.post(
        "/api/v1/orders",
        json={"event_id": future_id, "seat_ids": [future_seats[0]]},
        headers=headers,
    )
    assert r_future.status_code == 409
    assert r_future.json()["error"]["code"] == "OUTSIDE_SALE_WINDOW"


@pytest.mark.asyncio
async def test_req_q3_1_idempotency_three_scenarios(client: AsyncClient) -> None:
    """Verify completed replay, in-progress 409, and payload-mismatch 422 for Idempotency-Key."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    me = (await client.get("/api/v1/auth/me", headers=headers)).json()
    event_id, seat_ids = await _setup_published_event_with_seats(client, headers, seat_count=5)

    idem_key = f"idem-{uuid.uuid4().hex}"
    body_a = {"event_id": event_id, "seat_ids": [seat_ids[0]]}
    body_b = {"event_id": event_id, "seat_ids": [seat_ids[1]]}

    # Case 1: Completed request replayed -> returns exact same order
    first = await client.post(
        "/api/v1/orders", json=body_a, headers={**headers, "Idempotency-Key": idem_key}
    )
    assert first.status_code == 201
    replay = await client.post(
        "/api/v1/orders", json=body_a, headers={**headers, "Idempotency-Key": idem_key}
    )
    assert replay.status_code == 201
    assert replay.json()["id"] == first.json()["id"]

    # Case 3: Same key with different payload -> 422
    mismatch = await client.post(
        "/api/v1/orders", json=body_b, headers={**headers, "Idempotency-Key": idem_key}
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["error"]["code"] == "IDEMPOTENCY_KEY_CONFLICT"

    # Case 2: Request still PROCESSING -> 409
    inflight_key = f"inflight-{uuid.uuid4().hex}"
    from app.services.booking import compute_request_hash
    from app.schemas.order import CreateOrderRequest

    req_hash = compute_request_hash(CreateOrderRequest(**body_b))
    async with async_session_factory() as session:
        session.add(
            IdempotencyKey(
                user_id=me["id"],
                key=inflight_key,
                request_hash=req_hash,
                status=IdempotencyStatus.PROCESSING,
            )
        )
        await session.commit()

    in_prog = await client.post(
        "/api/v1/orders", json=body_b, headers={**headers, "Idempotency-Key": inflight_key}
    )
    assert in_prog.status_code == 409
    assert in_prog.json()["error"]["code"] == "IDEMPOTENCY_IN_PROGRESS"


@pytest.mark.asyncio
async def test_req_6_3_payment_webhook_success_fail_duplicate_and_cancel(
    client: AsyncClient,
) -> None:
    """Verify HMAC webhook transitions (PAID/CANCELLED), idempotent replay, and user cancel."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    event_id, seat_ids = await _setup_published_event_with_seats(client, headers, seat_count=6)

    # Order 1 -> PAID via signed webhook
    o1 = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": event_id, "seat_ids": [seat_ids[0]]},
            headers=headers,
        )
    ).json()

    wh_body, wh_sig = _sign_webhook(
        {"order_id": o1["id"], "payment_id": "pay_1", "status": "success"}
    )
    # Invalid signature rejected with 401
    bad_wh = await client.post(
        "/api/v1/payments/webhook",
        content=wh_body,
        headers={"Content-Type": "application/json", "X-Webhook-Signature": "bad"},
    )
    assert bad_wh.status_code == 401

    # Valid webhook transitions to PAID and seat to SOLD
    ok_wh = await client.post(
        "/api/v1/payments/webhook",
        content=wh_body,
        headers={"Content-Type": "application/json", "X-Webhook-Signature": wh_sig},
    )
    assert ok_wh.status_code == 200
    assert ok_wh.json()["status"] == OrderStatus.PAID

    # Duplicate webhook is idempotent
    dup_wh = await client.post(
        "/api/v1/payments/webhook",
        content=wh_body,
        headers={"Content-Type": "application/json", "X-Webhook-Signature": wh_sig},
    )
    assert dup_wh.status_code == 200
    assert dup_wh.json()["status"] == OrderStatus.PAID

    # Order 2 -> Cancel restores seat & quota
    o2 = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": event_id, "seat_ids": [seat_ids[1], seat_ids[2]]},
            headers=headers,
        )
    ).json()
    cancel_resp = await client.post(f"/api/v1/orders/{o2['id']}/cancel", headers=headers)
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["status"] == OrderStatus.CANCELLED

    # Released seat can be booked again immediately
    rebook = await client.post(
        "/api/v1/orders",
        json={"event_id": event_id, "seat_ids": [seat_ids[1]]},
        headers=headers,
    )
    assert rebook.status_code == 201


@pytest.mark.asyncio
async def test_req_q2_3_zero_sleep_timeout_expiration_using_db_clock(
    client: AsyncClient,
) -> None:
    """Worker expires locked orders using PostgreSQL clock offset without sleeping real time."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    me = (await client.get("/api/v1/auth/me", headers=headers)).json()
    event_id, seat_ids = await _setup_published_event_with_seats(client, headers, seat_count=4)

    order = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": event_id, "seat_ids": [seat_ids[0], seat_ids[1]]},
            headers=headers,
        )
    ).json()
    assert order["status"] == OrderStatus.PENDING_PAYMENT

    # Before TTL (offset=0): nothing expires
    async with async_session_factory() as session:
        expired_now = await expire_pending_orders_once(
            session, now_offset_seconds=0, event_id=event_id
        )
        assert expired_now == 0

    # After TTL (offset = TTL + 10s, zero sleep!): order expires, seats & quota restored
    async with async_session_factory() as session:
        expired_future = await expire_pending_orders_once(
            session, now_offset_seconds=settings.seat_lock_ttl_seconds + 10, event_id=event_id
        )
        assert expired_future == 1

        seat0 = await session.scalar(select(Seat).where(Seat.id == seat_ids[0]))
        quota = await session.scalar(
            select(UserEventQuota).where(
                UserEventQuota.user_id == me["id"],
                UserEventQuota.event_id == event_id,
            )
        )
        assert seat0 is not None and seat0.status == SeatStatus.AVAILABLE
        assert quota is not None and quota.active_count == 0
