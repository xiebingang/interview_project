"""Unified distributed log emitter backed by Redis Streams."""

from datetime import datetime, timezone
import logging
import uuid

from app.config import get_settings
from app.redis_client import get_redis

LOG_STREAM_KEY = "logs:stream"
LOG_STREAM_GROUP = "log-workers"

logger = logging.getLogger("app.log_stream")


async def emit_log_event(
    *,
    request_id: str,
    message: str,
    level: str = "INFO",
    method: str | None = None,
    path: str | None = None,
    status_code: int | None = None,
    parent_request_id: str | None = None,
    job_id: str | None = None,
    service_name: str | None = None,
) -> None:
    """Push a structured log entry onto Redis Streams without blocking request latency."""
    settings = get_settings()
    try:
        redis = get_redis()
        await redis.xadd(
            LOG_STREAM_KEY,
            {
                "event_uid": str(uuid.uuid4()),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "request_id": request_id,
                "parent_request_id": parent_request_id or "",
                "job_id": job_id or "",
                "service_name": service_name or settings.replica_id,
                "level": level,
                "method": method or "",
                "path": path or "",
                "status_code": str(status_code) if status_code is not None else "",
                "message": message,
            },
            maxlen=50000,
            approximate=True,
        )
    except Exception as exc:
        logger.warning("Failed to emit stream log: %s", exc)
