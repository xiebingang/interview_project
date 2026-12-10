"""Background worker running concurrent loops for outbox seq publishing, log streams, seat imports, expiration, and 1s alerts."""

import asyncio
from datetime import datetime, timezone
import json
import logging
import signal

import redis.asyncio as aioredis
from redis.exceptions import ResponseError
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    USER_CACHE_TTL_SECONDS,
    serialize_user_auth_state,
    user_auth_cache_key,
)
from app.config import get_settings
from app.db import async_session_factory, engine
from app.logging_config import configure_logging
from app.logging_stream import LOG_STREAM_GROUP, LOG_STREAM_KEY
from app.models.event import Event
from app.models.monitoring import SeatEvent
from app.models.outbox import OutboxEvent, OutboxStatus
from app.models.service_log import ServiceLog
from app.models.user import User
from app.redis_client import close_redis, get_redis
from app.services.booking import expire_pending_orders_once
from app.services.metrics import evaluate_alerts_once
from app.services.realtime import WS_AUTH_REVOKE_CHANNEL, WS_EVENT_CHANNEL_PREFIX
from app.services.seat_import import process_pending_imports_once

logger = logging.getLogger("app.worker")


async def ensure_log_stream_group(redis: aioredis.Redis) -> None:
    """Create the consumer group on logs:stream if it does not already exist."""
    try:
        await redis.xgroup_create(
            name=LOG_STREAM_KEY,
            groupname=LOG_STREAM_GROUP,
            id="0",
            mkstream=True,
        )
    except ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise


async def process_outbox_once(session: AsyncSession, redis: aioredis.Redis) -> int:
    """Two-phase outbox drain: (1) durably assign gap-free seq & SeatEvent, (2) publish to Redis BEFORE marking PUBLISHED."""
    events = (
        await session.scalars(
            select(OutboxEvent)
            .where(OutboxEvent.status == OutboxStatus.PENDING)
            .order_by(OutboxEvent.id.asc())
            .limit(200)
            .with_for_update(skip_locked=True)
        )
    ).all()

    if not events:
        return 0

    outbox_ids = [ev.id for ev in events]

    # Phase 1: Assign dense gap-free seq numbers ONLY to SEAT_STATUS_CHANGED rows not yet sequenced
    unsequenced_event_ids = sorted(
        {
            int(ev.aggregate_id)
            for ev in events
            if ev.event_type == "SEAT_STATUS_CHANGED"
            and "assigned_seq" not in (ev.payload or {})
        }
    )
    event_map: dict[int, Event] = {}
    if unsequenced_event_ids:
        locked_events = (
            await session.scalars(
                select(Event)
                .where(Event.id.in_(unsequenced_event_ids))
                .order_by(Event.id.asc())
                .with_for_update()
            )
        ).all()
        event_map = {e.id: e for e in locked_events}

    now = datetime.now(timezone.utc)
    for ev in events:
        if ev.event_type == "SEAT_STATUS_CHANGED":
            payload = dict(ev.payload or {})
            if "assigned_seq" not in payload:
                event_id = int(ev.aggregate_id)
                event_row = event_map.get(event_id)
                if event_row is not None:
                    event_row.seat_event_seq += 1
                    seq = int(event_row.seat_event_seq)
                    seat_ids = [int(x) for x in payload.get("seat_ids", [])]
                    status = str(payload.get("status", ""))
                    order_id = str(payload.get("order_id", ""))

                    session.add(
                        SeatEvent(
                            event_id=event_id,
                            seq=seq,
                            order_id=order_id,
                            status=status,
                            seat_ids=seat_ids,
                            created_at=now,
                        )
                    )
                    payload["assigned_seq"] = seq
                    ev.payload = payload

    # Commit SeatEvent rows while keeping OutboxEvent = PENDING so a Redis error or kill -9 retries delivery
    await session.commit()

    # Phase 2: Re-lock sequenced PENDING rows, broadcast to Redis, and mark PUBLISHED only on success
    pending_rows = (
        await session.scalars(
            select(OutboxEvent)
            .where(
                OutboxEvent.id.in_(outbox_ids),
                OutboxEvent.status == OutboxStatus.PENDING,
            )
            .order_by(OutboxEvent.id.asc())
            .with_for_update(skip_locked=True)
        )
    ).all()

    published_count = 0
    publish_ts = datetime.now(timezone.utc)

    for ev in pending_rows:
        try:
            if ev.event_type == "USER_AUTH_UPDATED":
                user_id = int(ev.aggregate_id)
                user_row = await session.scalar(select(User).where(User.id == user_id))
                await redis.delete(user_auth_cache_key(user_id))
                if user_row is not None:
                    await redis.set(
                        user_auth_cache_key(user_id),
                        serialize_user_auth_state(user_row),
                        ex=USER_CACHE_TTL_SECONDS,
                    )
                await redis.publish(
                    WS_AUTH_REVOKE_CHANNEL,
                    json.dumps({"user_id": user_id}),
                )
            elif ev.event_type == "SEAT_STATUS_CHANGED":
                event_id = int(ev.aggregate_id)
                payload = ev.payload or {}
                seq = payload.get("assigned_seq")
                if seq is not None:
                    await redis.publish(
                        f"{WS_EVENT_CHANNEL_PREFIX}{event_id}",
                        json.dumps(
                            {
                                "type": "seat_update",
                                "event_id": event_id,
                                "seq": int(seq),
                                "order_id": str(payload.get("order_id", "")),
                                "status": str(payload.get("status", "")),
                                "seat_ids": [int(x) for x in payload.get("seat_ids", [])],
                            }
                        ),
                    )

            ev.status = OutboxStatus.PUBLISHED
            ev.published_at = publish_ts
            published_count += 1
        except Exception as exc:
            # Leave status=PENDING so the next worker tick retries Redis delivery automatically
            logger.warning("Outbox event %s Redis delivery failed (will retry): %s", ev.id, exc)

    await session.commit()
    return published_count


