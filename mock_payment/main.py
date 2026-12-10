"""Mock payment service with async HMAC-signed webhook callbacks and Redis Streams logging."""

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import json
import logging
import os
from typing import Literal
import uuid

from fastapi import FastAPI, Request, Response
import httpx
from pydantic import BaseModel, Field
import redis.asyncio as aioredis

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [mock-payment] %(message)s",
)
logger = logging.getLogger("mock-payment")

LOG_STREAM_KEY = "logs:stream"
_redis: aioredis.Redis | None = None


class CreatePaymentRequest(BaseModel):
    """Payment initiation payload sent by the ticketing API."""

    order_id: str
    amount: int = Field(ge=0)
    simulate_result: Literal["success", "fail"] = "success"
    delay_ms: int | None = Field(default=None, ge=0, le=10000)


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


app = FastAPI(title="Mock Payment Service", version="0.2.0", lifespan=lifespan)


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


async def _send_webhook_callback(
    *,
    order_id: str,
    payment_id: str,
    amount: int,
    status: str,
    delay_ms: int,
    request_id: str,
) -> None:
    """Deliver an HMAC-signed webhook callback with exponential-backoff retries on transient errors."""
    if delay_ms > 0:
        await asyncio.sleep(delay_ms / 1000.0)

    callback_url = os.getenv(
        "PAYMENT_WEBHOOK_CALLBACK_URL",
        "http://nginx/api/v1/payments/webhook",
    )
    secret = os.getenv("PAYMENT_WEBHOOK_SECRET", "dev-webhook-secret")
    body = json.dumps(
        {
            "order_id": order_id,
            "payment_id": payment_id,
            "amount": amount,
            "status": status,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    signature = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()

    retry_delays = (0.0, 0.25, 0.8, 2.0)
    async with httpx.AsyncClient(timeout=10.0) as client:
        for attempt, wait_sec in enumerate(retry_delays, start=1):
            if wait_sec > 0:
                await asyncio.sleep(wait_sec)
            try:
                resp = await client.post(
                    callback_url,
                    content=body,
                    headers={
                        "Content-Type": "application/json",
                        "X-Webhook-Signature": signature,
                        "X-Request-Id": request_id,
                    },
                )
                await emit_stream_log(
                    request_id=request_id,
                    method="POST",
                    path=callback_url,
                    status_code=resp.status_code,
                    message=(
                        f"Webhook attempt={attempt} order_id={order_id} "
                        f"status={status} http={resp.status_code}"
                    ),
                )
                if resp.status_code < 500:
                    return
            except Exception as exc:
                logger.error(
                    "Webhook attempt=%d failed for order_id=%s: %s",
                    attempt,
                    order_id,
                    exc,
                )
                await emit_stream_log(
                    request_id=request_id,
                    method="POST",
                    path=callback_url,
                    status_code=0,
                    level="ERROR",
                    message=f"Webhook attempt={attempt} failed order_id={order_id}: {exc}",
                )


@app.post("/payments", status_code=202)
async def create_payment(
    payload: CreatePaymentRequest,
    request: Request,
) -> dict[str, str]:
    """Accept a payment request and schedule an async webhook callback."""
    payment_id = f"pay_{uuid.uuid4().hex[:16]}"
    delay_ms = (
        payload.delay_ms
        if payload.delay_ms is not None
        else int(os.getenv("PAYMENT_DEFAULT_DELAY_MS", "200"))
    )
    request_id = getattr(request.state, "request_id", str(uuid.uuid4()))

    asyncio.create_task(
        _send_webhook_callback(
            order_id=payload.order_id,
            payment_id=payment_id,
            amount=payload.amount,
            status=payload.simulate_result,
            delay_ms=delay_ms,
            request_id=request_id,
        )
    )
    return {
        "payment_id": payment_id,
        "order_id": payload.order_id,
        "status": "ACCEPTED",
    }


@app.get("/health")
async def health() -> dict[str, str]:
    """Liveness endpoint for Docker healthcheck."""
    return {
        "status": "ok",
        "service": "mock-payment",
        "callback_url": os.getenv("PAYMENT_WEBHOOK_CALLBACK_URL", ""),
    }
