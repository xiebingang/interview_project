"""Requirement-driven tests for Phase 4: Real-time WebSocket push (Q4) and 1s monitoring/alerts (Q6)."""

import asyncio
from datetime import datetime, timedelta, timezone
import json
import uuid

from httpx import AsyncClient
import pytest

from app.config import get_settings
from app.db import async_session_factory
from app.main import app
from app.redis_client import get_redis
from app.services.metrics import MetricsCollector, evaluate_alerts_once
from app.services.realtime import (
    CLOSE_AUTH_REVOKED,
    CLOSE_SLOW_CONSUMER,
    realtime_hub,
)
from app.services.seat_import import process_import_job
from app.worker import process_outbox_once

pytestmark = pytest.mark.phase4


class ASGIWebSocketSession:
    """Lightweight in-loop ASGI WebSocket harness avoiding thread/event-loop conflicts."""

    def __init__(self, path: str, query_string: str = "") -> None:
        self.scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": query_string.encode("ascii"),
            "headers": [],
            "subprotocols": [],
            "client": ("127.0.0.1", 50000),
            "server": ("test", 80),
        }
        self._to_app: asyncio.Queue[dict] = asyncio.Queue()
        self._from_app: asyncio.Queue[dict] = asyncio.Queue()
        self._task: asyncio.Task | None = None

    async def __aenter__(self) -> "ASGIWebSocketSession":
        await self._to_app.put({"type": "websocket.connect"})
        self._task = asyncio.create_task(app(self.scope, self._to_app.get, self._from_app.put))
        msg = await asyncio.wait_for(self._from_app.get(), timeout=3.0)
        assert msg["type"] == "websocket.accept", f"Expected accept, got {msg}"
        return self

    async def send_json(self, data: dict) -> None:
        await self._to_app.put({"type": "websocket.receive", "text": json.dumps(data)})

    async def receive_message(self, timeout: float = 3.0) -> dict:
        return await asyncio.wait_for(self._from_app.get(), timeout=timeout)

    async def receive_json(self, timeout: float = 3.0) -> dict:
        msg = await self.receive_message(timeout=timeout)
        assert msg["type"] == "websocket.send", f"Expected websocket.send, got {msg}"
        return json.loads(msg["text"])

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self._to_app.put({"type": "websocket.disconnect", "code": 1000})
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, timeout=3.0)
            except (asyncio.TimeoutError, Exception):
                self._task.cancel()


async def _login_token(client: AsyncClient, email: str, password: str) -> str:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return resp.json()["access_token"]


async def _create_published_event(client: AsyncClient, token: str, seats: int = 6) -> tuple[int, list[int]]:
    headers = {"Authorization": f"Bearer {token}"}
    now = datetime.now(timezone.utc)
    ev = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"WS-{uuid.uuid4().hex[:6]}",
                "description": "Realtime test",
                "category": "concert",
                "venue": "Dome",
                "sale_start_at": (now - timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [{"code": "VIP", "name": "VIP", "price": 1000}],
            },
            headers=headers,
        )
    ).json()
    ev_id = ev["id"]

    csv_lines = ["zone_code,row_label,seat_number"] + [f"VIP,R1,{i}" for i in range(1, seats + 1)]
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("ws.csv", ("\n".join(csv_lines) + "\n").encode(), "text/csv")},
        headers=headers,
    )
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])
    await client.post(f"/api/v1/events/{ev_id}/publish", headers=headers)
    seat_items = (await client.get(f"/api/v1/events/{ev_id}/seats", headers=headers)).json()["items"]
    return ev_id, [s["id"] for s in seat_items]


