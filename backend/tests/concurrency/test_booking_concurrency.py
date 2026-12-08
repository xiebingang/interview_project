"""High-concurrency race condition tests proving zero overselling, atomic quota, and worker safety."""

import asyncio
from datetime import datetime, timedelta, timezone
import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import func, select

from app.config import get_settings
from app.db import async_session_factory
from app.models.order import OrderItem, OrderItemStatus, UserEventQuota
from app.models.seat import Seat, SeatStatus
from app.schemas.order import CreateOrderRequest
from app.services.booking import create_order_atomic, expire_pending_orders_once
from app.services.seat_import import process_import_job

pytestmark = pytest.mark.phase3


async def _login(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


async def _create_race_event(client: AsyncClient, seat_count: int) -> tuple[int, list[int]]:
    settings = get_settings()
    admin_headers = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    now = datetime.now(timezone.utc)
    ev = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"Race-{uuid.uuid4().hex[:6]}",
                "description": "Concurrency test",
                "category": "concert",
                "venue": "Arena",
                "sale_start_at": (now - timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [{"code": "VIP", "name": "VIP", "price": 2000}],
            },
            headers=admin_headers,
        )
    ).json()
    ev_id = ev["id"]

    lines = ["zone_code,row_label,seat_number"] + [f"VIP,R1,{i}" for i in range(1, seat_count + 1)]
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("race.csv", ("\n".join(lines) + "\n").encode(), "text/csv")},
        headers=admin_headers,
    )
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])

    await client.post(f"/api/v1/events/{ev_id}/publish", headers=admin_headers)
    seats_resp = await client.get(f"/api/v1/events/{ev_id}/seats", headers=admin_headers)
    return ev_id, [s["id"] for s in seats_resp.json()["items"]]


@pytest.mark.asyncio
async def test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell(
    client: AsyncClient,
) -> None:
    """50 concurrent buyers racing for 1 seat: strictly 1 succeeds and 49 fail."""
    ev_id, seat_ids = await _create_race_event(client, seat_count=1)
    target_seat_id = seat_ids[0]

    # Create 50 distinct users so each has their own quota
    user_ids: list[int] = []
    for i in range(50):
        email = f"racer-{i}-{uuid.uuid4().hex[:6]}@example.com"
        reg = await client.post(
            "/api/v1/auth/register",
            json={"email": email, "password": "Password123!"},
        )
        user_ids.append(reg.json()["id"])

    async def attempt_book(uid: int) -> bool:
        async with async_session_factory() as session:
            try:
                await create_order_atomic(
                    session,
                    user_id=uid,
                    payload=CreateOrderRequest(event_id=ev_id, seat_ids=[target_seat_id]),
                    idempotency_key=f"race-{uid}-{uuid.uuid4().hex[:6]}",
                    request_id=f"req-{uid}",
                )
                return True
            except Exception:
                return False

    results = await asyncio.gather(*(attempt_book(uid) for uid in user_ids))
    assert results.count(True) == 1, f"Expected exactly 1 winner, got {results.count(True)}"
    assert results.count(False) == 49

    async with async_session_factory() as session:
        active_items = await session.scalar(
            select(func.count(OrderItem.id)).where(
                OrderItem.seat_id == target_seat_id,
                OrderItem.status.in_([OrderItemStatus.LOCKED, OrderItemStatus.PAID]),
            )
        )
        assert active_items == 1


@pytest.mark.asyncio
async def test_concurrency_q3_2_same_user_two_concurrent_3_ticket_requests_capped_at_4(
    client: AsyncClient,
) -> None:
    """Same user firing two concurrent 3-ticket auto-alloc requests with distinct keys: <= 4 total."""
    ev_id, _ = await _create_race_event(client, seat_count=10)
    email = f"quota-race-{uuid.uuid4().hex[:6]}@example.com"
    uid = (
        await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    ).json()["id"]

    async def attempt_3(idx: int) -> bool:
        async with async_session_factory() as session:
            try:
                await create_order_atomic(
                    session,
                    user_id=uid,
                    payload=CreateOrderRequest(event_id=ev_id, zone_code="VIP", quantity=3),
                    idempotency_key=f"q32-{idx}-{uuid.uuid4().hex}",
                    request_id=f"req-q32-{idx}",
                )
                return True
            except Exception:
                return False

    r1, r2 = await asyncio.gather(attempt_3(1), attempt_3(2))
    assert [r1, r2].count(True) == 1
    assert [r1, r2].count(False) == 1

    async with async_session_factory() as session:
        quota = await session.scalar(
            select(UserEventQuota).where(
                UserEventQuota.user_id == uid, UserEventQuota.event_id == ev_id
            )
        )
        assert quota is not None and quota.active_count == 3


@pytest.mark.asyncio
async def test_concurrency_q3_3_zone_auto_allocation_skip_locked_no_double_assignment(
    client: AsyncClient,
) -> None:
    """10 concurrent users auto-allocating 1 seat each from a 10-seat zone all succeed cleanly."""
    ev_id, _ = await _create_race_event(client, seat_count=10)
    uids = [
        (
            await client.post(
                "/api/v1/auth/register",
                json={"email": f"skip-{i}-{uuid.uuid4().hex[:6]}@example.com", "password": "Password123!"},
            )
        ).json()["id"]
        for i in range(10)
    ]

    async def alloc_one(uid: int) -> int:
        async with async_session_factory() as session:
            order, _ = await create_order_atomic(
                session,
                user_id=uid,
                payload=CreateOrderRequest(event_id=ev_id, zone_code="VIP", quantity=1),
                idempotency_key=f"skip-{uid}",
                request_id=f"req-skip-{uid}",
            )
            return order.items[0].seat_id

    assigned_seats = await asyncio.gather(*(alloc_one(uid) for uid in uids))
    assert len(assigned_seats) == 10
    assert len(set(assigned_seats)) == 10


@pytest.mark.asyncio
async def test_concurrency_q2_4_two_workers_sweeping_same_expired_order_no_double_release(
    client: AsyncClient,
) -> None:
    """Two concurrent workers sweeping the same expired order release seats & quota exactly once."""
    settings = get_settings()
    ev_id, seat_ids = await _create_race_event(client, seat_count=2)
    email = f"exp-race-{uuid.uuid4().hex[:6]}@example.com"
    uid = (
        await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    ).json()["id"]

    async with async_session_factory() as session:
        await create_order_atomic(
            session,
            user_id=uid,
            payload=CreateOrderRequest(event_id=ev_id, seat_ids=[seat_ids[0], seat_ids[1]]),
            idempotency_key=f"exp-{uuid.uuid4().hex}",
            request_id="req-exp",
        )

    async def sweep() -> int:
        async with async_session_factory() as session:
            return await expire_pending_orders_once(
                session,
                now_offset_seconds=settings.seat_lock_ttl_seconds + 30,
                event_id=ev_id,
            )

    c1, c2 = await asyncio.gather(sweep(), sweep())
    assert c1 + c2 == 1, f"Expected exactly 1 worker to process the expired order, got {c1}+{c2}"

    async with async_session_factory() as session:
        quota = await session.scalar(
            select(UserEventQuota).where(
                UserEventQuota.user_id == uid, UserEventQuota.event_id == ev_id
            )
        )
        avail = await session.scalar(
            select(func.count(Seat.id)).where(
                Seat.event_id == ev_id, Seat.status == SeatStatus.AVAILABLE
            )
        )
        assert quota is not None and quota.active_count == 0
        assert avail == 2
