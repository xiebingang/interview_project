"""Real-time WebSocket endpoints and Admin monitoring/alerting REST endpoints."""

import asyncio
import json

from fastapi import APIRouter, Depends, Query, WebSocket, WebSocketDisconnect
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import AuthenticatedUser, get_current_user, require_roles
from app.db import async_session_factory, get_db
from app.errors import AppError
from app.models.event import Event, EventStatus
from app.models.monitoring import Alert, SeatEvent
from app.models.user import UserRole
from app.services.metrics import get_aggregated_metrics
from app.services.realtime import CLOSE_AUTH_REVOKED, WSClient, realtime_hub

router = APIRouter(tags=["monitoring"])


@router.get("/api/v1/monitoring/metrics")
async def list_system_metrics(
    seconds: int = Query(default=60, ge=1, le=3600),
    _admin: AuthenticatedUser = require_roles(UserRole.ADMIN),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Return aggregated per-second RPS, p50/p95/p99, error rates, and live WS connections."""
    points = await get_aggregated_metrics(db, seconds=seconds)
    return {
        "window_seconds": seconds,
        "local_ws_connections": realtime_hub.active_connection_count,
        "series": points,
    }


@router.get("/api/v1/monitoring/alerts")
async def list_alerts(
    limit: int = Query(default=50, ge=1, le=200),
    _admin: AuthenticatedUser = require_roles(UserRole.ADMIN),
    db: AsyncSession = Depends(get_db),
) -> list[dict]:
    """Return most recent system and business anomaly alerts (Admin only)."""
    rows = (
        await db.scalars(select(Alert).order_by(Alert.created_at.desc(), Alert.id.desc()).limit(limit))
    ).all()
    return [
        {
            "id": a.id,
            "alert_type": a.alert_type,
            "severity": a.severity,
            "message": a.message,
            "details": a.details,
            "created_at": a.created_at.isoformat(),
        }
        for a in rows
    ]


async def _authenticate_ws(
    websocket: WebSocket,
    token_query: str | None,
) -> AuthenticatedUser | None:
    """Accept WebSocket and authenticate via query token or initial auth JSON frame."""
    await websocket.accept()
    token = token_query
    if not token:
        try:
            raw = await asyncio.wait_for(websocket.receive_text(), timeout=5.0)
            frame = json.loads(raw)
            if isinstance(frame, dict) and frame.get("type") == "auth":
                token = str(frame.get("token") or "")
        except (asyncio.TimeoutError, json.JSONDecodeError, WebSocketDisconnect, TypeError):
            await websocket.close(code=CLOSE_AUTH_REVOKED, reason="AUTH_REQUIRED")
            return None

    if not token:
        await websocket.close(code=CLOSE_AUTH_REVOKED, reason="AUTH_REQUIRED")
        return None

    try:
        async with async_session_factory() as session:
            creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)
            return await get_current_user(credentials=creds, db=session)
    except AppError:
        await websocket.close(code=CLOSE_AUTH_REVOKED, reason="INVALID_OR_REVOKED_TOKEN")
        return None


async def _pump_ws_client(
    websocket: WebSocket,
    client: WSClient,
    min_seq_exclusive: int = 0,
) -> None:
    """Run concurrent reader/writer tasks until client disconnects or server trips breaker."""

    async def _reader() -> None:
        try:
            while True:
                msg = await websocket.receive_text()
                if msg == "ping":
                    await websocket.send_json({"type": "pong"})
        except WebSocketDisconnect:
            return

    async def _writer() -> None:
        highest_seq = min_seq_exclusive
        while True:
            payload = await client.queue.get()
            if client.close_code is not None or payload is None:
                await websocket.close(
                    code=client.close_code or 1000,
                    reason=client.close_reason,
                )
                return
            seq = payload.get("seq")
            if isinstance(seq, int):
                # Deduplicate events already replayed during subscribe-before-catchup handshake
                if seq <= highest_seq:
                    continue
                highest_seq = seq
            await websocket.send_json(payload)

    reader_task = asyncio.create_task(_reader())
    writer_task = asyncio.create_task(_writer())
    try:
        _, pending = await asyncio.wait(
            {reader_task, writer_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
    finally:
        for task in (reader_task, writer_task):
            if not task.done():
                task.cancel()


@router.websocket("/ws/events/{event_id}")
async def ws_event_seats(
    websocket: WebSocket,
    event_id: int,
    token: str | None = Query(default=None),
    since_seq: int | None = Query(default=None, ge=0),
    max_queue: int | None = Query(default=None, ge=1, le=1000),
) -> None:
    """Stream ordered seat changes with subscribe-before-catchup replay and slow-client cutoff."""
    user = await _authenticate_ws(websocket, token)
    if user is None:
        return

    # Subscribe BEFORE reading DB snapshot/deltas so zero events fall through the handshake gap
    client = realtime_hub.register_event_client(
        event_id=event_id,
        user_id=user.id,
        jti=user.jti,
        max_queue_size=max_queue,
    )
    try:
        replayed_up_to = 0
        async with async_session_factory() as session:
            event = await session.scalar(select(Event).where(Event.id == event_id))
            if event is None:
                await websocket.close(code=4004, reason="EVENT_NOT_FOUND")
                return
            if (
                event.status == EventStatus.DRAFT
                and user.role != UserRole.ADMIN
                and event.owner_id != user.id
            ):
                await websocket.close(code=4003, reason="FORBIDDEN")
                return
            current_seq = int(event.seat_event_seq)
            await websocket.send_json(
                {
                    "type": "hello",
                    "event_id": event_id,
                    "current_seq": current_seq,
                }
            )

            if since_seq is not None and since_seq < current_seq:
                missed = (
                    await session.scalars(
                        select(SeatEvent)
                        .where(SeatEvent.event_id == event_id, SeatEvent.seq > since_seq)
                        .order_by(SeatEvent.seq.asc())
                        .limit(500)
                    )
                ).all()
                for d in missed:
                    replayed_up_to = max(replayed_up_to, int(d.seq))
                    await websocket.send_json(
                        {
                            "type": "seat_update",
                            "event_id": d.event_id,
                            "seq": int(d.seq),
                            "order_id": d.order_id,
                            "status": d.status,
                            "seat_ids": d.seat_ids,
                        }
                    )

        await _pump_ws_client(websocket, client, min_seq_exclusive=replayed_up_to)
    except WebSocketDisconnect:
        pass
    finally:
        realtime_hub.unregister(client)


@router.websocket("/ws/admin/monitoring")
async def ws_admin_monitoring(
    websocket: WebSocket,
    token: str | None = Query(default=None),
) -> None:
    """Stream live 1-second aggregated telemetry and anomaly alerts to Admins."""
    user = await _authenticate_ws(websocket, token)
    if user is None:
        return
    if user.role != UserRole.ADMIN:
        await websocket.close(code=4003, reason="FORBIDDEN")
        return

    client = realtime_hub.register_admin_client(user_id=user.id, jti=user.jti)
    try:
        await websocket.send_json({"type": "hello", "role": "admin"})
        await _pump_ws_client(websocket, client)
    except WebSocketDisconnect:
        pass
    finally:
        realtime_hub.unregister(client)