@pytest.mark.asyncio
async def test_req_q4_1_and_q4_2_worker_assigns_gap_free_seq_and_after_seq_resync(
    client: AsyncClient,
) -> None:
    """Booking does not hot-lock Event.seat_event_seq; Worker assigns dense seq 1..N for gap resync."""
    settings = get_settings()
    token = await _login_token(client, settings.seed_user_email, settings.seed_user_password)
    headers = {"Authorization": f"Bearer {token}"}
    ev_id, seat_ids = await _create_published_event(client, token, seats=4)

    # Create 2 orders + cancel 1 -> 3 outbox events queued, Event.last_seq still 0 before Worker runs
    o1 = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": ev_id, "seat_ids": [seat_ids[0]]},
            headers=headers,
        )
    ).json()
    await client.post(
        "/api/v1/orders",
        json={"event_id": ev_id, "seat_ids": [seat_ids[1]]},
        headers=headers,
    )
    await client.post(f"/api/v1/orders/{o1['id']}/cancel", headers=headers)

    before_seats = (await client.get(f"/api/v1/events/{ev_id}/seats", headers=headers)).json()
    assert before_seats["last_seq"] == 0

    # Worker drains outbox -> assigns dense gap-free seq 1, 2, 3
    async with async_session_factory() as session:
        await process_outbox_once(session, get_redis())

    after_seats = (await client.get(f"/api/v1/events/{ev_id}/seats", headers=headers)).json()
    assert after_seats["last_seq"] == 3

    # Client that missed events after seq=1 resyncs cleanly via REST delta endpoint
    deltas = (
        await client.get(f"/api/v1/events/{ev_id}/seat-events?after_seq=1", headers=headers)
    ).json()
    assert [d["seq"] for d in deltas] == [2, 3]
    assert [d["status"] for d in deltas] == ["LOCKED", "AVAILABLE"]


@pytest.mark.asyncio
async def test_req_q4_websocket_catchup_live_push_slow_consumer_and_auth_revoke(
    client: AsyncClient,
) -> None:
    """Verify WS since_seq catchup, live push, slow-consumer close (4000), and auth revoke close (4001)."""
    settings = get_settings()
    admin_tok = await _login_token(client, settings.seed_admin_email, settings.seed_admin_password)
    ev_id, seat_ids = await _create_published_event(client, admin_tok, seats=4)

    # Create a dedicated viewer user for WS connection & revocation testing
    email = f"ws-user-{uuid.uuid4().hex[:6]}@example.com"
    reg = await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    uid = reg.json()["id"]
    user_tok = await _login_token(client, email, "Password123!")

    # Produce seq=1 before WS connects to verify subscribe-before-catchup (`since_seq=0`)
    await client.post(
        "/api/v1/orders",
        json={"event_id": ev_id, "seat_ids": [seat_ids[0]]},
        headers={"Authorization": f"Bearer {admin_tok}"},
    )
    async with async_session_factory() as session:
        await process_outbox_once(session, get_redis())

    # 1. Connect with since_seq=0 and small max_queue=3 to test catchup + live push + slow consumer
    qs = f"token={user_tok}&since_seq=0&max_queue=3"
    async with ASGIWebSocketSession(f"/ws/events/{ev_id}", qs) as ws:
        hello = await ws.receive_json()
        assert hello["type"] == "hello"
        assert hello["current_seq"] == 1

        replayed = await ws.receive_json()
        assert replayed["type"] == "seat_update"
        assert replayed["seq"] == 1

        # Live push (seq=2) dispatched through hub arrives immediately
        realtime_hub.dispatch_event_update(
            ev_id,
            {
                "type": "seat_update",
                "event_id": ev_id,
                "seq": 2,
                "order_id": "ord-2",
                "status": "SOLD",
                "seat_ids": [seat_ids[0]],
            },
        )
        live = await ws.receive_json()
        assert live["seq"] == 2
        assert live["status"] == "SOLD"

        # Overflow bounded queue (max_queue=3) without reading -> triggers close code 4000
        for s in range(3, 10):
            realtime_hub.dispatch_event_update(
                ev_id,
                {"type": "seat_update", "event_id": ev_id, "seq": s, "status": "LOCKED", "seat_ids": [1]},
            )
        # Drain until close message
        close_msg = None
        for _ in range(6):
            m = await ws.receive_message()
            if m["type"] == "websocket.close":
                close_msg = m
                break
        assert close_msg is not None
        assert close_msg["code"] == CLOSE_SLOW_CONSUMER

    # 2. Reconnect using initial JSON auth frame (no query token) & test live auth revocation (4001)
    async with ASGIWebSocketSession(f"/ws/events/{ev_id}") as ws2:
        await ws2.send_json({"type": "auth", "token": user_tok})
        hello2 = await ws2.receive_json()
        assert hello2["type"] == "hello"

        # Admin deactivates user; hub revocation signal closes socket immediately with 4001
        await client.patch(
            f"/api/v1/admin/users/{uid}",
            json={"is_active": False},
            headers={"Authorization": f"Bearer {admin_tok}"},
        )
        realtime_hub.dispatch_auth_revoke(user_id=uid)
        revoked_msg = await ws2.receive_message()
        assert revoked_msg["type"] == "websocket.close"
        assert revoked_msg["code"] == CLOSE_AUTH_REVOKED