async def _persist_stream_entries(
    session: AsyncSession,
    entries: list[tuple[str, dict[str, str]]],
) -> list[str]:
    """Batch-insert Redis Stream log entries idempotently and return processed stream IDs."""
    rows = []
    stream_ids = []
    for msg_id, fields in entries:
        stream_ids.append(msg_id)
        ts_raw = fields.get("timestamp")
        ts = datetime.fromisoformat(ts_raw) if ts_raw else datetime.now(timezone.utc)
        status_raw = fields.get("status_code") or ""
        rows.append(
            {
                "event_uid": fields["event_uid"],
                "timestamp": ts,
                "request_id": fields.get("request_id", ""),
                "parent_request_id": fields.get("parent_request_id") or None,
                "job_id": fields.get("job_id") or None,
                "service_name": fields.get("service_name", "unknown"),
                "level": fields.get("level", "INFO"),
                "method": fields.get("method") or None,
                "path": fields.get("path") or None,
                "status_code": int(status_raw) if status_raw.isdigit() else None,
                "message": fields.get("message", ""),
            }
        )

    if rows:
        stmt = (
            pg_insert(ServiceLog)
            .values(rows)
            .on_conflict_do_nothing(index_elements=["event_uid"])
        )
        await session.execute(stmt)
        await session.commit()

    return stream_ids


async def process_log_stream_once(
    session: AsyncSession,
    redis: aioredis.Redis,
    consumer_name: str,
    reclaim_idle_ms: int = 5000,
) -> int:
    """Read new or reclaimed pending log entries, commit to DB, then XACK."""
    await ensure_log_stream_group(redis)

    reclaimed = await redis.xautoclaim(
        name=LOG_STREAM_KEY,
        groupname=LOG_STREAM_GROUP,
        consumername=consumer_name,
        min_idle_time=reclaim_idle_ms,
        start_id="0-0",
        count=100,
    )
    reclaimed_entries = reclaimed[1] if len(reclaimed) > 1 else []
    total = 0

    if reclaimed_entries:
        ids = await _persist_stream_entries(session, reclaimed_entries)
        if ids:
            await redis.xack(LOG_STREAM_KEY, LOG_STREAM_GROUP, *ids)
            total += len(ids)

    streams = await redis.xreadgroup(
        groupname=LOG_STREAM_GROUP,
        consumername=consumer_name,
        streams={LOG_STREAM_KEY: ">"},
        count=100,
    )
    if streams:
        _, new_entries = streams[0]
        if new_entries:
            ids = await _persist_stream_entries(session, new_entries)
            if ids:
                await redis.xack(LOG_STREAM_KEY, LOG_STREAM_GROUP, *ids)
                total += len(ids)

    return total


async def _run_periodic_loop(
    name: str,
    interval_seconds: float,
    stop_event: asyncio.Event,
    step_fn,
) -> None:
    """Execute a background worker coroutine on an independent schedule and DB session."""
    while not stop_event.is_set():
        try:
            await step_fn()
        except Exception as exc:
            logger.exception("Worker loop '%s' iteration failed: %s", name, exc)

        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval_seconds)
        except TimeoutError:
            pass


async def run_worker() -> None:
    """Run decoupled concurrent loops so bulk 100k seat imports never stall 1s alerts or WS outbox pushes."""
    configure_logging()
    settings = get_settings()
    redis = get_redis()

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop_event.set)

    outbox_interval = min(0.2, settings.worker_poll_interval_seconds)
    base_interval = settings.worker_poll_interval_seconds

    async def _outbox_step() -> None:
        async with async_session_factory() as session:
            await process_outbox_once(session, redis)

    async def _telemetry_and_expiry_step() -> None:
        async with async_session_factory() as session:
            await process_log_stream_once(session, redis, settings.replica_id)
            await expire_pending_orders_once(session)
            await evaluate_alerts_once(session, redis)

    async def _import_step() -> None:
        async with async_session_factory() as session:
            await process_pending_imports_once(session)

    logger.info("Worker started concurrent loops (replica=%s)", settings.replica_id)
    tasks = [
        asyncio.create_task(_run_periodic_loop("outbox", outbox_interval, stop_event, _outbox_step)),
        asyncio.create_task(_run_periodic_loop("telemetry", base_interval, stop_event, _telemetry_and_expiry_step)),
        asyncio.create_task(_run_periodic_loop("imports", base_interval, stop_event, _import_step)),
    ]
    try:
        await asyncio.gather(*tasks)
    finally:
        for t in tasks:
            if not t.done():
                t.cancel()
        logger.info("Worker shutting down...")
        await close_redis()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(run_worker())
