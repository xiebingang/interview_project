"""Background worker for outbox publishing (seq assignment), log streams, seat imports, expiration, and alerts."""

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

from app.auth.dependencies import user_auth_cache_key
from app.config import get_settings
from app.db import async_session_factory, engine
from app.logging_config import configure_logging
from app.logging_stream import LOG_STREAM_GROUP, LOG_STREAM_KEY
from app.models.event import Event
from app.models.monitoring import SeatEvent
from app.models.outbox import OutboxEvent, OutboxStatus
from app.models.service_log import ServiceLog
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
    """Drain committed outbox events, assign gap-free per-event seq, and publish to Redis Pub/Sub."""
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

    # Lock affected Event rows in ascending ID order to assign dense gap-free seq numbers
    affected_event_ids = sorted(
        {
            int(ev.aggregate_id)
            for ev in events
            if ev.event_type == "SEAT_STATUS_CHANGED"
        }
    )
    event_map: dict[int, Event] = {}
    if affected_event_ids:
        locked_events = (
            await session.scalars(
                select(Event)
                .where(Event.id.in_(affected_event_ids))
                .order_by(Event.id.asc())
                .with_for_update()
            )
        ).all()
        event_map = {e.id: e for e in locked_events}

    now = datetime.now(timezone.utc)
    pubsub_messages: list[tuple[str, dict]] = []

    for ev in events:
        if ev.event_type == "USER_AUTH_UPDATED":
            user_id = int(ev.aggregate_id)
            await redis.delete(user_auth_cache_key(user_id))
            pubsub_messages.append((WS_AUTH_REVOKE_CHANNEL, {"user_id": user_id}))
        elif ev.event_type == "SEAT_STATUS_CHANGED":
            event_id = int(ev.aggregate_id)
            event_row = event_map.get(event_id)
            if event_row is not None:
                event_row.seat_event_seq += 1
                seq = int(event_row.seat_event_seq)
                payload = ev.payload or {}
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
                pubsub_messages.append(
                    (
                        f"{WS_EVENT_CHANNEL_PREFIX}{event_id}",
                        {
                            "type": "seat_update",
                            "event_id": event_id,
                            "seq": seq,
                            "order_id": order_id,
                            "status": status,
                            "seat_ids": seat_ids,
                        },
                    )
                )

        ev.status = OutboxStatus.PUBLISHED
        ev.published_at = now

    # Commit seat_events & PUBLISHED markers before broadcasting to Redis Pub/Sub
    await session.commit()

    for channel, message in pubsub_messages:
        try:
            await redis.publish(channel, json.dumps(message))
        except Exception as exc:
            logger.warning("Redis publish failed on %s: %s", channel, exc)

    return len(events)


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


async def run_worker() -> None:
    """Run the worker loop until SIGTERM or SIGINT is received."""
    configure_logging()
    settings = get_settings()
    redis = get_redis()

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop_event.set)

    logger.info("Worker started (replica=%s)", settings.replica_id)
    try:
        while not stop_event.is_set():
            try:
                async with async_session_factory() as session:
                    await process_outbox_once(session, redis)
                    await process_log_stream_once(session, redis, settings.replica_id)
                    await process_pending_imports_once(session)
                    await expire_pending_orders_once(session)
                    await evaluate_alerts_once(session, redis)
            except Exception as exc:
                logger.exception("Worker iteration failed: %s", exc)

            try:
                await asyncio.wait_for(
                    stop_event.wait(),
                    timeout=settings.worker_poll_interval_seconds,
                )
            except TimeoutError:
                pass
    finally:
        logger.info("Worker shutting down...")
        await close_redis()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(run_worker())