@pytest.mark.asyncio
async def test_req_q6_multi_replica_metrics_flush_and_silent_payment_failure_alert_cooldown(
    client: AsyncClient,
) -> None:
    """Two replicas flushing same second aggregate accurately and trigger deduplicated payment alert."""
    settings = get_settings()
    admin_tok = await _login_token(client, settings.seed_admin_email, settings.seed_admin_password)
    admin_headers = {"Authorization": f"Bearer {admin_tok}"}

    target_sec = int(datetime.now(timezone.utc).timestamp()) - 2
    target_dt = datetime.fromtimestamp(target_sec, tz=timezone.utc)

    c1 = MetricsCollector()
    c2 = MetricsCollector()

    # api-1: 20 fast HTTP-200 requests (6ms) + 2 failed payment callbacks
    for _ in range(20):
        c1.record_request(duration_ms=6.0, status_code=200, method="POST", path="/api/v1/orders", ts_sec=target_sec)
    c1.record_payment_outcome(success=False, ts_sec=target_sec)
    c1.record_payment_outcome(success=False, ts_sec=target_sec)

    # api-2: 10 HTTP-200 requests (12ms) + 1 success & 2 failed payment callbacks
    for _ in range(10):
        c2.record_request(duration_ms=12.0, status_code=200, method="GET", path="/api/v1/events", ts_sec=target_sec)
    c2.record_payment_outcome(success=True, ts_sec=target_sec)
    c2.record_payment_outcome(success=False, ts_sec=target_sec)
    c2.record_payment_outcome(success=False, ts_sec=target_sec)

    async with async_session_factory() as session:
        await c1.flush_to_db(session, replica_id="api-1", ws_connections=120, flush_all=True)
        await c2.flush_to_db(session, replica_id="api-2", ws_connections=80, flush_all=True)

    metrics_resp = await client.get("/api/v1/monitoring/metrics?seconds=30", headers=admin_headers)
    assert metrics_resp.status_code == 200
    series = metrics_resp.json()["series"]
    matching = [p for p in series if p["ts_second"] == target_dt.isoformat()]
    assert len(matching) == 1
    pt = matching[0]
    assert pt["replicas"] == 2
    assert pt["rps"] == 30
    assert pt["ws_connections"] == 200
    assert pt["error_rate"] == 0.0
    assert pt["payment_failure_rate"] == 0.8

    # Worker alert evaluator fires PAYMENT_FAILURE_SPIKE once, then suppresses within 30s cooldown
    redis = get_redis()
    async with async_session_factory() as session:
        fired_first = await evaluate_alerts_once(session, redis, target_ts=target_dt, cooldown_seconds=30)
        fired_second = await evaluate_alerts_once(session, redis, target_ts=target_dt, cooldown_seconds=30)

    assert any(a.alert_type == "PAYMENT_FAILURE_SPIKE" for a in fired_first)
    assert len(fired_second) == 0

    alerts_resp = await client.get("/api/v1/monitoring/alerts", headers=admin_headers)
    assert alerts_resp.status_code == 200
    assert any(a["alert_type"] == "PAYMENT_FAILURE_SPIKE" for a in alerts_resp.json())
