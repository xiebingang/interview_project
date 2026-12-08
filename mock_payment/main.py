"""Mock payment service with unified X-Request-Id propagation and Redis Streams logging."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import logging
import os
import uuid

from fastapi import FastAPI, Request, Response
import redis.asyncio as aioredis

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [mock-payment] %(message)s",
)
logger = logging.getLogger("mock-payment")

LOG_STREAM_KEY = "logs:stream"
_redis: aioredis.Redis | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize Redis client for distributed log streaming."""
    global _redis
    redis_url = os.getenv("REDIS_URL")
    if redis_url:
        _redis = aioredis.from_url(redis_url, encoding="utf-8", decode_responses=True)
    yield
    if _redis is not None:
        await _redis.aclose()
        _redis = None


app = FastAPI(title="Mock Payment Service", version="0.1.0", lifespan=lifespan)


async def emit_stream_log(
    request_id: str,
    method: str,
    path: str,
    status_code: int,
    message: str,
    level: str = "INFO",
) -> None:
    """Push structured log entry to Redis Stream for worker batch persistence."""
    if _redis is None:
        return
    try:
        await _redis.xadd(
            LOG_STREAM_KEY,
            {
                "event_uid": str(uuid.uuid4()),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "request_id": request_id,
                "parent_request_id": "",
                "job_id": "",
                "service_name": "mock-payment",
                "level": level,
                "method": method,
                "path": path,
                "status_code": str(status_code),
                "message": message,
            },
            maxlen=50000,
            approximate=True,
        )
    except Exception as exc:
        logger.warning("Failed to push log to stream: %s", exc)


@app.middleware("http")
async def request_id_middleware(request: Request, call_next) -> Response:
    """Propagate or generate X-Request-Id and emit structured stream log."""
    request_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
    request.state.request_id = request_id
    response = await call_next(request)
    response.headers["X-Request-Id"] = request_id
    logger.info(
        "request_id=%s method=%s path=%s status=%s",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
    )
    await emit_stream_log(
        request_id=request_id,
        method=request.method,
        path=request.url.path,
        status_code=response.status_code,
        message=f"{request.method} {request.url.path} -> {response.status_code}",
    )
    return response


@app.get("/health")
async def health() -> dict[str, str]:
    """Liveness endpoint for Docker healthcheck."""
    return {
        "status": "ok",
        "service": "mock-payment",
        "callback_url": os.getenv("PAYMENT_WEBHOOK_CALLBACK_URL", ""),
    }
